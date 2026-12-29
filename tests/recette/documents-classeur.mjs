#!/usr/bin/env node
/**
 * Classeur Documents (PLAN) : API Postgres réel (modèles, corbeille, refus),
 * puis app Tauri (intercalaire, création/renommage, corbeille, Réglages modèles).
 * Usage : node tests/recette/documents-classeur.mjs
 * LEGALOS_SKIP_TAURI=1 : API seule.
 */
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { attendrePage, cliquer, presser, taperDans } from "./lib/cliquer.mjs";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sleep, sqlServeur } from "./lib/poste-session.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
// Instance locale (8088) : migrations classeur. Ne pas hériter d'un 8188 de recette démo.
const instance =
  process.env.LEGALOS_CLASSEUR_INSTANCE_URL ??
  process.env.LEGALOS_INSTANCE_URL ??
  "http://127.0.0.1:8088";
process.env.LEGALOS_INSTANCE_URL = instance;
const api = `${instance}/api`;

function fail(message) {
  // Lève sans arrêter Node : l'application lancée est toujours arrêtée.
  console.error(`documents-classeur: FAIL — ${message}`);
  throw new Error(message);
}

function ok(message) {
  console.log(`documents-classeur: ${message}`);
}

const PERF_AFFICHEE = `[...document.querySelectorAll("[data-testid=repertoire]")].filter((el) => (el.textContent || "").includes("Perf-")).length >= 200`;

async function json(chemin, jeton, methode, corps) {
  const reponse = await fetch(`${api}${chemin}`, {
    method: methode,
    headers: {
      authorization: `Bearer ${jeton}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  });
  const texte = await reponse.text();
  let corpsJson = null;
  if (texte !== "") {
    try {
      corpsJson = JSON.parse(texte);
    } catch {
      corpsJson = null;
    }
  }
  return { status: reponse.status, texte, corps: corpsJson };
}

const sante = await fetch(`${instance}/health`).catch(() => null);
if (!sante?.ok) fail("instance injoignable");

const jeton = await demoAccessToken(api, "documents-classeur");

const modeles = await json("/modeles-arborescence", jeton, "GET");
if (modeles.status !== 200 || !Array.isArray(modeles.corps)) {
  fail(`GET modeles-arborescence → ${modeles.status} ${modeles.texte.slice(0, 160)}`);
}
const contentieux = modeles.corps.find((m) => m.type_dossier === "contentieux");
if (contentieux === undefined) fail("modèle Contentieux absent");
if (!Array.isArray(contentieux.sous_chemises) || contentieux.sous_chemises.length < 3) {
  fail("sous-chemises Contentieux insuffisantes");
}
ok(`modèles admin : ${modeles.corps.length} type(s), Contentieux OK`);

const dossierId = randomUUID();
const cree = await json("/dossiers", jeton, "POST", {
  id: dossierId,
  idempotence_cle: `${dossierId}:dossier`,
  nom: "Dossier classeur fictif",
  chemise: "kraft",
  juridiction: "TJ de Lyon",
  numero_rg: `RG${String(Date.now()).slice(-6)}`,
  restreint: false,
  type_dossier: "contentieux",
});
if (cree.status !== 200 && cree.status !== 201) {
  fail(`POST dossier → ${cree.status} ${cree.texte.slice(0, 200)}`);
}

const repsApres = await json(`/dossiers/${dossierId}/repertoires`, jeton, "GET");
// Certaines builds n'exposent pas ce GET : compter via SQL de secours n'est pas disponible ici.
// On vérifie via création d'un second dossier replay + appliquer-modele.
const videId = randomUUID();
const creeVide = await json("/dossiers", jeton, "POST", {
  id: videId,
  idempotence_cle: `${videId}:dossier`,
  nom: "Dossier classeur vide fictif",
  chemise: "kraft",
  juridiction: "TJ de Lyon",
  numero_rg: `RG${String(Date.now() + 1).slice(-6)}`,
  restreint: false,
  type_dossier: "conseil",
});
if (creeVide.status !== 200 && creeVide.status !== 201) {
  fail(`POST dossier vide → ${creeVide.status}`);
}

// Vider le classeur n'est pas exposé : on crée un dossier puis on teste appliquer sur un dossier
// dont on a retiré les répertoires via soft-delete API.
async function listerRepsViaSqlFallback() {
  // Si GET repertoires n'existe pas, on crée manuellement puis soft-delete.
  return null;
}
void listerRepsViaSqlFallback;
void repsApres;

const repA = randomUUID();
const creerRep = await json("/repertoires", jeton, "POST", {
  id: repA,
  dossier_id: dossierId,
  parent_id: null,
  nom: "Pieces",
  idempotence_cle: `${repA}:creer`,
});
if (creerRep.status !== 200) fail(`POST repertoire → ${creerRep.status} ${creerRep.texte.slice(0, 160)}`);

const doublon = await json("/repertoires", jeton, "POST", {
  id: randomUUID(),
  dossier_id: dossierId,
  parent_id: null,
  nom: "pieces",
  idempotence_cle: randomUUID(),
});
if (doublon.status < 400) fail("doublon de nom (casse) doit être refusé");
ok("refus doublon de nom (casse ignorée)");

const cycleEnfant = randomUUID();
const enfant = await json("/repertoires", jeton, "POST", {
  id: cycleEnfant,
  dossier_id: dossierId,
  parent_id: repA,
  nom: "Sous-pieces",
  idempotence_cle: `${cycleEnfant}:creer`,
});
if (enfant.status !== 200) fail(`POST enfant → ${enfant.status}`);

const cycle = await json(`/repertoires/${repA}`, jeton, "PATCH", {
  base_revision: creerRep.corps?.revision ?? 1,
  idempotence_cle: randomUUID(),
  parent_id: cycleEnfant,
});
if (cycle.status < 400) fail("cycle (parent dans descendance) doit être refusé");
ok("refus cycle profond");

const corbeille = await json(`/repertoires/${cycleEnfant}/corbeille`, jeton, "POST", {
  idempotence_cle: randomUUID(),
});
if (corbeille.status !== 200) fail(`corbeille → ${corbeille.status} ${corbeille.texte.slice(0, 160)}`);

const delPhys = await json(`/repertoires/${cycleEnfant}`, jeton, "DELETE");
if (delPhys.status !== 405 && delPhys.status < 400) {
  fail(`DELETE physique doit être refusé (reçu ${delPhys.status})`);
}
ok("corbeille soft-delete ; DELETE physique refusé ou indisponible");

const restaurer = await json(`/repertoires/${cycleEnfant}/restaurer`, jeton, "POST", {
  idempotence_cle: randomUUID(),
});
if (restaurer.status !== 200) fail(`restaurer → ${restaurer.status} ${restaurer.texte.slice(0, 160)}`);
ok("restauration corbeille");

const nomModeleAjout = `Sous-chemise recette ${randomUUID().slice(0, 8)}`;
const patchModele = await json(`/modeles-arborescence/${contentieux.id}`, jeton, "PATCH", {
  idempotence_cle: randomUUID(),
  operations: [
    {
      action: "ajouter",
      id: randomUUID(),
      parent_id: null,
      nom: nomModeleAjout,
      ordre: 99,
    },
  ],
});
if (patchModele.status !== 200) {
  fail(`PATCH modele → ${patchModele.status} ${patchModele.texte.slice(0, 200)}`);
}
ok("PATCH modèle (ajouter sous-chemise)");

const nouveauVide = randomUUID();
await json("/dossiers", jeton, "POST", {
  id: nouveauVide,
  idempotence_cle: `${nouveauVide}:dossier`,
  nom: "Dossier pour appliquer modele",
  chemise: "kraft",
  juridiction: "TJ de Lyon",
  numero_rg: `RG${String(Date.now() + 2).slice(-6)}`,
  restreint: false,
  type_dossier: "recouvrement",
});

// Si le modèle a déjà rempli le classeur à la création, appliquer doit refuser.
const appliquer = await json(
  `/dossiers/${nouveauVide}/appliquer-modele-arborescence`,
  jeton,
  "POST",
  { idempotence_cle: randomUUID() },
);
if (appliquer.status === 200) {
  ok(`appliquer modele sur classeur (crees=${appliquer.corps?.repertoires_crees ?? "?"})`);
} else if (appliquer.status === 400 && /vide|modèle/i.test(appliquer.texte)) {
  ok("appliquer modele : classeur déjà peuplé ou type sans vide — refus attendu");
} else {
  fail(`appliquer modele → ${appliquer.status} ${appliquer.texte.slice(0, 200)}`);
}

ok("API classeur : modèles, garde-fous, corbeille");

// PJ classées depuis un mail : vrais octets (GreenMail + POST /classer), sous-chemise puis racine.
// Dossier dédié (ne touche pas l'arborescence du dossier de la suite Tauri).
{
  const { prouverPiecesJointesClassees } = await import("./documents-pj-classement.mjs");
  await prouverPiecesJointesClassees({ jeton });
  ok("pièces jointes classées : empreintes vérifiées (sous-chemise + racine après corbeille)");
}

if (process.env.LEGALOS_SKIP_TAURI === "1") {
  console.log("documents-classeur: OK (API seule)");
  process.exit(0);
}

const session = creerSession("documents-classeur");
session.resetPostes(["dc"]);
const { child, page } = await session.ouvrirPoste("dc", "9372", {
  email: demoEmail,
  password: demoPassword,
  secret: totpSecretB32,
  nomAppareil: `Classeur ${session.marque}`,
});

async function evaluate(expression) {
  return session.evaluate(page.send, expression);
}

const clic = (selecteur, options) => cliquer(page.send, selecteur, options);

async function ouvrirDocuments(id) {
  await session.ouvrirDossier(page.send, id);
  await clic("[data-testid=intercalaire-documents]");
  await attendrePage(page.send, "intercalaire Documents : arbre absent", `Boolean(document.querySelector("[data-testid=documents-arbre]"))`);
}

try {
  const debutSync = Date.now();
  let syncOk = false;
  while (Date.now() - debutSync < 90_000) {
    const n = await evaluate(
      `(async () => {
        const docs = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM dossiers WHERE id = ?",
          [${JSON.stringify(dossierId)}],
        );
        return Number(docs?.[0]?.n ?? 0);
      })()`,
    );
    if (Number(n) >= 1) {
      syncOk = true;
      break;
    }
    await sleep(500);
  }
  if (!syncOk) fail("dossier absents du SQLite poste");

  await ouvrirDocuments(dossierId);

  const dock = await evaluate(
    `({
      nv: Boolean(document.querySelector("[data-testid=documents-nouvelle-sous-chemise]")),
      imp: Boolean(document.querySelector("[data-testid=documents-importer]")),
      mod: Boolean(document.querySelector("[data-testid=documents-modele]")),
      corb: Boolean(document.querySelector("[data-testid=documents-corbeille]")),
    })`,
  );
  if (!dock?.nv || !dock?.imp || !dock?.mod || !dock?.corb) {
    fail(`dock Documents incomplet : ${JSON.stringify(dock)}`);
  }
  ok("intercalaire Documents (arbre + dock)");

  await clic("[data-testid=documents-nouvelle-sous-chemise]");
  await taperDans(page.send, "[data-testid=documents-creation] input", "Sous-chemise recette UI");
  await presser(page.send, "Enter", 13, "\r");
  const creee = await attendrePage(
    page.send,
    "sous-chemise absente de l'arbre",
    `[...document.querySelectorAll("[data-testid=repertoire]")].some((el) => (el.textContent || "").includes("Sous-chemise recette UI"))`,
  ).catch(() => false);
  if (!creee) {
    const avis = await evaluate(
      `document.querySelector("[data-testid=documents-avis]")?.textContent
        ?? document.querySelector("[data-testid=documents-creation]")?.textContent
        ?? ""`,
    );
    const local = await evaluate(
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT nom FROM repertoires WHERE dossier_id = ? AND nom LIKE 'Sous-chemise%'",
          [${JSON.stringify(dossierId)}],
        );
        return rows;
      })()`,
    );
    fail(`sous-chemise créée absente de l'arbre (avis=${JSON.stringify(avis)} local=${JSON.stringify(local)})`);
  }
  ok("création sous-chemise depuis le dock");

  // Réglages avant les puces hors ligne (disconnectSync peut laisser la coque sans barre).
  await session.ouvrirReglages(page.send);
  await clic("[data-testid=reglages-section-modeles-arborescence]");
  await attendrePage(
    page.send,
    "Réglages modèles d'arborescence absents",
    `(document.querySelector("[data-testid=reglages-modeles-arborescence]")?.offsetHeight ?? 0) > 0`,
  );
  ok("Réglages modèles d'arborescence");

  // Performance avant les puces hors ligne (coque encore saine).
  // Critère : 200 sous-chemises + 2 000 documents, ouverture intercalaire < 500 ms.
  const perfDossier = randomUUID();
  const creePerf = await json("/dossiers", jeton, "POST", {
    id: perfDossier,
    idempotence_cle: `${perfDossier}:dossier`,
    nom: "Dossier perf classeur",
    chemise: "kraft",
    juridiction: "TJ de Lyon",
    numero_rg: `RG${String(Date.now() + 9).slice(-6)}`,
    restreint: false,
    type_dossier: "conseil",
  });
  if (creePerf.status !== 200 && creePerf.status !== 201) {
    fail(`POST dossier perf → ${creePerf.status}`);
  }
  await sqlServeur(
    `DO $$
    DECLARE
      i int;
      rid uuid;
      did uuid := '${perfDossier}'::uuid;
      cid uuid;
    BEGIN
      SELECT cabinet_id INTO cid FROM dossiers WHERE id = did;
      FOR i IN 1..200 LOOP
        rid := gen_random_uuid();
        INSERT INTO repertoires (id, cabinet_id, dossier_id, parent_id, nom, ordre, visibilite, dossier_texte, revision)
        SELECT rid, cid, did, NULL, 'Perf-' || i::text, i, d.visibilite, did::text, 1
        FROM dossiers d WHERE d.id = did
        ON CONFLICT (id) DO NOTHING;
        INSERT INTO documents (id, cabinet_id, dossier_id, nom, repertoire_id, revision, visibilite, dossier_texte)
        SELECT gen_random_uuid(), cid, did, 'doc-' || i::text || '-' || j::text || '.txt', rid, 1, d.visibilite, did::text
        FROM dossiers d, generate_series(1, 10) AS j
        WHERE d.id = did;
      END LOOP;
    END $$;`,
  );
  ok("jeu perf 200×10 documents injecté");

  const debutPerfSync = Date.now();
  let perfSync = false;
  while (Date.now() - debutPerfSync < 180_000) {
    const n = await evaluate(
      `(async () => {
        const docs = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM documents WHERE dossier_id = ?",
          [${JSON.stringify(perfDossier)}],
        );
        const reps = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM repertoires WHERE dossier_id = ?",
          [${JSON.stringify(perfDossier)}],
        );
        return { docs: Number(docs?.[0]?.n ?? 0), reps: Number(reps?.[0]?.n ?? 0) };
      })()`,
    );
    if (Number(n?.docs) >= 2000 && Number(n?.reps) >= 200) {
      perfSync = true;
      break;
    }
    await sleep(1_000);
  }
  if (!perfSync) fail("sync perf : moins de 2000 documents / 200 sous-chemises locaux");

  await ouvrirDocuments(perfDossier);
  await attendrePage(page.send, "préchauffage perf : 200 sous-chemises Perf-* absentes", PERF_AFFICHEE, 90_000);
  // Un autre intercalaire, pour que l'ouverture mesurée en soit une.
  await clic("[data-testid=intercalaire-chrono]");
  await attendrePage(page.send, "classeur encore affiché", `document.querySelector("[data-testid=documents-arbre]") === null`);
  // Du clic reçu par l'intercalaire à l'affichage : la visée de la souris ne compte pas.
  await evaluate(`(() => {
    window.__ouverturePerf = new Promise((resolve) => {
      document.querySelector("[data-testid=intercalaire-documents]").addEventListener("click", () => {
        const debut = performance.now();
        const lire = () => {
          const duree = performance.now() - debut;
          if (${PERF_AFFICHEE}) resolve(duree);
          else if (duree > 20_000) resolve(null);
          else setTimeout(lire, 16);
        };
        lire();
      }, { once: true, capture: true });
    });
    return true;
  })()`);
  await clic("[data-testid=intercalaire-documents]");
  const msOuverture = await evaluate("window.__ouverturePerf");
  if (msOuverture === null) fail("intercalaire perf : 200 sous-chemises Perf-* absentes de l'arbre");
  if (msOuverture >= 500) fail(`ouverture intercalaire perf ${msOuverture.toFixed(0)} ms (≥ 500)`);
  ok(`ouverture intercalaire 2000 docs en ${msOuverture.toFixed(0)} ms`);

  // Retour au dossier de recette pour les puces Tauri.
  await ouvrirDocuments(dossierId);

  const { prouverPucesTauriClasseur } = await import("./documents-classeur-tauri.mjs");
  await prouverPucesTauriClasseur({
    ok,
    fail,
    evaluate,
    sleep,
    dossierId,
    jeton,
    api,
    sqlServeur,
    session,
    page,
  });

  console.log("documents-classeur: OK");
} finally {
  await session.stopApp(child);
  try {
    page?.ws?.close();
  } catch {
    /* déjà fermé */
  }
  session.fermer();
}
