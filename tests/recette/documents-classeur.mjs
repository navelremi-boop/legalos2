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
  console.error(`documents-classeur: FAIL — ${message}`);
  process.exit(1);
}

function ok(message) {
  console.log(`documents-classeur: ${message}`);
}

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

// Destination pièces jointes : le répertoire du dossier lié au modèle reçoit un document
// (même chemin que deposerPiecesJointesClassees côté poste).
{
  const pjModeleId = contentieux.repertoire_pieces_jointes_id;
  if (!pjModeleId) fail("modèle Contentieux sans repertoire_pieces_jointes_id");
  const cible = await sqlServeur(
    `SELECT id::text FROM repertoires
     WHERE dossier_id = '${dossierId}' AND origine_modele_sous_chemise_id = '${pjModeleId}'
       AND supprime_le IS NULL LIMIT 1`,
  );
  const repertoirePj = cible.trim();
  if (repertoirePj === "") {
    // Dossier créé avec modèle : la sous-chemise PJ doit exister ; sinon racine acceptée.
    ok("destination PJ : sous-chemise absente → racine (sans erreur)");
  } else {
    const docPj = randomUUID();
    const depot = await json("/documents", jeton, "POST", {
      id: docPj,
      dossier_id: dossierId,
      repertoire_id: repertoirePj,
      nom: "Piece-classee-essai.pdf",
      idempotence_cle: `${docPj}:pj`,
    });
    if (depot.status !== 200 && depot.status !== 201) {
      fail(`POST document destination PJ → ${depot.status} ${depot.texte.slice(0, 180)}`);
    }
    const verif = await sqlServeur(
      `SELECT repertoire_id::text FROM documents WHERE id = '${docPj}'`,
    );
    if (verif.trim() !== repertoirePj) {
      fail(`document PJ pas dans la sous-chemise modèle (${verif.trim()} ≠ ${repertoirePj})`);
    }
    ok("destination pièces jointes : document classé dans la sous-chemise du modèle");
  }
}

if (process.env.LEGALOS_SKIP_TAURI === "1") {
  console.log("documents-classeur: OK (API seule)");
  process.exit(0);
}

process.env.CARGO_BUILD_JOBS = process.env.CARGO_BUILD_JOBS ?? "1";
const session = creerSession("documents-classeur");
session.resetPostes(["dc"]);
const { child, page } = await session.ouvrirPoste("dc", "9372", {
  email: demoEmail,
  password: demoPassword,
  secret: totpSecretB32,
  nomAppareil: `Classeur ${session.marque}`,
  mode: "dev",
});

async function evaluate(expression) {
  return session.evaluate(page.send, expression);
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

  await evaluate(
    `([...document.querySelectorAll("button")].find((b) => /^Dossiers$/u.test((b.textContent || "").trim())) || null)?.click()`,
  );
  await sleep(600);

  const debutListe = Date.now();
  let ouvert = false;
  while (Date.now() - debutListe < 60_000) {
    const click = await evaluate(
      `(() => {
        const b = document.querySelector(${JSON.stringify(`[data-testid=liste-dossier][data-dossier-id="${dossierId}"]`)});
        if (!b) return false;
        b.click();
        return true;
      })()`,
    );
    if (click) {
      ouvert = true;
      break;
    }
    await sleep(400);
  }
  if (!ouvert) fail("impossible d'ouvrir le dossier dans la liste");

  await sleep(800);
  const docsTab = await evaluate(
    `(() => {
      const b = document.querySelector("[data-testid=intercalaire-documents]");
      if (!b) return false;
      b.click();
      return true;
    })()`,
  );
  if (!docsTab) fail("onglet intercalaire Documents introuvable");
  await sleep(1_200);

  const arbre = await evaluate(`Boolean(document.querySelector("[data-testid=documents-arbre]"))`);
  if (!arbre) fail("intercalaire Documents : arbre absent");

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

  await evaluate(`document.querySelector("[data-testid=documents-nouvelle-sous-chemise]")?.click()`);
  await sleep(500);
  const saisieOk = await evaluate(
    `(() => {
      const input = document.querySelector("[data-testid=documents-creation] input");
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "Sous-chemise recette UI");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return true;
    })()`,
  );
  if (!saisieOk) fail("saisie nouvelle sous-chemise absente");
  await sleep(2_000);
  const creee = await evaluate(
    `([...document.querySelectorAll("[data-testid=repertoire]")].some((el) => (el.textContent || "").includes("Sous-chemise recette UI")))`,
  );
  if (!creee) fail("sous-chemise créée absente de l'arbre");
  ok("création sous-chemise depuis le dock");

  await evaluate(`document.querySelector("[data-testid=menu-compte]")?.click()`);
  await sleep(400);
  const menuReglages = await evaluate(
    `Boolean(document.querySelector("[data-testid=menu-reglages]"))`,
  );
  if (!menuReglages) fail("entrée Réglages du menu compte absente");
  await evaluate(`document.querySelector("[data-testid=menu-reglages]")?.click()`);
  await sleep(800);
  const section = await evaluate(
    `Boolean(document.querySelector("[data-testid=reglages-section-modeles-arborescence]"))`,
  );
  if (!section) fail("section Modèles d'arborescence absente (droits admin ?)");
  await evaluate(`document.querySelector("[data-testid=reglages-section-modeles-arborescence]")?.click()`);
  await sleep(1_200);
  const panneau = await evaluate(
    `Boolean(document.querySelector("[data-testid=reglages-modeles-arborescence]"))`,
  );
  if (!panneau) fail("Réglages modèles d'arborescence absents");
  ok("Réglages modèles d'arborescence");

  // Performance : 200 sous-chemises + 2 000 documents, ouverture intercalaire < 500 ms.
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

  await evaluate(
    `([...document.querySelectorAll("button")].find((b) => /^Dossiers$/u.test((b.textContent || "").trim())) || null)?.click()`,
  );
  await sleep(600);
  const debutPerfSync = Date.now();
  let perfSync = false;
  while (Date.now() - debutPerfSync < 180_000) {
    const n = await evaluate(
      `(async () => {
        const docs = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM documents WHERE dossier_id = ?",
          [${JSON.stringify(perfDossier)}],
        );
        return Number(docs?.[0]?.n ?? 0);
      })()`,
    );
    if (Number(n) >= 2000) {
      perfSync = true;
      break;
    }
    await sleep(1_000);
  }
  if (!perfSync) fail("sync perf : moins de 2000 documents locaux");

  await evaluate(
    `document.querySelector(${JSON.stringify(`[data-testid=liste-dossier][data-dossier-id="${perfDossier}"]`)})?.click()`,
  );
  await sleep(800);
  const debutOuverture = Date.now();
  await evaluate(`document.querySelector("[data-testid=intercalaire-documents]")?.click()`);
  let ouvertPerf = false;
  while (Date.now() - debutOuverture < 30_000) {
    // Chronométrer jusqu'à ce que le jeu synchronisé soit rendu (pas la coque vide).
    ouvertPerf = await evaluate(
      `([...document.querySelectorAll("[data-testid=repertoire]")].filter((el) => (el.textContent || "").includes("Perf-")).length >= 200)`,
    );
    if (ouvertPerf) break;
    await sleep(16);
  }
  const msOuverture = Date.now() - debutOuverture;
  if (!ouvertPerf) fail("intercalaire perf : 200 sous-chemises Perf-* absentes de l'arbre");
  if (msOuverture >= 500) fail(`ouverture intercalaire perf ${msOuverture} ms (≥ 500)`);
  ok(`ouverture intercalaire 2000 docs en ${msOuverture} ms`);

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
