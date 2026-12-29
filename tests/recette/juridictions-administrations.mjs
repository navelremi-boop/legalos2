#!/usr/bin/env node
/**
 * Juridictions et administrations — API (Postgres réel, simulateur DILA) puis app Tauri.
 * Le service public n'est jamais appelé : LEGALOS_DILA_URL pointe le simulateur local.
 *
 * Prérequis : une pile Docker de l'instance (défaut : legalos-demo, Caddy 8188), image API à jour (migrations 070+).
 * L'API, sa base et le poste sont ceux de LEGALOS_INSTANCE_URL. La recette travaille dans un cabinet fictif créé pour
 * cette exécution : la synchronisation retire les fiches absentes du simulateur, jamais celles d'un autre cabinet.
 * LEGALOS_SKIP_TAURI=1 : saute la moitié poste.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { cliquer, survoler } from "./lib/cliquer.mjs";
import { demoEmail, demoPassword } from "./lib/demo-auth.mjs";
import { demarrerSimulateurDila } from "./lib/simulateur-dila.mjs";
import { creerSession, sleep } from "./lib/poste-session.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const instance = (process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8188").replace(/\/$/, "");
// Lue par la session du poste, dont l'instance par défaut est une autre.
process.env.LEGALOS_INSTANCE_URL = instance;
const api = `${instance}/api`;

/** Lève, sans arrêter Node : l'application lancée est toujours arrêtée. */
function fail(message) {
  throw new Error(message);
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

/** Projet Docker qui publie le port de l'instance visée, tel que `docker compose` l'a étiqueté. */
function trouverPile() {
  const { port } = new URL(instance);
  const etiquette = (nom) => `{{.Label "com.docker.compose.project${nom}"}}`;
  const r = spawnSync(
    "docker",
    ["ps", "--filter", `publish=${port}`, "--format", [etiquette(""), etiquette(".environment_file"), etiquette(".config_files")].join("|")],
    { encoding: "utf8" },
  );
  const [projet, fichierEnv, fichierCompose] = (r.stdout ?? "").split("\n", 1)[0].trim().split("|");
  if (!projet || !fichierEnv || !fichierCompose) fail(`aucune pile Docker ne publie le port ${port} (${instance})`);
  return { projet, fichierEnv, fichierCompose };
}

const pile = trouverPile();

function sql(requete) {
  const r = spawnSync(
    "docker",
    ["exec", "-i", `${pile.projet}-postgres-1`, "psql", "-U", "legalos", "-d", "legalos", "-v", "ON_ERROR_STOP=1", "-tAc", requete],
    { encoding: "utf8" },
  );
  if (r.status !== 0) fail(`sql : ${String(r.stderr).slice(0, 200)}`);
  return r.stdout.trim();
}

function relancerApi(urlDila) {
  const env = { ...process.env };
  if (urlDila) env.LEGALOS_DILA_URL = urlDila;
  else delete env.LEGALOS_DILA_URL;
  const resultat = spawnSync(
    "docker",
    ["compose", "-p", pile.projet, "--env-file", pile.fichierEnv, "-f", pile.fichierCompose, "up", "-d", "--wait", "api"],
    { cwd: root, env, stdio: "inherit" },
  );
  return resultat.status === 0;
}

const cabinet = randomUUID();
const titulaire = `juridictions-${cabinet.slice(0, 8)}@cabinet-fictif.example`;

/** Cabinet fictif sans second facteur, au mot de passe du compte de démonstration. Rend le jeton de son administrateur. */
async function creerCabinet() {
  sql(
    `WITH c AS (INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ('${cabinet}', 'juridictions-${cabinet.slice(0, 8)}', 'Cabinet Marchal', FALSE) RETURNING id)
     INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, role)
     SELECT '${randomUUID()}', c.id, '${titulaire}', u.password_hash, 'administrateur' FROM c, utilisateurs u WHERE u.email = '${demoEmail}'`,
  );
  cabinetCree = true;
  const reponse = await fetch(`${api}/auth/connexion`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: titulaire, password: demoPassword, nom_appareil: "Recette juridictions" }),
  });
  const jeton = (await reponse.json().catch(() => null))?.access_token;
  if (!jeton) fail(`connexion au cabinet d'essai → ${reponse.status}`);
  return jeton;
}

let cabinetCree = false;
let apiRedirigee = false;
let simulateur = null;

function restaurer() {
  // Le cabinet reste, la base refusant d'effacer ses répertoires : sa mise à jour mensuelle, elle, ne partira plus.
  if (cabinetCree) {
    cabinetCree = false;
    sql(`UPDATE cabinet_referentiel_prefs SET maj_le = '2999-01-01' WHERE cabinet_id = '${cabinet}'`);
  }
  if (apiRedirigee) {
    if (relancerApi(null)) {
      apiRedirigee = false;
      console.log("juridictions-administrations: API remise à l'URL DILA par défaut");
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
  fail(`instance injoignable (${instance})`);
}

async function main() {
  await attendreSante();
  // 60 s après son démarrage, l'API met à jour les cabinets dont le référentiel a plus de 30 jours : elle lirait le
  // simulateur et retirerait leurs fiches. Démarrée sans lui, elle le fait elle-même sur le service officiel.
  const enRetard = sql(
    `SELECT COUNT(*) FROM cabinets c LEFT JOIN cabinet_referentiel_prefs p ON p.cabinet_id = c.id
     WHERE p.maj_le IS NULL OR p.maj_le < NOW() - INTERVAL '29 days'`,
  );
  if (enRetard !== "0") fail(`${enRetard} cabinet(s) attendent leur mise à jour mensuelle du référentiel : laisser d'abord l'API la faire`);
  simulateur = await demarrerSimulateurDila({ version: 1 });
  const urlDilaDocker = simulateur.url.replace("127.0.0.1", "host.docker.internal");
  apiRedirigee = true;
  if (!relancerApi(urlDilaDocker)) fail("relance de l'API avec le simulateur DILA");
  await attendreSante();
  ok(`simulateur DILA ${simulateur.url}`);

  const jeton = await creerCabinet();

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

  // Instance sur un dossier du cabinet.
  const dossierId = randomUUID();
  const creerDossier = await jsonFetch(jeton, "/dossiers", {
    method: "POST",
    body: JSON.stringify({
      id: dossierId,
      idempotence_cle: `jur-${dossierId}`,
      nom: "Tilleuls",
      chemise: "kraft",
      juridiction: "Tribunal judiciaire de Lyon",
      numero_rg: "24/01234",
      type_dossier: "contentieux",
      etape: "instruction",
      restreint: false,
    }),
  });
  if (creerDossier.statut !== 200) fail(`créer dossier ${creerDossier.statut} ${creerDossier.texte.slice(0, 200)}`);

  // Juridiction TJ retenue via sync — retrouver son contact_id.
  const tjRef = "11111111-1111-4111-8111-111111111101";
  const duCabinet = `cabinet_id = '${cabinet}'`;
  const tjContact = sql(`SELECT id FROM contacts WHERE ${duCabinet} AND referentiel_id = '${tjRef}'`);
  if (!/^[0-9a-f-]{36}$/i.test(tjContact)) fail("contact TJ absent après sync");

  const ordreInst = Number(sql(`SELECT COALESCE(MAX(ordre), 0) + 1 FROM dossier_instances WHERE dossier_id = '${dossierId}'`));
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
  const nomTj = sql(`SELECT nom FROM contacts WHERE ${duCabinet} AND referentiel_id = '${tjRef}'`);
  if (!nomTj.includes("Métropole")) fail(`TJ non renommé : ${nomTj}`);
  // Instance toujours là (pas d'effacement).
  if (sql(`SELECT COUNT(*) FROM dossier_instances WHERE id = '${instanceId}'`) !== "1") fail("instance perdue après sync V2");
  ok(`sync V2 retires=${sync2.corps.retires}, TJ renommé, instance conservée`);

  // Échec référentiel : message français, données intactes.
  simulateur.couper(true);
  const syncCoup = await jsonFetch(jeton, "/cabinet/referentiel/synchroniser", { method: "POST" });
  if (syncCoup.statut !== 503) fail(`sync coupé attend 503, reçu ${syncCoup.statut}`);
  if (!/indisponible/i.test(syncCoup.texte)) {
    fail(`message coupure : ${syncCoup.texte.slice(0, 200)}`);
  }
  if (sql(`SELECT COUNT(*) FROM contacts WHERE ${duCabinet} AND referentiel_id = '${tjRef}'`) !== "1") {
    fail("données effacées alors que le référentiel est coupé");
  }
  ok("essai négatif : référentiel coupé → 503, données intactes");

  simulateur.couper(false);

  // Cour de cassation / Conseil d'État (fiches sans pivot, nom exact).
  const nNat = Number(
    sql(`SELECT COUNT(*) FROM contacts WHERE ${duCabinet} AND organisme_type IN ('cour_cassation','conseil_etat') AND referentiel_id IS NOT NULL`),
  );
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
  await partieTauri(dossierId);
  console.log("juridictions-administrations: OK (API + Tauri)");
}

async function partieTauri(dossierId) {
  const session = creerSession("juridictions");
  const { evaluate, marque, resetPostes, stopApp } = session;
  const posteId = "jur";
  const port = "9361";
  resetPostes([posteId]);
  const creds = {
    email: titulaire,
    password: demoPassword,
    nomAppareil: `Juridictions ${marque}`,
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
    await cliquer(send, "[data-testid=nav-contacts]");
    await attendre("contacts", `Boolean(document.querySelector("[data-testid=ecran-contacts]"))`);

    await cliquer(send, "[data-testid=contacts-filtre-organismes]");
    await attendre("filtre organismes appliqué", `Boolean(document.querySelector("[data-testid=contacts-filtre-organismes][aria-pressed=true]"))`, 5_000);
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

    // Ouvrir la première ligne de la liste filtrée, une fois l'annuaire lu.
    const ligne = "[data-testid=contacts-ligne]";
    await attendre("organismes dans la liste", `document.querySelector("${ligne}") !== null`, 60_000);
    const premiere = await evaluate(send, `document.querySelector("${ligne}").dataset.contactId`);
    await cliquer(send, `${ligne}[data-contact-id="${premiere}"]`);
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
      await cliquer(send, "[data-testid=contacts-onglet-chambres]");
      await attendre("chambres", `Boolean(document.querySelector("[data-testid=fiche-chambres-services]"))`);
      ok("onglet Chambres et services");
    } else {
      ok("onglet Chambres absent (administration ou pas encore synchro) — toléré");
    }

    // Survol seulement : un clic ouvrirait le dossier et quitterait l'aperçu, où se trouvent les instances.
    await cliquer(send, "[data-testid=nav-dossiers]");
    await survoler(send, `[data-testid=liste-dossier][data-dossier-id="${dossierId}"]`, { delaiMs: 30_000 });
    await attendre("aperçu du dossier", `Boolean(document.querySelector('[data-testid=dossiers-apercu][data-dossier-id="${dossierId}"]'))`);
    await cliquer(send, "[data-testid=dossier-instances-ajouter]");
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
    session.fermer();
  }
}

main().catch((err) => {
  restaurer();
  console.error(`juridictions-administrations: FAIL — ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
