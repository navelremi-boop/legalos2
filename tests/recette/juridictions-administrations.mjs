#!/usr/bin/env node
/**
 * Juridictions et administrations — lot API (Postgres réel, simulateur DILA).
 * Le service public n'est jamais appelé : LEGALOS_DILA_URL pointe le simulateur local.
 *
 * Prérequis : pile legalos-demo (Caddy 8188), image API à jour (migration 070).
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { demoAccessToken } from "./lib/demo-auth.mjs";
import { demarrerSimulateurDila } from "./lib/simulateur-dila.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const instance = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8188";
const api = `${instance.replace(/\/$/, "")}/api`;

function fail(message) {
  console.error(`juridictions-administrations: FAIL — ${message}`);
  process.exit(1);
}

function ok(etape) {
  console.log(`juridictions-administrations: ${etape}`);
}

async function jsonFetch(jeton, chemin, opts = {}) {
  const reponse = await fetch(`${api}${chemin}`, {
    ...opts,
    headers: {
      authorization: `Bearer ${jeton}`,
      "content-type": "application/json",
      ...(opts.headers ?? {}),
    },
    signal: AbortSignal.timeout(60_000),
  });
  const texte = await reponse.text();
  let corps = null;
  try {
    corps = texte ? JSON.parse(texte) : null;
  } catch {
    corps = texte;
  }
  return { statut: reponse.status, corps, texte };
}

function relancerApiDemo(urlDila) {
  const env = { ...process.env };
  if (urlDila) env.LEGALOS_DILA_URL = urlDila;
  else delete env.LEGALOS_DILA_URL;
  const resultat = spawnSync(
    "docker",
    [
      "compose",
      "-p",
      "legalos-demo",
      "--env-file",
      ".env.demo",
      "-f",
      "instance/docker-compose.yml",
      "up",
      "-d",
      "--wait",
      "api",
    ],
    { cwd: root, env, stdio: "inherit" },
  );
  return resultat.status === 0;
}

let apiRedirigee = false;
let simulateur = null;

function restaurer() {
  if (apiRedirigee) {
    if (relancerApiDemo(null)) {
      apiRedirigee = false;
      console.log("juridictions-administrations: API démo remise à l'URL DILA par défaut");
    }
  }
  if (simulateur) {
    void simulateur.fermer();
    simulateur = null;
  }
}
process.on("exit", restaurer);

async function attendreSante() {
  for (let i = 0; i < 30; i += 1) {
    const s = await fetch(`${instance}/health`).catch(() => null);
    if (s?.ok) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  fail("instance démo injoignable (8188)");
}

async function main() {
  await attendreSante();
  simulateur = await demarrerSimulateurDila({ version: 1 });
  const urlDilaDocker = simulateur.url.replace("127.0.0.1", "host.docker.internal");
  if (!relancerApiDemo(urlDilaDocker)) fail("relance API démo avec simulateur DILA");
  apiRedirigee = true;
  await attendreSante();
  ok(`simulateur DILA ${simulateur.url}`);

  const jeton = await demoAccessToken(api, `jur-${randomUUID().slice(0, 8)}`);

  // Prefs : département 69, types admin par défaut.
  const prefs = await jsonFetch(jeton, "/cabinet/referentiel/prefs", {
    method: "PATCH",
    body: JSON.stringify({
      types_administration: ["sie", "tresorerie", "urssaf", "cpam", "prefecture"],
      departements: ["69"],
    }),
  });
  if (prefs.statut !== 200) fail(`prefs ${prefs.statut} ${prefs.texte.slice(0, 200)}`);
  ok("prefs département 69");

  const sync1 = await jsonFetch(jeton, "/cabinet/referentiel/synchroniser", { method: "POST" });
  if (sync1.statut !== 200) fail(`sync V1 ${sync1.statut} ${sync1.texte.slice(0, 240)}`);
  const sync1Total = (sync1.corps?.crees ?? 0) + (sync1.corps?.mis_a_jour ?? 0);
  if (sync1Total < 3) {
    fail(`sync V1 attend au moins 3 fiches, reçu ${JSON.stringify(sync1.corps)}`);
  }
  ok(`sync V1 crees=${sync1.corps.crees} maj=${sync1.corps.mis_a_jour}`);

  // Normalisation adresse : « 44 RUE DE BONNEL » → casse française (recherche sur le nom).
  const recherche = await jsonFetch(
    jeton,
    `/referentiel/organismes?q=${encodeURIComponent("activités économiques")}`,
  );
  if (recherche.statut !== 200) fail(`recherche ${recherche.statut}`);
  const tae = (recherche.corps ?? []).find((f) => f.organisme_type === "tribunal_activites_economiques");
  if (!tae) fail(`TAE absent de la recherche : ${JSON.stringify(recherche.corps).slice(0, 300)}`);
  if (!/44 rue de Bonnel/i.test(tae.adresse_normalisee ?? "")) {
    fail(`adresse normalisée TAE : ${tae.adresse_normalisee}`);
  }
  ok("normalisation adresse TAE");

  // Retenir + désignation administration.
  const sieId = "22222222-2222-4222-8222-222222222201";
  const retenir = await jsonFetch(jeton, `/referentiel/organismes/${sieId}/retenir`, {
    method: "POST",
    body: JSON.stringify({ id: randomUUID(), idempotence_cle: `retenir-${randomUUID()}` }),
  });
  if (retenir.statut !== 200) fail(`retenir ${retenir.statut} ${retenir.texte.slice(0, 200)}`);
  const contactSie = retenir.corps.id;

  const desig = await jsonFetch(jeton, `/contacts/${contactSie}/designation`, {
    method: "POST",
    body: JSON.stringify({ base_revision: retenir.corps.revision }),
  });
  if (desig.statut !== 200) fail(`désignation ${desig.statut} ${desig.texte.slice(0, 200)}`);
  if (desig.corps?.designation_etat !== "validee") {
    fail(`désignation état ${desig.corps?.designation_etat}`);
  }
  ok("désignation SIE validée");

  // Instance sur un dossier existant (premier du jeu démo).
  const psql = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "legalos-demo-postgres-1",
      "psql",
      "-U",
      "legalos",
      "-d",
      "legalos",
      "-tAc",
      "SELECT id FROM dossiers ORDER BY cree_le LIMIT 1",
    ],
    { encoding: "utf8" },
  );
  const dossierId = (psql.stdout ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(dossierId)) fail(`dossier démo introuvable (${dossierId})`);

  // Juridiction TJ retenue via sync — retrouver son contact_id.
  const tjRef = "11111111-1111-4111-8111-111111111101";
  const tjRow = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "legalos-demo-postgres-1",
      "psql",
      "-U",
      "legalos",
      "-d",
      "legalos",
      "-tAc",
      `SELECT id FROM contacts WHERE referentiel_id = '${tjRef}' LIMIT 1`,
    ],
    { encoding: "utf8" },
  );
  const tjContact = (tjRow.stdout ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(tjContact)) fail("contact TJ absent après sync");

  const instanceId = randomUUID();
  const creerInst = await jsonFetch(jeton, `/dossiers/${dossierId}/instances`, {
    method: "POST",
    body: JSON.stringify({
      id: instanceId,
      idempotence_cle: `inst-${randomUUID()}`,
      ordre: 1,
      degre: "premiere_instance",
      juridiction_contact_id: tjContact,
      chambre: "4e chambre civile",
      numero_rg: "24/01234",
    }),
  });
  if (creerInst.statut !== 200) {
    fail(`créer instance ${creerInst.statut} ${creerInst.texte.slice(0, 240)}`);
  }
  ok("instance première créée");

  // Mise à jour V2 : renommage TJ, retrait SIE, nouvelle préfecture.
  simulateur.poserVersion(2);
  const sync2 = await jsonFetch(jeton, "/cabinet/referentiel/synchroniser", { method: "POST" });
  if (sync2.statut !== 200) fail(`sync V2 ${sync2.statut} ${sync2.texte.slice(0, 240)}`);
  if ((sync2.corps?.retires ?? 0) < 1) {
    fail(`sync V2 attend au moins 1 retrait, reçu ${JSON.stringify(sync2.corps)}`);
  }
  const nomTj = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "legalos-demo-postgres-1",
      "psql",
      "-U",
      "legalos",
      "-d",
      "legalos",
      "-tAc",
      `SELECT nom FROM contacts WHERE referentiel_id = '${tjRef}'`,
    ],
    { encoding: "utf8" },
  );
  if (!(nomTj.stdout ?? "").includes("Métropole")) {
    fail(`TJ non renommé : ${nomTj.stdout}`);
  }
  // Instance toujours là (pas d'effacement).
  const instCount = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "legalos-demo-postgres-1",
      "psql",
      "-U",
      "legalos",
      "-d",
      "legalos",
      "-tAc",
      `SELECT COUNT(*) FROM dossier_instances WHERE id = '${instanceId}'`,
    ],
    { encoding: "utf8" },
  );
  if ((instCount.stdout ?? "").trim() !== "1") fail("instance perdue après sync V2");
  ok(`sync V2 retires=${sync2.corps.retires}, TJ renommé, instance conservée`);

  // Échec référentiel : message français, données intactes.
  simulateur.couper(true);
  const syncCoup = await jsonFetch(jeton, "/cabinet/referentiel/synchroniser", { method: "POST" });
  if (syncCoup.statut !== 503) fail(`sync coupé attend 503, reçu ${syncCoup.statut}`);
  if (!/indisponible/i.test(syncCoup.texte)) {
    fail(`message coupure : ${syncCoup.texte.slice(0, 200)}`);
  }
  const encore = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "legalos-demo-postgres-1",
      "psql",
      "-U",
      "legalos",
      "-d",
      "legalos",
      "-tAc",
      `SELECT COUNT(*) FROM contacts WHERE referentiel_id = '${tjRef}'`,
    ],
    { encoding: "utf8" },
  );
  if ((encore.stdout ?? "").trim() !== "1") fail("données effacées alors que le référentiel est coupé");
  ok("essai négatif : référentiel coupé → 503, données intactes");

  simulateur.couper(false);
  restaurer();
  console.log("juridictions-administrations: OK (API + simulateur DILA)");
}

main().catch((err) => {
  restaurer();
  fail(err instanceof Error ? err.message : String(err));
});
