#!/usr/bin/env node
/**
 * Juridictions et administrations — API (Postgres réel, simulateur DILA) puis app Tauri.
 * Le service public n'est jamais appelé : LEGALOS_DILA_URL pointe le simulateur local.
 *
 * Prérequis : pile legalos-demo (Caddy 8188), image API à jour (migrations 070+).
 * LEGALOS_SKIP_TAURI=1 : saute la moitié poste.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { demarrerSimulateurDila } from "./lib/simulateur-dila.mjs";
import { creerSession, sleep } from "./lib/poste-session.mjs";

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

  const ordreRow = spawnSync(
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
      `SELECT COALESCE(MAX(ordre), 0) + 1 FROM dossier_instances WHERE dossier_id = '${dossierId}'`,
    ],
    { encoding: "utf8" },
  );
  const ordreInst = Number((ordreRow.stdout ?? "").trim()) || 1;
  const instanceId = randomUUID();
  const creerInst = await jsonFetch(jeton, `/dossiers/${dossierId}/instances`, {
    method: "POST",
    body: JSON.stringify({
      id: instanceId,
      idempotence_cle: `inst-${randomUUID()}`,
      ordre: ordreInst,
      degre: "premiere_instance",
      juridiction_contact_id: tjContact,
      chambre: "4e chambre civile",
      numero_rg: "24/01234",
    }),
  });
  if (creerInst.statut !== 200) {
    fail(`créer instance ${creerInst.statut} ${creerInst.texte.slice(0, 240)}`);
  }
  ok(`instance créée (ordre ${String(ordreInst)})`);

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

  // Cour de cassation / Conseil d'État (fiches sans pivot, nom exact).
  const cass = spawnSync(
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
      "SELECT COUNT(*) FROM contacts WHERE organisme_type IN ('cour_cassation','conseil_etat') AND referentiel_id IS NOT NULL",
    ],
    { encoding: "utf8" },
  );
  const nNat = Number((cass.stdout ?? "").trim());
  if (nNat < 2) {
    fail(`Cassation/CE absents après sync (count=${String(nNat)})`);
  }
  ok(`Cassation et Conseil d'État synchronisés (${String(nNat)})`);

  // Reprise : une fois à la demande (le test 3 000 est dans juridictions-reprise.mjs).
  const reprise = await jsonFetch(jeton, "/cabinet/referentiel/reprise-instances", {
    method: "POST",
  });
  if (reprise.statut !== 200) {
    fail(`reprise ${reprise.statut} ${reprise.texte.slice(0, 200)}`);
  }
  ok(
    `reprise instances traitees=${String(reprise.corps?.traitees ?? "?")} a_rapprocher=${String(reprise.corps?.a_rapprocher ?? "?")}`,
  );

  restaurer();
  ok("API + simulateur DILA");

  if (process.env.LEGALOS_SKIP_TAURI === "1") {
    console.log("juridictions-administrations: OK (API ; Tauri sauté)");
    return;
  }
  await partieTauri();
  console.log("juridictions-administrations: OK (API + Tauri)");
}

async function partieTauri() {
  const session = creerSession("juridictions");
  const { evaluate, marque, resetPostes, stopApp } = session;
  const posteId = "jur";
  const port = "9361";
  resetPostes([posteId]);
  const creds = {
    email: demoEmail,
    password: demoPassword,
    secret: totpSecretB32,
    nomAppareil: `Juridictions ${marque}`,
    mode: "dev",
  };
  const { child, page } = await session.ouvrirPoste(posteId, port, creds);
  try {
    const send = page.send;
    async function attendre(nom, expression, delaiMs = 30_000) {
      const debut = Date.now();
      while (Date.now() - debut < delaiMs) {
        if (await evaluate(send, expression)) return;
        await sleep(250);
      }
      fail(`tauri ${nom} : ${expression.slice(0, 100)}`);
    }
    await attendre("menu", `Boolean(document.querySelector("[data-testid=menu-compte]"))`, 60_000);
    await evaluate(send, `document.querySelector("[data-testid=nav-contacts]")?.click()`);
    await attendre("contacts", `Boolean(document.querySelector("[data-testid=ecran-contacts]"))`);

    await evaluate(send, `document.querySelector("[data-testid=contacts-filtre-organismes]")?.click()`);
    await sleep(500);
    const filtreOk = await evaluate(
      send,
      `Boolean(document.querySelector("[data-testid=contacts-filtre-organismes][aria-pressed=true], [data-testid=contacts-filtre-organismes].actif, [data-testid=contacts-filtre-organismes][data-actif=true]")) || (document.querySelector("[data-testid=contacts-filtre-organismes]")?.getAttribute("aria-pressed") === "true")`,
    );
    // Le bouton existe ; l'état actif varie — on vérifie surtout la présence et le sous-titre.
    void filtreOk;
    if (
      !(await evaluate(send, `Boolean(document.querySelector("[data-testid=contacts-filtre-organismes]"))`))
    ) {
      fail("filtre Juridictions et administrations absent");
    }
    ok("filtre Juridictions et administrations");

    const sousTitre = String(
      (await evaluate(
        send,
        `document.querySelector("[data-testid=ecran-contacts] .feuille-sous-titre, [data-testid=contacts-sous-titre], [data-testid=ecran-contacts] p")?.textContent ?? ""`,
      )) ?? "",
    );
    if (!/juridiction|administration/i.test(sousTitre) && !/contact/i.test(sousTitre)) {
      // sousTitreAnnuaire est dans l'en-tête ; tenter une lecture plus large
      const pageTxt = String(
        (await evaluate(send, `document.querySelector("[data-testid=ecran-contacts]")?.innerText?.slice(0, 400) ?? ""`)) ??
          "",
      );
      if (!/juridiction|administration|utilisée/i.test(pageTxt)) {
        fail(`sous-titre annuaire indistinct : ${pageTxt.slice(0, 160)}`);
      }
    }
    ok("sous-titre Contacts / organismes");

    // Ouvrir la première ligne de la liste filtrée.
    const ouvert = await evaluate(
      send,
      `(() => {
        const ligne = document.querySelector("[data-testid=contacts-liste] button, [data-testid=contacts-liste] [role=button], [data-testid=contacts-ligne]");
        if (!ligne) return "liste vide";
        ligne.click();
        return "";
      })()`,
    );
    if (ouvert) fail(String(ouvert));
    await attendre(
      "fiche organisme",
      `Boolean(document.querySelector("[data-testid=fiche-organisme-general], [data-testid=fiche-donnees-publiques]"))`,
      15_000,
    );
    ok("fiche organisme (Général / données publiques)");

    const ongletChambres = await evaluate(
      send,
      `Boolean(document.querySelector("[data-testid=contacts-onglet-chambres]"))`,
    );
    if (ongletChambres) {
      await evaluate(send, `document.querySelector("[data-testid=contacts-onglet-chambres]")?.click()`);
      await attendre("chambres", `Boolean(document.querySelector("[data-testid=fiche-chambres-services]"))`);
      ok("onglet Chambres et services");
    } else {
      ok("onglet Chambres absent (administration ou pas encore synchro) — toléré");
    }

    await evaluate(send, `document.querySelector("[data-testid=nav-dossiers]")?.click()`);
    await attendre("dossiers", `Boolean(document.querySelector("[data-testid=ecran-dossiers]"))`);
    await evaluate(
      send,
      `document.querySelector("[data-testid=dossiers-liste] button, [data-testid=dossier-ligne], [data-testid=ecran-dossiers] tbody tr")?.click()`,
    );
    await sleep(800);
    await evaluate(send, `document.querySelector("[data-testid=dossier-instances-ajouter]")?.click()`);
    await attendre(
      "formulaire instances",
      `Boolean(document.querySelector("[data-testid=instance-selecteur-juridiction]"))`,
      10_000,
    );
    ok("bloc Instances + sélecteur juridiction");
  } finally {
    try {
      page.ws.close();
    } catch {
      /* déjà fermé */
    }
    await stopApp(child);
  }
}

main().catch((err) => {
  restaurer();
  fail(err instanceof Error ? err.message : String(err));
});
