#!/usr/bin/env node
/**
 * Conflits généralisés — deux postes Tauri (docs/conflits.md § 4–5, PLAN).
 *
 * Critères :
 * - un conflit par table (dossiers, parties, temps, brouillons, taux), modification hors ligne ;
 * - conflit signalé dans l'app ;
 * - S5 : conflit sur dossier restreint ; journal absent du SQLite du poste non autorisé ;
 * - fausse alerte J3 : écriture séquentielle du même poste ≠ conflit ;
 * - refus 400/403/404/409 : table locale, file débloquée, message affiché, écriture suivante OK ;
 * - un champ seul par table ; table inconnue consignée sans bloquer ; PUT/PATCH/DELETE explicites.
 *
 * L'API doit exposer `temps_saisis.revision` (migration 019). Sinon le script échoue.
 *
 * Usage : node tests/recette/conflits-poste-tauri.mjs [--build]
 * Par défaut, l'app est lancée par `tauri dev` (serveur Vite). Avec --build, elle est construite avec
 * l'interface embarquée (`tauri build --debug --no-bundle`, dossier cible `target-recette`) et lancée
 * sans serveur Vite : mode du critère de solde de la dette « instabilité au lancement » (30 passes
 * consécutives). Jamais le mode par défaut.
 * Ne journalise aucun secret.
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  CHAMP_SEUL_PAR_TABLE,
  TABLES_MODIFIABLES,
} from "../../apps/poste/src/sync/uploadContrat.ts";
import { preparerPosteRecette } from "./lib/construire-poste.mjs";
import {
  demoAccessToken,
  demoEmail,
  demoPassword,
  totpSecretB32,
} from "./lib/demo-auth.mjs";
import { lieuxPoste } from "./lib/effacer-poste.mjs";
import { creerSession, racineInstance, sleep, sqlServeur } from "./lib/poste-session.mjs";

const session = creerSession("conflits-poste");
const { fail, instanceUrl, api, evaluate, ouvrirReglages } = session;
const marque = String(Date.now()).slice(-6);

const collabEmail = "collab-j5@cabinet-fictif.example";
const collabPassword = "MotDePasseCollab123!";
const collabTotp = "NB2W45DFOJXXE4ZAMFXGI2LTORUGS4ZA";

async function apiConflitsPrete() {
  try {
    const colonne = await sqlServeur(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'temps_saisis' AND column_name = 'revision'`,
    );
    return colonne === "1";
  } catch {
    return false;
  }
}

function portPoste(id) {
  if (id === "a") return "9252";
  if (id === "b") return "9253";
  if (id === "c") return "9254";
  throw new Error(`poste inconnu: ${id}`);
}

/** Mode build : binaire à interface embarquée, sans serveur Vite (voir l'en-tête). */
const modeBuild = process.argv.includes("--build");

function compose(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", ...args],
      { cwd: racineInstance(), stdio: "ignore" },
    );
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`compose ${args[0]}`))));
  });
}

async function attendreSql(requete, attendu, ms = 90_000) {
  const start = Date.now();
  let vu = "";
  while (Date.now() - start < ms) {
    vu = await sqlServeur(requete);
    if (vu === attendu) return vu;
    await sleep(500);
  }
  throw new Error(`sql ${vu || "vide"} ≠ ${attendu}`);
}

/** Lance le poste (relance unique sur la signature « #root vide »), exécute `fn`, puis l'arrête. */
async function avecPoste(id, email, password, secret, nom, fn) {
  const { child, page } = await session.ouvrirPoste(id, portPoste(id), {
    email,
    password,
    secret,
    nomAppareil: nom,
    mode: modeBuild ? "copie" : "dev",
  });
  try {
    return await fn(page.send, child);
  } catch (err) {
    console.error(child.logTail());
    throw err;
  } finally {
    page.ws.close();
    await session.stopApp(child);
  }
}

/**
 * Poste synchronisé, synchro coupée, écritures locales (file d'envoi), arrêt. La synchro repart seule au lancement
 * suivant : c'est alors que la file part.
 */
async function ecrireApresDeconnexion(id, email, password, secret, nom, idsJeu, fn) {
  return avecPoste(id, email, password, secret, nom, async (send, child) => {
    await attendreJeuLocal(send, idsJeu);
    await session.couperSynchro(send);
    const result = await fn(send, child);
    const crud = await hook(send, `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud")`);
    if (!(Number(crud?.[0]?.n ?? 0) >= 1)) throw new Error("file ps_crud vide après écriture hors ligne");
    return result;
  });
}

async function hook(send, expression) {
  return evaluate(send, expression);
}

async function attendreSante(ms = 60_000) {
  const debut = Date.now();
  while (Date.now() - debut < ms) {
    const reponse = await fetch(`${instanceUrl}/health`).catch(() => null);
    if (reponse?.ok) return;
    await sleep(500);
  }
  throw new Error("instance non saine après reprise");
}

/** Les hooks apparaissent dès que le cabinet est là ; les dossiers du jeu peuvent suivre. */
async function attendreLigneLocale(send, table, id, ms = 180_000) {
  if (!TABLES_MODIFIABLES.includes(table) && table !== "dossiers") {
    throw new Error(`table non attendue: ${table}`);
  }
  const debut = Date.now();
  while (Date.now() - debut < ms) {
    const rows = await hook(
      send,
      `window.__legalosRecette.lireSqlite(${JSON.stringify(`SELECT id FROM ${table} WHERE id = ?`)}, ${JSON.stringify([id])})`,
    );
    if (Array.isArray(rows) && rows.length > 0) return;
    await sleep(300);
  }
  const counts = await hook(
    send,
    `window.__legalosRecette.lireSqlite("SELECT (SELECT COUNT(*) FROM dossiers) AS d, (SELECT COUNT(*) FROM parties) AS p, (SELECT COUNT(*) FROM cabinets) AS c")`,
  );
  throw new Error(
    `ligne absente en local: ${table}/${id} (counts=${JSON.stringify(counts)})`,
  );
}

async function attendreJeuLocal(send, ids) {
  for (const cas of TABLES_CONFLIT) {
    await attendreLigneLocale(send, cas.table, ids[cas.idKey]);
  }
  await attendreLigneLocale(send, "dossiers", ids.dossierRestreintId);
}

/** Attend que la ligne locale (téléchargée) égale le serveur — pas de forçage. */
async function attendreRevisionLocale(send, table, id, ms = 120_000) {
  const debut = Date.now();
  let locale = 0;
  let serveur = 0;
  let jurLocale = "";
  let jurServeur = "";
  while (Date.now() - debut < ms) {
    serveur = Number(
      await sqlServeur(`SELECT revision::text FROM ${table} WHERE id = '${id}'`),
    );
    if (table === "dossiers") {
      jurServeur = await sqlServeur(`SELECT juridiction FROM dossiers WHERE id = '${id}'`);
    }
    const rows = await hook(
      send,
      `window.__legalosRecette.lireSqlite(${JSON.stringify(
        table === "dossiers"
          ? `SELECT revision AS v, juridiction AS j FROM ${table} WHERE id = ?`
          : `SELECT revision AS v FROM ${table} WHERE id = ?`,
      )}, ${JSON.stringify([id])})`,
    );
    locale = Array.isArray(rows) ? Number(rows[0]?.v ?? 0) : 0;
    jurLocale = Array.isArray(rows) ? String(rows[0]?.j ?? "") : "";
    const revOk = locale >= 1 && locale === serveur;
    const jurOk = table !== "dossiers" || (jurLocale !== "" && jurLocale === jurServeur);
    if (revOk && jurOk) return { locale, serveur };
    await sleep(400);
  }
  throw new Error(
    `révision locale non alignée par sync: ${table}/${id} local=${locale} serveur=${serveur}` +
      (table === "dossiers" ? ` jurLocal=${jurLocale || "vide"} jurServeur=${jurServeur}` : ""),
  );
}

/** Après un PATCH accepté : `appliquer_revision_locale` met à jour `revision_edition`. */
async function attendreRevisionEdition(send, id, revisionAttendue, ms = 60_000) {
  const debut = Date.now();
  let vu = 0;
  while (Date.now() - debut < ms) {
    const rows = await hook(
      send,
      `window.__legalosRecette.lireSqlite("SELECT revision AS v FROM revision_edition WHERE id = ?", ${JSON.stringify([id])})`,
    );
    vu = Array.isArray(rows) ? Number(rows[0]?.v ?? 0) : 0;
    if (vu === revisionAttendue) return;
    await sleep(300);
  }
  throw new Error(
    `revision_edition non mise à jour après PATCH: id=${id} vu=${vu} attendu=${revisionAttendue}`,
  );
}

async function creerJeuApi(jeton) {
  const headers = {
    authorization: `Bearer ${jeton}`,
    "content-type": "application/json",
  };
  const dossierId = randomUUID();
  const partieId = randomUUID();
  const tempsId = randomUUID();
  const brouillonId = randomUUID();
  const tauxId = randomUUID();
  const dossierRestreintId = randomUUID();

  const dossier = await fetch(`${api}/dossiers`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: dossierId,
      idempotence_cle: `conflits-d-${marque}`,
      nom: `Conflit public ${marque}`,
      chemise: "kraft",
      juridiction: "TJ Nanterre",
      numero_rg: `RG${marque}P`,
      restreint: false,
    }),
  });
  if (!dossier.ok) throw new Error(`créer dossier → ${dossier.status}`);

  const partie = await fetch(`${api}/dossiers/${dossierId}/parties`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: partieId,
      idempotence_cle: `conflits-p-${marque}`,
      role: "client",
      nom: `Partie ${marque}`,
    }),
  });
  if (!partie.ok) throw new Error(`créer partie → ${partie.status}`);

  const temps = await fetch(`${api}/temps`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: tempsId,
      dossier_id: dossierId,
      minutes: 30,
      libelle: `Temps ${marque}`,
      taux_centimes_heure: 25000,
      idempotence_cle: `conflits-t-${marque}`,
    }),
  });
  if (!temps.ok) throw new Error(`créer temps → ${temps.status}`);

  const brouillon = await fetch(`${api}/brouillons-facture`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: brouillonId,
      dossier_id: dossierId,
      temps_id: tempsId,
      libelle: `Brouillon ${marque}`,
      ht_centimes: 12500,
      taux_centimes_heure: 25000,
      idempotence_cle: `conflits-b-${marque}`,
    }),
  });
  if (!brouillon.ok) throw new Error(`créer brouillon → ${brouillon.status}`);

  const taux = await fetch(`${api}/taux-horaires`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: tauxId,
      dossier_id: dossierId,
      centimes_par_heure: 30000,
      idempotence_cle: `conflits-x-${marque}`,
    }),
  });
  if (!taux.ok) throw new Error(`créer taux → ${taux.status}`);

  const restreint = await fetch(`${api}/dossiers`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: dossierRestreintId,
      idempotence_cle: `conflits-r-${marque}`,
      nom: `Conflit restreint ${marque}`,
      chemise: "bleu-classeur",
      juridiction: "TJ Paris",
      numero_rg: `RG${marque}R`,
      restreint: true,
    }),
  });
  if (!restreint.ok) throw new Error(`créer dossier restreint → ${restreint.status}`);

  return { dossierId, partieId, tempsId, brouillonId, tauxId, dossierRestreintId };
}

const TABLES_CONFLIT = [
  { table: "dossiers", idKey: "dossierId", valeurA: `JA-${marque}`, valeurB: `JB-${marque}` },
  { table: "parties", idKey: "partieId", valeurA: "adversaire", valeurB: "confrere" },
  { table: "temps_saisis", idKey: "tempsId", valeurA: `TA-${marque}`, valeurB: `TB-${marque}` },
  {
    table: "brouillons_facture",
    idKey: "brouillonId",
    valeurA: `BA-${marque}`,
    valeurB: `BB-${marque}`,
  },
  { table: "taux_horaires", idKey: "tauxId", valeurA: 31000, valeurB: 32000 },
];

// ——— entrée ———

const sante = await fetch(`${instanceUrl}/health`).catch(() => null);
if (!sante?.ok) fail("instance injoignable");

if (!(await apiConflitsPrete())) {
  fail("API des conflits absente (colonne temps_saisis.revision, migration 019)");
}

for (const table of TABLES_MODIFIABLES) {
  if (!CHAMP_SEUL_PAR_TABLE[table]) fail(`champ seul manquant pour ${table}`);
}

if (modeBuild) preparerPosteRecette({ construire: true, etiquette: "conflits-poste" });

// Reprise si un run précédent a laissé api/powersync en pause.
await compose(["unpause", "api", "powersync"]).catch(() => undefined);
await attendreSante().catch(() => undefined);

// « c » = poste du collaborateur (S5), sur une base neuve.
session.resetPostes(["a", "b", "c"]);
console.log("conflits-poste: bases locales réinitialisées");

const jetonA = await demoAccessToken(api, `Conflits API ${marque}`);
const ids = await creerJeuApi(jetonA);
console.log("conflits-poste: jeu de données API créé");
// Laisse PowerSync répliquer Postgres → buckets avant le premier sync poste.
await sleep(8_000);

// Sync initiale des deux postes (attend le jeu API en SQLite).
await avecPoste("a", demoEmail, demoPassword, totpSecretB32, "Poste conflits A", async (send) => {
  await attendreJeuLocal(send, ids);
  console.log("conflits-poste: poste A a le jeu en local");
});
await avecPoste("b", demoEmail, demoPassword, totpSecretB32, "Poste conflits B", async (send) => {
  await attendreJeuLocal(send, ids);
  console.log("conflits-poste: poste B a le jeu en local");
});

// ——— un conflit par table (hors ligne) ———
await ecrireApresDeconnexion(
  "a",
  demoEmail,
  demoPassword,
  totpSecretB32,
  "Poste conflits A",
  ids,
  async (send) => {
    for (const cas of TABLES_CONFLIT) {
      const id = ids[cas.idKey];
      const champ = CHAMP_SEUL_PAR_TABLE[cas.table];
      await hook(
        send,
        `window.__legalosRecette.patchChampSeul(${JSON.stringify(cas.table)}, ${JSON.stringify(id)}, ${JSON.stringify(cas.valeurA)})`,
      );
      const rows = await hook(
        send,
        `window.__legalosRecette.lireSqlite(${JSON.stringify(`SELECT ${champ} AS v FROM ${cas.table} WHERE id = ?`)}, ${JSON.stringify([id])})`,
      );
      const vu = Array.isArray(rows) ? rows[0]?.v : undefined;
      if (String(vu) !== String(cas.valeurA)) {
        throw new Error(`patch A non appliqué ${cas.table}.${champ} (vu=${vu})`);
      }
    }
  },
);
{
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(lieuxPoste("a").base, { readOnly: true });
  const crud = db.prepare("SELECT COUNT(*) AS n FROM ps_crud").get();
  const jur = db
    .prepare("SELECT juridiction FROM dossiers WHERE id = ?")
    .get(ids.dossierId);
  console.log(
    `conflits-poste: après écriture A (sqlite fichier) crud=${JSON.stringify(crud)} jur=${JSON.stringify(jur)}`,
  );
  db.close();
}
await ecrireApresDeconnexion(
  "b",
  demoEmail,
  demoPassword,
  totpSecretB32,
  "Poste conflits B",
  ids,
  async (send) => {
    for (const cas of TABLES_CONFLIT) {
      const id = ids[cas.idKey];
      const champ = CHAMP_SEUL_PAR_TABLE[cas.table];
      await hook(
        send,
        `window.__legalosRecette.patchChampSeul(${JSON.stringify(cas.table)}, ${JSON.stringify(id)}, ${JSON.stringify(cas.valeurB)})`,
      );
      const rows = await hook(
        send,
        `window.__legalosRecette.lireSqlite(${JSON.stringify(`SELECT ${champ} AS v FROM ${cas.table} WHERE id = ?`)}, ${JSON.stringify([id])})`,
      );
      const vu = Array.isArray(rows) ? rows[0]?.v : undefined;
      if (String(vu) !== String(cas.valeurB)) {
        throw new Error(`patch B non appliqué ${cas.table}.${champ} (vu=${vu})`);
      }
    }
  },
);

for (const id of ["a", "b"]) {
  await avecPoste(id, demoEmail, demoPassword, totpSecretB32, `Poste sync ${id}`, async (send, child) => {
    const crud = await hook(
      send,
      `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud")`,
    );
    const jur = await hook(
      send,
      `window.__legalosRecette.lireSqlite("SELECT juridiction AS v FROM dossiers WHERE id = ?", ${JSON.stringify([ids.dossierId])})`,
    );
    const refus = await hook(send, `window.__legalosRecette.readRefus()`);
    console.log(
      `conflits-poste: sync ${id} ps_crud=${JSON.stringify(crud)} jur=${JSON.stringify(jur)} refus=${JSON.stringify(refus)}`,
    );
    console.log(`conflits-poste: sync ${id} log=${child.logTail().replace(/\s+/g, " ").slice(-500)}`);
    await sleep(8_000);
    const jurServeur = await sqlServeur(
      `SELECT juridiction FROM dossiers WHERE id = '${ids.dossierId}'`,
    );
    console.log(`conflits-poste: sync ${id} juridiction serveur=${jurServeur}`);
  });
}

for (const cas of TABLES_CONFLIT) {
  const champ = CHAMP_SEUL_PAR_TABLE[cas.table];
  const requete = `SELECT COUNT(*) FROM journal_modifications
       WHERE table_cible = '${cas.table}' AND champ = '${champ}' AND conflit
         AND enregistrement_id = '${ids[cas.idKey]}'`;
  const debut = Date.now();
  let n = 0;
  while (Date.now() - debut < 90_000) {
    n = Number(await sqlServeur(requete));
    if (n >= 1) break;
    await sleep(500);
  }
  if (n < 1) fail(`conflit non journalisé pour ${cas.table}.${champ}`);
}
console.log("conflits-poste: OK — un conflit par table");

// Signalement dans l'app (les deux postes).
for (const id of ["a", "b"]) {
  await avecPoste(id, demoEmail, demoPassword, totpSecretB32, `Poste signal ${id}`, async (send) => {
    const debut = Date.now();
    let vu = false;
    while (Date.now() - debut < 60_000) {
      vu = Boolean(
        await evaluate(send, `Boolean(document.querySelector("[data-testid=conflit-sync]"))`),
      );
      if (vu) break;
      const n = await hook(send, `window.__legalosRecette.readConflits()`);
      if (Number(n) > 0) {
        await ouvrirReglages(send);
      }
      await sleep(400);
    }
    if (!vu) fail(`conflit non signalé sur le poste ${id}`);
  });
}
console.log("conflits-poste: OK — conflit signalé");

// ——— S5 : conflit sur dossier restreint (A et B autorisés), absent chez le collab ———
await ecrireApresDeconnexion(
  "a",
  demoEmail,
  demoPassword,
  totpSecretB32,
  "Poste S5 A",
  ids,
  async (send) => {
    await hook(
      send,
      `window.__legalosRecette.patchChampSeul("dossiers", ${JSON.stringify(ids.dossierRestreintId)}, ${JSON.stringify(`RS-A-${marque}`)})`,
    );
  },
);
await ecrireApresDeconnexion(
  "b",
  demoEmail,
  demoPassword,
  totpSecretB32,
  "Poste S5 B",
  ids,
  async (send) => {
    await hook(
      send,
      `window.__legalosRecette.patchChampSeul("dossiers", ${JSON.stringify(ids.dossierRestreintId)}, ${JSON.stringify(`RS-B-${marque}`)})`,
    );
  },
);

for (const id of ["a", "b"]) {
  await avecPoste(id, demoEmail, demoPassword, totpSecretB32, `Poste S5 sync ${id}`, async (send, child) => {
    const crud = await hook(
      send,
      `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud")`,
    );
    const refus = await hook(send, `window.__legalosRecette.readRefus()`);
    console.log(
      `conflits-poste: S5 sync ${id} ps_crud=${JSON.stringify(crud)} refus=${JSON.stringify(refus)} log=${child.logTail().replace(/\s+/g, " ").slice(-400)}`,
    );
    const debut = Date.now();
    let rev = "1";
    while (Date.now() - debut < 90_000) {
      rev = await sqlServeur(
        `SELECT revision::text FROM dossiers WHERE id = '${ids.dossierRestreintId}'`,
      );
      if (Number(rev) >= 2) break;
      await sleep(500);
    }
    console.log(`conflits-poste: S5 sync ${id} revision serveur=${rev}`);
  });
}

const journalRestreintDebut = Date.now();
let journalRestreint = 0;
while (Date.now() - journalRestreintDebut < 90_000) {
  journalRestreint = Number(
    await sqlServeur(
      `SELECT COUNT(*) FROM journal_modifications
       WHERE dossier_id = '${ids.dossierRestreintId}' AND conflit`,
    ),
  );
  if (journalRestreint >= 1) break;
  await sleep(500);
}
if (journalRestreint < 1) fail("conflit du dossier restreint non journalisé côté serveur");

// Poste « c » : SQLite isolé. Réutiliser « b » laisserait le dossier restreint du titulaire.
await avecPoste(
  "c",
  collabEmail,
  collabPassword,
  collabTotp,
  "Poste S5 collab",
  async (send) => {
    const debut = Date.now();
    let n = -1;
    let count = -1;
    while (Date.now() - debut < 60_000) {
      n = Number(
        await hook(
          send,
          `window.__legalosRecette.compterJournalDossier(${JSON.stringify(ids.dossierRestreintId)})`,
        ),
      );
      const dossiers = await hook(
        send,
        `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM dossiers WHERE id = ?", [${JSON.stringify(ids.dossierRestreintId)}])`,
      );
      count = Array.isArray(dossiers) ? Number(dossiers[0]?.n ?? 0) : 0;
      // Attendre que la sync collab ait au moins reçu le cabinet (sinon assertion vacueuse).
      const cabinets = await hook(
        send,
        `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM cabinets")`,
      );
      const nCab = Array.isArray(cabinets) ? Number(cabinets[0]?.n ?? 0) : 0;
      if (nCab >= 1 && n === 0 && count === 0) break;
      if (nCab >= 1 && (n !== 0 || count !== 0)) break;
      await sleep(400);
    }
    if (Number(n) !== 0) {
      fail(`journal restreint présent chez le collab non autorisé (n=${n})`);
    }
    if (count !== 0) fail(`dossier restreint présent dans SQLite collab (n=${count})`);
  },
);
console.log("conflits-poste: OK — S5 journal restreint absent du poste non autorisé");

// ——— fausse alerte : reprise réelle du même poste (sans fixerRevisionEdition) ———
// Base neuve : le téléchargement PowerSync livre la révision serveur (comme « apres refus B »).
// Une base polluée par les écritures hors ligne du conflit peut rester figée (JA/rév. 1).
session.resetPostes(["a"]);
const nomFausse = "Poste fausse sequentiel";
let avantFausse = 0;
await avecPoste("a", demoEmail, demoPassword, totpSecretB32, nomFausse, async (send) => {
  await attendreJeuLocal(send, ids);
  // Reprise réelle : révision (et juridiction) reçues par sync, pas un crochet.
  await attendreRevisionLocale(send, "dossiers", ids.dossierId);
  avantFausse = Number(
    await sqlServeur(
      `SELECT COUNT(*) FROM journal_modifications
       WHERE table_cible = 'dossiers' AND enregistrement_id = '${ids.dossierId}' AND conflit`,
    ),
  );
  await hook(
    send,
    `window.__legalosRecette.patchChampSeul("dossiers", ${JSON.stringify(ids.dossierId)}, ${JSON.stringify(`SEQ1-${marque}`)})`,
  );
  await attendreSql(
    `SELECT juridiction FROM dossiers WHERE id = '${ids.dossierId}'`,
    `SEQ1-${marque}`,
  );
  const revApresSeq1 = Number(
    await sqlServeur(`SELECT revision::text FROM dossiers WHERE id = '${ids.dossierId}'`),
  );
  // Production : appliquer_revision_locale après PATCH réussi — pas de forçage test.
  await attendreRevisionEdition(send, ids.dossierId, revApresSeq1);
  await hook(
    send,
    `window.__legalosRecette.patchChampSeul("dossiers", ${JSON.stringify(ids.dossierId)}, ${JSON.stringify(`SEQ2-${marque}`)})`,
  );
  await attendreSql(
    `SELECT juridiction FROM dossiers WHERE id = '${ids.dossierId}'`,
    `SEQ2-${marque}`,
  );
});
await sleep(2_000);
const apresFausse = Number(
  await sqlServeur(
    `SELECT COUNT(*) FROM journal_modifications
     WHERE table_cible = 'dossiers' AND enregistrement_id = '${ids.dossierId}' AND conflit`,
  ),
);
if (apresFausse > avantFausse) {
  fail(`fausse alerte de conflit (même poste) : ${avantFausse} → ${apresFausse}`);
}
console.log("conflits-poste: OK — pas de fausse alerte (même poste)");

// Base reçue d'un autre poste : B écrit, A télécharge, A modifie — revision_base = reçue.
const valeurAutre = `AUTRE-${marque}`;
const valeurApresTelechargement = `APRES-DL-${marque}`;
await avecPoste("b", demoEmail, demoPassword, totpSecretB32, "Poste autre revision", async (send) => {
  await hook(
    send,
    `window.__legalosRecette.patchChampSeul("dossiers", ${JSON.stringify(ids.dossierId)}, ${JSON.stringify(valeurAutre)})`,
  );
  await attendreSql(
    `SELECT juridiction FROM dossiers WHERE id = '${ids.dossierId}'`,
    valeurAutre,
  );
});
const revApresAutre = Number(
  await sqlServeur(`SELECT revision::text FROM dossiers WHERE id = '${ids.dossierId}'`),
);
await avecPoste("a", demoEmail, demoPassword, totpSecretB32, nomFausse, async (send) => {
  // Téléchargement de la modification de B (juridiction + révision).
  const debut = Date.now();
  let jur = "";
  while (Date.now() - debut < 120_000) {
    const rows = await hook(
      send,
      `window.__legalosRecette.lireSqlite("SELECT juridiction AS j, revision AS r FROM dossiers WHERE id = ?", ${JSON.stringify([ids.dossierId])})`,
    );
    jur = Array.isArray(rows) ? String(rows[0]?.j ?? "") : "";
    const rev = Array.isArray(rows) ? Number(rows[0]?.r ?? 0) : 0;
    if (jur === valeurAutre && rev === revApresAutre) break;
    await sleep(400);
  }
  if (jur !== valeurAutre) {
    fail(`téléchargement de l'autre poste absent (jur=${jur || "vide"})`);
  }
  const { locale: revRecue } = await attendreRevisionLocale(send, "dossiers", ids.dossierId);
  if (revRecue !== revApresAutre) {
    fail(`révision reçue ${revRecue} ≠ serveur après autre poste ${revApresAutre}`);
  }
  await hook(
    send,
    `window.__legalosRecette.patchChampSeul("dossiers", ${JSON.stringify(ids.dossierId)}, ${JSON.stringify(valeurApresTelechargement)})`,
  );
  await attendreSql(
    `SELECT juridiction FROM dossiers WHERE id = '${ids.dossierId}'`,
    valeurApresTelechargement,
  );
  // Preuve : la base envoyée est la révision vue avant édition (reçue), pas un crochet.
  const baseJournal = Number(
    await sqlServeur(
      `SELECT revision_base::text FROM journal_modifications
       WHERE table_cible = 'dossiers' AND enregistrement_id = '${ids.dossierId}'
         AND champ = 'juridiction'
         AND valeur_appliquee = '${valeurApresTelechargement.replaceAll("'", "''")}'
       ORDER BY cree_le DESC LIMIT 1`,
    ),
  );
  if (baseJournal !== revRecue) {
    fail(
      `base_revision forcée ou incorrecte : journal=${baseJournal} reçue=${revRecue}`,
    );
  }
});
console.log("conflits-poste: OK — pas de fausse alerte (base = révision reçue)");

// ——— refus puis écriture valide ; table inconnue ; DELETE ———
await avecPoste("a", demoEmail, demoPassword, totpSecretB32, "Poste refus", async (send) => {
  await hook(
    send,
    `window.__legalosRecette.injecterCrud({ op: "DELETE", table: "dossiers", id: ${JSON.stringify(ids.dossierId)} })`,
  );
  const typeDiligence = await hook(
    send,
    `window.__legalosRecette.lireSqlite("SELECT id FROM types_diligence LIMIT 1")`,
  );
  const typeId = Array.isArray(typeDiligence) ? typeDiligence[0]?.id : null;
  if (!typeId) fail("types_diligence absent pour l'essai table non traitée par le connecteur");
  await hook(
    send,
    `window.__legalosRecette.injecterCrud({ op: "PATCH", table: "types_diligence", id: ${JSON.stringify(typeId)}, data: { actif: 0 } })`,
  );
  // Laisse le connecteur traiter la file.
  await sleep(4_000);
  const refus = await hook(send, `window.__legalosRecette.readRefus()`);
  if (!refus || !refus.message) fail("refus non consigné / message absent");
  await ouvrirReglages(send);
  const debut = Date.now();
  let vu = false;
  while (Date.now() - debut < 30_000) {
    vu = Boolean(await evaluate(send, `Boolean(document.querySelector("[data-testid=refus-sync]"))`));
    if (vu) break;
    await ouvrirReglages(send);
    await sleep(400);
  }
  if (!vu) fail("message de refus non affiché");

  // Écriture valide suivante : doit partir et arriver sur B.
  const libelleValide = `APRES-REFUS-${marque}`;
  await hook(
    send,
    `window.__legalosRecette.patchChampSeul("temps_saisis", ${JSON.stringify(ids.tempsId)}, ${JSON.stringify(libelleValide)})`,
  );
  await sleep(3_000);
  await attendreSql(
    `SELECT libelle FROM temps_saisis WHERE id = '${ids.tempsId}'`,
    libelleValide,
  );
});

// Base B neuve : prouve que l'écriture est dans le bucket (téléchargement complet).
// Après de nombreux cycles Tauri le flux incrémental peut laisser une valeur locale figée.
session.resetPostes(["b"]);
await avecPoste("b", demoEmail, demoPassword, totpSecretB32, "Poste apres refus B", async (send, child) => {
  await sleep(3_000);
  const attendu = `APRES-REFUS-${marque}`;
  const debut = Date.now();
  let vu = "";
  while (Date.now() - debut < 180_000) {
    const rows = await hook(
      send,
      `window.__legalosRecette.lireSqlite("SELECT libelle FROM temps_saisis WHERE id = ?", [${JSON.stringify(ids.tempsId)}])`,
    );
    vu = Array.isArray(rows) ? String(rows[0]?.libelle ?? "") : "";
    if (vu === attendu) break;
    await sleep(500);
  }
  if (vu !== attendu) {
    const serveur = await sqlServeur(
      `SELECT libelle FROM temps_saisis WHERE id = '${ids.tempsId}'`,
    );
    console.error(
      `conflits-poste: apres refus B local=${vu || "vide"} serveur=${serveur} log=${child.logTail().replace(/\s+/g, " ").slice(-400)}`,
    );
    fail(`écriture après refus absente sur B (${vu || "vide"})`);
  }
});
console.log("conflits-poste: OK — refus consignés, file non bloquée, écriture suivante OK");

// ——— un champ seul (cabinets inclus) ———
// parties.role n'accepte que client | adversaire | confrere (le conflit laisse l'un des deux derniers).
// Le taux est un entier : la preuve compare la valeur journalisée, pas un motif contenant la marque.
const tauxSeul = 33000 + Number(marque.slice(-3));
const attendusChampSeul = {
  cabinets: `Seul ${marque}`,
  dossiers: `SEUL-dossiers-${marque}`,
  parties: "client",
  temps_saisis: `SEUL-temps_saisis-${marque}`,
  brouillons_facture: `SEUL-brouillons_facture-${marque}`,
  taux_horaires: String(tauxSeul),
};

await ecrireApresDeconnexion(
  "a",
  demoEmail,
  demoPassword,
  totpSecretB32,
  "Poste champ seul",
  ids,
  async (send) => {
    for (const table of TABLES_MODIFIABLES) {
      if (table === "cabinets") {
        await hook(
          send,
          `window.__legalosRecette.patchCabinetNom(${JSON.stringify(attendusChampSeul.cabinets)})`,
        );
        continue;
      }
      const idKey = TABLES_CONFLIT.find((c) => c.table === table)?.idKey;
      if (!idKey) continue;
      const valeur = table === "taux_horaires" ? tauxSeul : attendusChampSeul[table];
      await hook(
        send,
        `window.__legalosRecette.patchChampSeul(${JSON.stringify(table)}, ${JSON.stringify(ids[idKey])}, ${JSON.stringify(valeur)})`,
      );
    }
  },
);

await avecPoste("a", demoEmail, demoPassword, totpSecretB32, "Poste champ seul sync", async () => {
  await sleep(5_000);
});

for (const table of Object.keys(attendusChampSeul)) {
  const champ = CHAMP_SEUL_PAR_TABLE[table];
  const attendu = attendusChampSeul[table].replaceAll("'", "''");
  const n = Number(
    await sqlServeur(
      `SELECT COUNT(*) FROM journal_modifications
       WHERE table_cible = '${table}'
         AND champ = '${champ}'
         AND valeur_appliquee = '${attendu}'`,
    ),
  );
  if (n < 1) fail(`écriture d'un seul champ absente pour ${table}.${champ} (attendu ${attendu})`);
}
console.log("conflits-poste: OK — un champ seul par table");

console.log("conflits-poste: OK — tous les critères");
session.resetPostes(["a", "b", "c"]);
session.fermer();
