#!/usr/bin/env node
/**
 * J5 — S3 (dossier + palette) et S5 (dossier restreint + enfants absents du SQLite du collaborateur).
 * Preuve SQLite poste B : dossiers, parties, documents, document_versions, temps_saisis, brouillons_facture.
 * Ne journalise aucun secret.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { lieuxPoste } from "./lib/effacer-poste.mjs";
import { creerSession, racineInstance, sleep, sqlServeur } from "./lib/poste-session.mjs";

const session = creerSession("j5-poste");
const { fail, stopApp, waitCdp, connectCdp, evaluate, setField, instanceUrl, api } = session;
const marque = String(Date.now()).slice(-6);
/** Année-numéro historique, ou modèle du cabinet (ex. RN/26/20260983), comme `reference-dossier-ecran.mjs`. */
const REFERENCE = String.raw`(?:\d{4}-\d{3,}|[^/\s'"]+\/\d{2}\/\d+)`;
const EST_REFERENCE = new RegExp(`^${REFERENCE}$`, "u");
const CONTIENT_REFERENCE = new RegExp(REFERENCE, "u");
const rgPublic = `RG${marque}A`;
const rgRestreint = `RG${marque}R`;
const collabEmail = "collab-j5@cabinet-fictif.example";
const collabPassword = "MotDePasseCollab123!";
const collabTotp = "NB2W45DFOJXXE4ZAMFXGI2LTORUGS4ZA";

const lancerPoste = (id) => session.startApp(id, id === "a" ? "9222" : "9232", "dev");

async function login(send, email, password, secret, nomAppareil) {
  await session.login(send, email, password, secret, nomAppareil);
  await ouvrirFormulaireDossier(send);
}

/** Coque : le formulaire n'est plus sur La journée — Dossiers ou panneau « Nouveau dossier ». */
async function ouvrirFormulaireDossier(send) {
  if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
  await evaluate(
    send,
    `([...document.querySelectorAll("button")].find((b) => /dossiers/i.test(b.textContent || "")) || null)?.click()`,
  );
  await sleep(400);
  if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
  await evaluate(
    send,
    `([...document.querySelectorAll("button")].find((b) => /nouveau dossier/i.test(b.textContent || "")) || null)?.click()`,
  );
  const debut = Date.now();
  while (Date.now() - debut < 15_000) {
    if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
    await sleep(200);
  }
  throw new Error("formulaire dossier absent (coque)");
}

/** Coupure réelle : `pause` gèle api + powersync (clé JWT éphémère conservée, contrairement à `stop`). */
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

/** Référence affichée par la palette pour un dossier. La palette se rouvre à chaque lecture : sa recherche est neuve. */
async function referencePalette(send, rg, dossierId) {
  await session.ouvrirPalette(send);
  await setField(send, "palette-recherche", rg);
  const debut = Date.now();
  let vue = "";
  while (vue === "" && Date.now() - debut < 5_000) {
    vue = String(
      await evaluate(
        send,
        `document.querySelector('[data-testid=palette-resultat][data-dossier-id="${dossierId}"]')?.getAttribute("data-reference") ?? ""`,
      ),
    );
    if (vue === "") await sleep(200);
  }
  await session.fermerPanneau(send);
  return vue;
}

function sqliteLocal(id, requete) {
  const fichier = lieuxPoste(id).base;
  return new Promise((resolve, reject) => {
    const child = spawn(
      "python",
      [
        "-c",
        "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute(sys.argv[2]).fetchall())",
        fichier,
        requete,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.on("exit", (code) => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.slice(-200) || `sqlite ${code}`));
    });
  });
}

function empreinte(octets) {
  return createHash("sha256").update(octets).digest("hex");
}

async function apiJson(chemin, jeton, methode, corps) {
  const reponse = await fetch(`${api}${chemin}`, {
    method: methode,
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  });
  const texte = await reponse.text();
  if (!reponse.ok) {
    throw new Error(`${methode} ${chemin} → ${reponse.status} ${texte.slice(0, 180)}`);
  }
  return texte ? JSON.parse(texte) : {};
}

async function deposerGarage(url, octets, entetes) {
  const headers = {};
  if (entetes && typeof entetes === "object") {
    for (const [nom, valeur] of Object.entries(entetes)) {
      if (typeof valeur === "string") headers[nom] = valeur;
    }
  }
  const reponse = await fetch(url, { method: "PUT", body: octets, headers });
  if (!reponse.ok) {
    const texte = await reponse.text();
    throw new Error(`dépôt S3 → ${reponse.status} ${texte.slice(0, 120)}`);
  }
}

/** Pièce + temps + brouillon sur le dossier restreint — sans eux les SELECT S5 seraient vacueux. */
async function peuplerDossierRestreint(jeton, dossierId) {
  const documentId = randomUUID();
  const contenu = Buffer.from(`piece-restreinte-j5-${marque}`);
  const depot = await apiJson("/documents", jeton, "POST", {
    id: documentId,
    dossier_id: dossierId,
    nom: `note-restreinte-${marque}.txt`,
    idempotence_cle: `${documentId}:creer`,
  });
  if (depot.numero !== 1 || !depot.url) {
    throw new Error("dépôt initial pièce restreinte inattendu");
  }
  await deposerGarage(depot.url, contenu, depot.entetes);
  await apiJson(`/documents/${documentId}/versions/1/sceller`, jeton, "POST", {
    empreinte: empreinte(contenu),
    idempotence_cle: `${documentId}:v1`,
  });

  const tempsId = randomUUID();
  await apiJson("/temps", jeton, "POST", {
    id: tempsId,
    dossier_id: dossierId,
    minutes: 45,
    libelle: `Temps restreint J5 ${marque}`,
    taux_centimes_heure: 12_000,
    idempotence_cle: `${tempsId}:temps`,
  });
  const brouillonId = randomUUID();
  await apiJson("/brouillons-facture", jeton, "POST", {
    id: brouillonId,
    dossier_id: dossierId,
    temps_id: tempsId,
    libelle: `Brouillon restreint J5 ${marque}`,
    ht_centimes: 9_000,
    taux_centimes_heure: 12_000,
    idempotence_cle: `${brouillonId}:brouillon`,
  });

  return { documentId, tempsId, brouillonId };
}

async function creerDossier(send, { nom, rg, restreint, precedent = "" }) {
  await ouvrirFormulaireDossier(send);
  await setField(send, "dossier-nom", nom);
  await setField(send, "dossier-juridiction", "TJ de Lyon");
  await setField(send, "dossier-rg", rg);
  await setField(send, "dossier-partie", `Partie ${rg}`);
  if (restreint) {
    await evaluate(send, `document.getElementById("dossier-restreint")?.click()`);
  }
  await evaluate(
    send,
    `(() => { const n = document.querySelector("[data-testid=dossier-cree]"); if (n) n.textContent = ""; })()`,
  );
  await evaluate(send, `document.getElementById("dossier-nom")?.closest("form")?.requestSubmit()`);
  const debut = Date.now();
  while (Date.now() - debut < 45_000) {
    const cree = await evaluate(send, `document.querySelector("[data-testid=dossier-cree]")?.textContent ?? ""`);
    const texte = String(cree).trim();
    if (/[0-9a-f-]{36}/i.test(texte) && texte !== precedent) return texte;
    const ouvert = String(
      await evaluate(
        send,
        `document.querySelector("[data-testid=ecran-dossier]")?.getAttribute("data-dossier-id") ?? ""`,
      ) ?? "",
    ).trim();
    if (/^[0-9a-f-]{36}$/i.test(ouvert) && ouvert !== precedent) return ouvert;
    await sleep(200);
  }
  const texte = await evaluate(
    send,
    `document.querySelector("[data-testid=dossier-cree]")?.textContent ?? ""`,
  );
  throw new Error(`dossier ${rg} non créé (${String(texte).slice(0, 180)})`);
}

const sante = await fetch(`${instanceUrl}/health`).catch(() => null);
if (!sante?.ok) fail("instance injoignable");

const jeton = await demoAccessToken(`${instanceUrl}/api`, "j5-creation-collab");
const creation = await fetch(`${instanceUrl}/api/collaborateurs`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${jeton}` },
  body: JSON.stringify({
    email: collabEmail,
    password: collabPassword,
    totp_secret_base32: collabTotp,
  }),
});
if (!creation.ok) fail(`collaborateur ${creation.status}`);
console.log("j5-poste: collaborateur fictif prêt");

session.resetPostes(["a", "b"]);
const posteA = lancerPoste("a");
try {
  await waitCdp(posteA);
  const { send, ws } = await connectCdp(posteA.port);
  await login(send, demoEmail, demoPassword, totpSecretB32, "Poste A J5");
  const idPublic = await creerDossier(send, {
    nom: `Dossier public ${marque}`,
    rg: rgPublic,
    restreint: false,
  });
  await session.ouvrirPalette(send);
  await setField(send, "palette-recherche", rgPublic);
  const debutPalette = Date.now();
  let trouve = false;
  while (Date.now() - debutPalette < 15_000) {
    const n = await evaluate(
      send,
      `document.querySelectorAll("[data-testid=palette-resultat]").length`,
    );
    if (Number(n) >= 1) {
      trouve = true;
      break;
    }
    await sleep(200);
  }
  if (!trouve) fail("palette muette");
  const paletteIds = await evaluate(
    send,
    `JSON.stringify([...document.querySelectorAll("[data-testid=palette-resultat]")].map((n) => n.getAttribute("data-dossier-id")))`,
  );
  if (!String(paletteIds).includes(idPublic)) {
    fail(`palette sans id public (${paletteIds})`);
  }
  const paletteRefs = await evaluate(
    send,
    `JSON.stringify([...document.querySelectorAll("[data-testid=palette-resultat]")].map((n) => n.getAttribute("data-reference")))`,
  );
  if (!String(paletteRefs).includes("en attente") && !CONTIENT_REFERENCE.test(String(paletteRefs))) {
    fail(`palette sans référence (« en attente » ou YYYY-…) (${paletteRefs})`);
  }
  await session.fermerPanneau(send);
  console.log("j5-poste: OK — dossier retrouvé par la palette");

  // § 3.4 — avant attribution : référence locale NULL → UI « en attente »
  const refLocaleDebut = await sqliteLocal(
    "a",
    `SELECT reference FROM dossiers WHERE id = '${idPublic}'`,
  ).catch((err) => {
    fail(`SQLite local sans colonne reference (${err instanceof Error ? err.message : err})`);
  });
  const refLocaleVide =
    /None/i.test(refLocaleDebut) ||
    /\[\('',\)\]/.test(refLocaleDebut) ||
    /\[\("",\)\]/.test(refLocaleDebut) ||
    refLocaleDebut === "[]";
  if (refLocaleVide) {
    console.log("j5-poste: OK — référence locale NULL avant attribution (« en attente »)");
  } else if (CONTIENT_REFERENCE.test(refLocaleDebut)) {
    console.log(`j5-poste: référence déjà présente en local (${refLocaleDebut})`);
  } else {
    fail(`référence locale initiale inattendue (${refLocaleDebut})`);
  }

  const colRefServeur = await sqlServeur(
    `SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'dossiers' AND column_name = 'reference'`,
  ).catch(() => "0");
  if (colRefServeur !== "1") {
    fail(`colonne dossiers.reference absente côté serveur (migration 016) (${colRefServeur})`);
  }
  {
    const debutRef = Date.now();
    let refLocale = "";
    let refServeur = "";
    while (Date.now() - debutRef < 90_000) {
      refServeur = await sqlServeur(
        `SELECT COALESCE(reference, '') FROM dossiers WHERE id = '${idPublic}'`,
      );
      refLocale = await sqliteLocal(
        "a",
        `SELECT reference FROM dossiers WHERE id = '${idPublic}'`,
      ).catch(() => "");
      if (EST_REFERENCE.test(refServeur) && refLocale.includes(refServeur)) {
        break;
      }
      await sleep(500);
    }
    if (!EST_REFERENCE.test(refServeur)) {
      fail(`référence serveur absente après sync (${refServeur || "vide"})`);
    }
    if (!refLocale.includes(refServeur)) {
      fail(`référence locale absente après sync (serveur=${refServeur}, local=${refLocale})`);
    }
    console.log(`j5-poste: OK — référence serveur ${refServeur} présente en SQLite après sync`);
  }

  // § 3.4 — dossier créé hors ligne : « Référence en attente » jusqu’à la synchronisation,
  // puis référence serveur (SQLite + palette). Coupure réelle : api + powersync gelés.
  const rgHorsLigne = `RG${marque}H`;
  let idHorsLigne = "";
  await compose(["pause", "api", "powersync"]);
  try {
    idHorsLigne = await creerDossier(send, {
      nom: `Dossier hors ligne ${marque}`,
      rg: rgHorsLigne,
      restreint: false,
      precedent: idPublic,
    });
    const refHorsLigne = await sqliteLocal(
      "a",
      `SELECT reference FROM dossiers WHERE id = '${idHorsLigne}'`,
    );
    if (refHorsLigne !== "[(None,)]") {
      fail(`référence locale d’un dossier créé hors ligne (${refHorsLigne})`);
    }
    const libelleHorsLigne = await referencePalette(send, rgHorsLigne, idHorsLigne);
    if (libelleHorsLigne !== "Référence en attente") {
      fail(`palette hors ligne : « Référence en attente » attendu (${libelleHorsLigne || "vide"})`);
    }
    await sleep(3_000);
    const toujoursNull = await sqliteLocal(
      "a",
      `SELECT reference FROM dossiers WHERE id = '${idHorsLigne}'`,
    );
    if (toujoursNull !== "[(None,)]") {
      fail(`référence apparue sans serveur (${toujoursNull})`);
    }
    console.log("j5-poste: OK — dossier créé hors ligne : « Référence en attente » (SQLite NULL)");
  } finally {
    await compose(["unpause", "api", "powersync"]).catch(() => undefined);
  }
  {
    const debutRetour = Date.now();
    let refServeur = "";
    let refLocale = "";
    let libellePalette = "";
    while (Date.now() - debutRetour < 120_000) {
      refServeur = await sqlServeur(
        `SELECT COALESCE(reference, '') FROM dossiers WHERE id = '${idHorsLigne}'`,
      ).catch(() => "");
      refLocale = await sqliteLocal(
        "a",
        `SELECT reference FROM dossiers WHERE id = '${idHorsLigne}'`,
      ).catch(() => "");
      if (EST_REFERENCE.test(refServeur) && refLocale.includes(refServeur)) {
        libellePalette = await referencePalette(send, rgHorsLigne, idHorsLigne);
        if (libellePalette === refServeur) break;
      }
      await sleep(1_000);
    }
    if (!EST_REFERENCE.test(refServeur)) {
      fail(`référence serveur absente après retour du réseau (${refServeur || "vide"})`);
    }
    if (!refLocale.includes(refServeur)) {
      fail(`référence locale absente après retour du réseau (serveur=${refServeur}, local=${refLocale})`);
    }
    if (libellePalette !== refServeur) {
      fail(`palette sans la référence serveur (${libellePalette || "vide"}, attendu ${refServeur})`);
    }
    console.log(
      `j5-poste: OK — référence ${refServeur} attribuée au retour du réseau (SQLite + palette)`,
    );
  }

  const idRestreint = await creerDossier(send, {
    nom: `Dossier restreint ${marque}`,
    rg: rgRestreint,
    restreint: true,
    precedent: idHorsLigne,
  });
  const debutSql = Date.now();
  let serveur = "";
  while (Date.now() - debutSql < 60_000) {
    serveur = await sqlServeur(
      `SELECT COUNT(*) FROM dossiers WHERE numero_rg IN ('${rgPublic}', '${rgRestreint}')`,
    );
    if (serveur === "2") break;
    await sleep(500);
  }
  if (serveur !== "2") fail(`serveur ${serveur || "vide"}`);
  const metaPublic = await sqlServeur(
    `SELECT chemise || '|' || juridiction || '|' || restreint::text || '|' || visibilite FROM dossiers WHERE id = '${idPublic}'`,
  );
  if (!/^bleu-classeur\|TJ de Lyon\|(f|false)\|public$/i.test(metaPublic)) {
    fail(`métadonnées public (${metaPublic})`);
  }
  const metaRestreint = await sqlServeur(
    `SELECT chemise || '|' || juridiction || '|' || restreint::text || '|' || visibilite FROM dossiers WHERE id = '${idRestreint}'`,
  );
  if (!/^bleu-classeur\|TJ de Lyon\|(t|true)\|restreint$/i.test(metaRestreint)) {
    fail(`métadonnées restreint (${metaRestreint})`);
  }
  const partiesRestreintes = await sqlServeur(
    `SELECT COUNT(*) FROM parties WHERE dossier_id = '${idRestreint}' AND visibilite = 'restreint'`,
  );
  if (partiesRestreintes !== "1") fail(`parties restreintes serveur (${partiesRestreintes})`);
  const accesEtranger = await sqlServeur(
    `SELECT COUNT(*) FROM dossier_acces a JOIN utilisateurs u ON u.id = a.utilisateur_id WHERE a.dossier_id = '${idRestreint}' AND u.email = '${collabEmail}'`,
  );
  if (accesEtranger !== "0") fail(`accès collab sur restreint (${accesEtranger})`);
  console.log("j5-poste: deux dossiers sur le serveur (chemise + cloisonnement)");

  const { documentId, tempsId, brouillonId } = await peuplerDossierRestreint(jeton, idRestreint);
  const docsServeur = await sqlServeur(
    `SELECT COUNT(*) FROM documents WHERE id = '${documentId}' AND dossier_id = '${idRestreint}'`,
  );
  if (docsServeur !== "1") fail(`document restreint absent serveur (${docsServeur})`);
  const versionsServeur = await sqlServeur(
    `SELECT COUNT(*) FROM document_versions WHERE document_id = '${documentId}' AND dossier_id = '${idRestreint}' AND numero = 1`,
  );
  if (versionsServeur !== "1") fail(`version restreinte absente serveur (${versionsServeur})`);
  const tempsServeur = await sqlServeur(
    `SELECT COUNT(*) FROM temps_saisis WHERE id = '${tempsId}' AND dossier_id = '${idRestreint}'`,
  );
  if (tempsServeur !== "1") fail(`temps restreint absent serveur (${tempsServeur})`);
  const brouillonsServeur = await sqlServeur(
    `SELECT COUNT(*) FROM brouillons_facture WHERE id = '${brouillonId}' AND dossier_id = '${idRestreint}'`,
  );
  if (brouillonsServeur !== "1") fail(`brouillon restreint absent serveur (${brouillonsServeur})`);
  console.log("j5-poste: pièce + temps + brouillon déposés sur le dossier restreint (API)");

  ws.close();
  await stopApp(posteA);

  const posteB = lancerPoste("b");
  try {
    await waitCdp(posteB);
    const sessionB = await connectCdp(posteB.port);
    await login(sessionB.send, collabEmail, collabPassword, collabTotp, "Poste B J5");
    const debutB = Date.now();
    let local = "";
    while (Date.now() - debutB < 90_000) {
      local = await sqliteLocal(
        "b",
        `SELECT id FROM dossiers WHERE numero_rg = '${rgPublic}'`,
      ).catch(() => "");
      if (local.includes(idPublic)) break;
      await sleep(1000);
    }
    if (!local.includes(idPublic)) fail(`dossier public absent de B (${local || "vide"})`);
    // Attente supplémentaire : laisser une fenêtre de sync pour un éventuel seau global erroné.
    await sleep(5_000);
    const interdit = await sqliteLocal(
      "b",
      `SELECT id FROM dossiers WHERE id = '${idRestreint}' OR numero_rg = '${rgRestreint}'`,
    );
    if (interdit !== "[]") fail(`dossier restreint présent chez B (${interdit})`);
    const partiesLocales = await sqliteLocal(
      "b",
      `SELECT id FROM parties WHERE dossier_id = '${idRestreint}'`,
    );
    if (partiesLocales !== "[]") {
      fail(`parties du dossier restreint présentes chez B (${partiesLocales})`);
    }
    const documentsLocaux = await sqliteLocal(
      "b",
      `SELECT id FROM documents WHERE dossier_id = '${idRestreint}'`,
    );
    if (documentsLocaux !== "[]") {
      fail(`documents du dossier restreint présents chez B (${documentsLocaux})`);
    }
    const versionsLocales = await sqliteLocal(
      "b",
      `SELECT id FROM document_versions WHERE dossier_id = '${idRestreint}'`,
    );
    if (versionsLocales !== "[]") {
      fail(`document_versions du dossier restreint présents chez B (${versionsLocales})`);
    }
    const tempsLocaux = await sqliteLocal(
      "b",
      `SELECT id FROM temps_saisis WHERE dossier_id = '${idRestreint}' OR id = '${tempsId}'`,
    );
    if (tempsLocaux !== "[]") {
      fail(`temps_saisis du dossier restreint présents chez B (${tempsLocaux})`);
    }
    const brouillonsLocaux = await sqliteLocal(
      "b",
      `SELECT id FROM brouillons_facture WHERE dossier_id = '${idRestreint}' OR id = '${brouillonId}'`,
    );
    if (brouillonsLocaux !== "[]") {
      fail(`brouillons_facture du dossier restreint présents chez B (${brouillonsLocaux})`);
    }
    const tousLesRg = await sqliteLocal("b", `SELECT numero_rg FROM dossiers`);
    if (String(tousLesRg).includes(rgRestreint)) {
      fail(`RG restreint visible en scan complet chez B (${tousLesRg})`);
    }
    console.log(
      "j5-poste: OK — dossier restreint et enfants (docs, versions, temps, brouillons) absents du SQLite de B",
    );
    sessionB.ws.close();
  } finally {
    await stopApp(posteB);
  }
} catch (error) {
  console.error(posteA.logTail());
  fail(error instanceof Error ? error.message : String(error));
} finally {
  await stopApp(posteA);
}
session.resetPostes(["a", "b"]);
session.fermer();
