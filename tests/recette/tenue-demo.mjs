#!/usr/bin/env node
/**
 * Jeu Tenue visuelle sur l'instance de démonstration (port 8188), jamais sur celle des recettes (8088).
 * Usage : node tests/recette/tenue-demo.mjs
 * Prérequis : docker compose -p legalos-demo --env-file .env.demo up -d, puis cargo xtask demo sur cette base.
 * Charge aussi un annuaire fictif (contacts, coordonnées, liens, notes, dossier de démonstration « Annuaire — … »)
 * pour les captures de l'écran Contacts. Rejouable sans doublon : identifiants déterminés, rien n'est recréé s'il existe.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { demoAccessToken, demoEmail } from "./lib/demo-auth.mjs";
import { ibanFr, sirenDepuis, tvaFr } from "./lib/essais-facturation.mjs";

const demoApi = process.env.LEGALOS_DEMO_API ?? "http://127.0.0.1:8188/api";
const recetteApi = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8088";

function fail(message) {
  console.error(`tenue-demo: FAIL — ${message}`);
  process.exit(1);
}

function ok(message) {
  console.log(`tenue-demo: ${message}`);
}

function sql(requete) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      ["exec", "-i", "legalos-demo-postgres-1", "psql", "-U", "legalos", "-d", "legalos", "-tAc", requete],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let sortie = "";
    let erreur = "";
    child.stdout.on("data", (morceau) => {
      sortie += morceau.toString();
    });
    child.stderr.on("data", (morceau) => {
      erreur += morceau.toString();
    });
    child.on("exit", (code) => {
      if (code === 0) resolve(sortie.trim());
      else reject(new Error(erreur.slice(0, 200) || `psql ${code}`));
    });
  });
}

/**
 * Identité du cabinet de démonstration (Réglages, section « Identité du cabinet ») : valeurs d'essai dont les clés de
 * contrôle sont calculées. Rien n'est écrit si l'identité est déjà complète.
 */
async function assurerIdentite() {
  const entetes = { authorization: `Bearer ${jeton}`, "content-type": "application/json" };
  const lecture = await fetch(`${demoApi}/cabinet/identite`, { headers: entetes });
  if (!lecture.ok) fail(`/cabinet/identite → ${lecture.status}`);
  const actuelle = await lecture.json();
  if (actuelle.complete === true) {
    ok("identité du cabinet déjà complète");
    return;
  }
  const siren = sirenDepuis(90_000_021);
  const ecriture = await fetch(`${demoApi}/cabinet/identite`, {
    method: "PATCH",
    headers: entetes,
    body: JSON.stringify({
      base_revision: actuelle.revision,
      idempotence_cle: "tenue-demo-identite",
      denomination: "Cabinet Vasseur et associés",
      forme_juridique: "SELARL",
      siren,
      numero_tva: tvaFr(siren),
      adresse_ligne: "14 quai de la Pêcherie",
      code_postal: "69001",
      ville: "Lyon",
      pays: "FR",
      iban: ibanFr("12345678901234567890123"),
      bic: "DEMOFRPP",
      delai_paiement_jours: 30,
      mentions_paiement: "Pénalités de retard : trois fois le taux d'intérêt légal.",
    }),
  });
  if (!ecriture.ok) fail(`identité du cabinet → ${ecriture.status} ${(await ecriture.text()).slice(0, 180)}`);
  ok("identité du cabinet de démonstration renseignée");
}

const NOMS = [
  ["Martin", "Durand"],
  ["Bernard", "Petit"],
  ["Dubois", "Laurent"],
  ["Thomas", "Simon"],
  ["Robert", "Michel"],
  ["Richard", "Leroy"],
  ["Moreau", "Roux"],
  ["Fournier", "Girard"],
  ["Mercier", "Blanc"],
  ["Faure", "Guerin"],
  ["Garnier", "Chevalier"],
  ["Boyer", "Colin"],
  ["Gauthier", "Perrin"],
  ["Robin", "Morin"],
  ["Nicolas", "Clement"],
  ["Henry", "Gautier"],
  ["Roussel", "Mathieu"],
  ["David", "Masson"],
  ["Bertrand", "Denis"],
  ["Lambert", "Morel"],
  ["Bonnet", "Girard"],
  ["Francois", "Lefebvre"],
  ["Legrand", "Garcia"],
  ["Rousseau", "Fontaine"],
  ["Vincent", "Chevallier"],
  ["Muller", "Roy"],
  ["Lefevre", "Andre"],
  ["Picard", "Meyer"],
  ["Gaillard", "Barbier"],
  ["Caron", "Roux"],
];
const CHEMISES = ["kraft", "bleu-classeur", "vert-amande", "jaune-paille", "rose-buvard", "lilas", "vert-eau", "gris-perle"];

if (new URL(demoApi).port === new URL(recetteApi).port) fail("l'instance de démonstration n'est pas distincte");
const santeDemo = await fetch(`${demoApi.replace(/\/api$/, "")}/health`).catch(() => null);
if (!santeDemo?.ok) fail("instance de démonstration absente (port 8188)");
const santeRecette = await fetch(`${recetteApi}/health`).catch(() => null);
if (!santeRecette?.ok) fail("l'instance des recettes ne répond plus");
ok("les deux instances répondent, sur des ports différents");

const deja = Number(await sql(`SELECT COUNT(*) FROM dossiers WHERE nom LIKE 'Tenue — %'`));
if (deja > 0 && deja < NOMS.length) {
  await sql(`DELETE FROM brouillons_facture WHERE dossier_id IN (SELECT id FROM dossiers WHERE nom LIKE 'Tenue — %')`);
  await sql(`DELETE FROM temps_saisis WHERE dossier_id IN (SELECT id FROM dossiers WHERE nom LIKE 'Tenue — %')`);
  await sql(`DELETE FROM agenda_elements WHERE dossier_id IN (SELECT id FROM dossiers WHERE nom LIKE 'Tenue — %')`);
  await sql(`DELETE FROM parties WHERE dossier_id IN (SELECT id FROM dossiers WHERE nom LIKE 'Tenue — %')`);
  await sql(`DELETE FROM dossiers WHERE nom LIKE 'Tenue — %'`);
  await sql(`DELETE FROM upload_idempotence WHERE cle LIKE '%tenue-demo%'`);
  ok("jeu incomplet retiré");
}
const presents = Number(await sql(`SELECT COUNT(*) FROM dossiers WHERE nom LIKE 'Tenue — %'`));
if (presents >= NOMS.length) {
  const parties = Number(await sql(`SELECT COUNT(*) FROM parties p JOIN dossiers d ON d.id = p.dossier_id WHERE d.nom LIKE 'Tenue — %'`));
  const agenda = Number(await sql(`SELECT COUNT(*) FROM agenda_elements a JOIN dossiers d ON d.id = a.dossier_id WHERE d.nom LIKE 'Tenue — %'`));
  const temps = Number(await sql(`SELECT COUNT(*) FROM temps_saisis t JOIN dossiers d ON d.id = t.dossier_id WHERE d.nom LIKE 'Tenue — %'`));
  if (parties < NOMS.length || agenda < NOMS.length || temps < NOMS.length) {
    fail(`jeu incomplet (parties ${parties}, agenda ${agenda}, temps ${temps})`);
  }
  ok(`jeu déjà chargé (${presents} dossiers)`);
}
const jeton = await demoAccessToken(demoApi, "tenue-demo");
await assurerIdentite();
await assurerMails();
await assurerContacts();
if (presents >= NOMS.length) {
  await assurerDiligencesFacturees();
  await assurerDocumentsClasseur();
  process.exit(0);
}

async function creer(chemin, corps) {
  const reponse = await fetch(`${demoApi}${chemin}`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify(corps),
  });
  const texte = await reponse.text();
  if (!reponse.ok) fail(`${chemin} → ${reponse.status} ${texte.slice(0, 180)}`);
  return texte ? JSON.parse(texte) : null;
}

for (let index = 0; index < NOMS.length; index += 1) {
  const [demandeur, adversaire] = NOMS[index];
  const nom = `Tenue — ${demandeur} c/ ${adversaire}`;
  const dossierId = randomUUID();
  await creer("/dossiers", {
    id: dossierId,
    idempotence_cle: `tenue-demo-${nom}`,
    nom,
    chemise: CHEMISES[index % CHEMISES.length],
    juridiction: "TJ Paris",
    numero_rg: `TD${String(index + 1).padStart(2, "0")}`,
    restreint: false,
    type_dossier: index % 2 === 0 ? "contentieux" : "conseil",
    etape: "instruction",
  });
  await creer(`/dossiers/${dossierId}/parties`, {
    id: randomUUID(),
    idempotence_cle: `tenue-demo-client-${index}`,
    role: "client",
    nom: `Sas ${demandeur}`,
  });
  await creer(`/dossiers/${dossierId}/parties`, {
    id: randomUUID(),
    idempotence_cle: `tenue-demo-adv-${index}`,
    role: "adversaire",
    nom: adversaire,
  });
  const jour = String((index % 21) + 1).padStart(2, "0");
  await creer(`/dossiers/${dossierId}/agenda`, {
    id: randomUUID(),
    idempotence_cle: `tenue-demo-ag-${index}`,
    type_element: index % 3 === 0 ? "audience" : "rendez_vous",
    titre: index % 3 === 0 ? `Audience ${demandeur}` : `Rendez-vous ${demandeur}`,
    debut: `2026-10-${jour}T09:30:00.000Z`,
  });
  const tempsId = randomUUID();
  await creer("/temps", {
    id: tempsId,
    dossier_id: dossierId,
    minutes: 30 + index,
    libelle: `Lecture ${demandeur}`,
    taux_centimes_heure: 25_000,
    idempotence_cle: `tenue-demo-temps-${index}`,
  });
  await creer("/brouillons-facture", {
    id: randomUUID(),
    dossier_id: dossierId,
    temps_id: tempsId,
    libelle: `Lecture ${demandeur}`,
    ht_centimes: Math.round(((30 + index) * 25_000) / 60),
    taux_centimes_heure: 25_000,
    idempotence_cle: `tenue-demo-br-${index}`,
  });
}

const comptes = await sql(
  `SELECT (SELECT COUNT(*) FROM dossiers WHERE nom LIKE 'Tenue — %') || ',' ||
          (SELECT COUNT(*) FROM parties p JOIN dossiers d ON d.id = p.dossier_id WHERE d.nom LIKE 'Tenue — %') || ',' ||
          (SELECT COUNT(*) FROM agenda_elements a JOIN dossiers d ON d.id = a.dossier_id WHERE d.nom LIKE 'Tenue — %') || ',' ||
          (SELECT COUNT(*) FROM temps_saisis t JOIN dossiers d ON d.id = t.dossier_id WHERE d.nom LIKE 'Tenue — %')`,
);
ok(`jeu chargé sur l'instance de démonstration (${comptes})`);
await assurerMails();
await assurerDiligencesFacturees();
await assurerDocumentsClasseur();

/**
 * Classeur Documents pour les captures Tenue : modèles appliqués aux dossiers vides,
 * quelques documents fictifs et une entrée en corbeille sur le premier dossier.
 */
async function assurerDocumentsClasseur() {
  const idDe = (nom) => {
    const h = createHash("sha1").update(`legalos-demo-classeur:${nom}`).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };
  const lignes = await sql(
    `SELECT id || '|' || COALESCE(type_dossier, '') FROM dossiers WHERE nom LIKE 'Tenue — %' ORDER BY nom`,
  );
  const dossiers = lignes
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [id, type] = l.split("|");
      return { id, type };
    });
  let modeles = 0;
  for (const d of dossiers) {
    const reps = Number(
      await sql(
        `SELECT COUNT(*) FROM repertoires WHERE dossier_id = '${d.id}' AND supprime_le IS NULL`,
      ),
    );
    if (reps > 0) continue;
    const reponse = await fetch(`${demoApi}/dossiers/${d.id}/appliquer-modele-arborescence`, {
      method: "POST",
      headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
      body: JSON.stringify({ idempotence_cle: `tenue-demo-modele-${d.id}` }),
    });
    if (!reponse.ok) {
      const texte = await reponse.text();
      fail(`appliquer-modele ${d.id} → ${reponse.status} ${texte.slice(0, 160)}`);
    }
    modeles += 1;
  }
  if (modeles > 0) ok(`modèles d'arborescence appliqués : ${modeles}`);

  const premier = dossiers[0];
  if (premier === undefined) {
    ok("aucun dossier Tenue pour le classeur");
    return;
  }
  const cabinet = await sql(`SELECT cabinet_id FROM dossiers WHERE id = '${premier.id}'`);
  const racine = await sql(
    `SELECT id FROM repertoires
     WHERE dossier_id = '${premier.id}' AND parent_id IS NULL AND supprime_le IS NULL
     ORDER BY ordre, nom LIMIT 1`,
  );
  if (racine === "") {
    fail(`aucune sous-chemise sur ${premier.id} après modèle`);
  }
  const docsActifs = Number(
    await sql(
      `SELECT COUNT(*) FROM documents WHERE dossier_id = '${premier.id}' AND supprime_le IS NULL`,
    ),
  );
  let sqlTouche = false;
  if (docsActifs < 3) {
    const noms = ["Assignation.pdf", "Conclusions.docx", "Courrier client.txt"];
    for (const nom of noms) {
      const docId = idDe(`doc:${premier.id}:${nom}`);
      const present = Number(await sql(`SELECT COUNT(*) FROM documents WHERE id = '${docId}'`)) > 0;
      if (present) continue;
      await sql(
        `INSERT INTO documents (
           id, cabinet_id, dossier_id, nom, repertoire_id, revision, visibilite, dossier_texte
         ) VALUES (
           '${docId}', '${cabinet}', '${premier.id}', '${nom.replace(/'/g, "''")}',
           '${racine}', 1, 'public', '${premier.id}'
         )`,
      );
      sqlTouche = true;
    }
  }
  const corbeilleId = idDe(`doc:${premier.id}:corbeille`);
  const corbeillePresente =
    Number(await sql(`SELECT COUNT(*) FROM documents WHERE id = '${corbeilleId}'`)) > 0;
  if (!corbeillePresente) {
    const auteur = await sql(
      `SELECT id FROM utilisateurs WHERE cabinet_id = '${cabinet}' ORDER BY cree_le LIMIT 1`,
    );
    if (auteur === "") fail("aucun utilisateur pour soft-delete corbeille tenue");
    await sql(
      `INSERT INTO documents (
         id, cabinet_id, dossier_id, nom, repertoire_id, revision, visibilite, dossier_texte,
         supprime_le, supprime_par, parent_avant
       ) VALUES (
         '${corbeilleId}', '${cabinet}', '${premier.id}', 'Piece retiree.pdf',
         NULL, 1, 'public', '${premier.id}',
         NOW(), '${auteur}', '${racine}'
       )`,
    );
    sqlTouche = true;
  }
  if (sqlTouche) {
    spawnSync("docker", ["restart", "legalos-demo-powersync-1"], { stdio: "inherit" });
    await new Promise((r) => setTimeout(r, 8_000));
  }
  const verif = await sql(
    `SELECT
       (SELECT COUNT(*) FROM repertoires r JOIN dossiers d ON d.id = r.dossier_id
         WHERE d.nom LIKE 'Tenue — %' AND r.supprime_le IS NULL) || ',' ||
       (SELECT COUNT(*) FROM documents doc JOIN dossiers d ON d.id = doc.dossier_id
         WHERE d.nom LIKE 'Tenue — %' AND doc.supprime_le IS NULL) || ',' ||
       (SELECT COUNT(*) FROM documents doc JOIN dossiers d ON d.id = doc.dossier_id
         WHERE d.nom LIKE 'Tenue — %' AND doc.supprime_le IS NOT NULL)`,
  );
  ok(`classeur tenue (reps,docs,corbeille)=(${verif})`);
}

/** Au moins une diligence facturée sur un dossier Tenue (captures filtre Facturées). */
async function assurerDiligencesFacturees() {
  const deja = Number(
    await sql(
      `SELECT COUNT(*) FROM diligences dil
       JOIN dossiers d ON d.id = dil.dossier_id
       WHERE d.nom LIKE 'Tenue — %' AND dil.etat = 'facturee'`,
    ),
  );
  if (deja > 0) {
    ok(`diligences facturées déjà présentes (${deja})`);
    return;
  }
  const dossierId = await sql(
    `SELECT id FROM dossiers WHERE nom LIKE 'Tenue — %' ORDER BY nom LIMIT 1`,
  );
  if (!/^[0-9a-f-]{36}$/i.test(dossierId)) fail(`dossier Tenue pour facturées : ${dossierId}`);
  const typeId = await sql(
    `SELECT id FROM types_diligence WHERE code = 'temps_passe' AND actif AND cabinet_id = (SELECT cabinet_id FROM utilisateurs WHERE email = '${demoEmail}')`,
  );
  if (!/^[0-9a-f-]{36}$/i.test(typeId)) fail(`type temps_passe : ${typeId}`);
  const dilId = randomUUID();
  const cree = await creer("/diligences", {
    id: dilId,
    dossier_id: dossierId,
    date_diligence: "2026-09-15",
    type_id: typeId,
    quantite_milli: 60_000,
    prix_unitaire_centimes: 25_000,
    description: "Lecture facturée (tenue)",
    idempotence_cle: `tenue-demo-dil-fact-${dilId}`,
  });
  if (!cree?.id) fail("création diligence facturable");
  // Compléter la fiche client du dossier (SIREN + adresse) pour la validation.
  const contactId = await sql(
    `SELECT COALESCE(
       (SELECT contact_id FROM dossier_intervenants di
          JOIN qualites q ON q.id = di.qualite_id AND q.code = 'client'
         WHERE di.dossier_id = '${dossierId}' AND di.contact_id IS NOT NULL LIMIT 1),
       (SELECT contact_id FROM parties WHERE dossier_id = '${dossierId}' AND role = 'client' AND contact_id IS NOT NULL LIMIT 1)
     )`,
  );
  if (/^[0-9a-f-]{36}$/i.test(contactId)) {
    await sql(
      `UPDATE contacts SET siren = COALESCE(NULLIF(siren, ''), '532418902'),
        numero_tva = COALESCE(NULLIF(numero_tva, ''), 'FR10532418902'),
        type_client = COALESCE(NULLIF(type_client, ''), 'professionnel')
       WHERE id = '${contactId}'`,
    );
    const aAdresse = Number(
      await sql(
        `SELECT COUNT(*) FROM contact_coordonnees
         WHERE contact_id = '${contactId}' AND genre = 'adresse'`,
      ),
    );
    if (aAdresse === 0) {
      await sql(
        `INSERT INTO contact_coordonnees (id, cabinet_id, contact_id, genre, usage, valeur, principale, revision)
         SELECT gen_random_uuid(), cabinet_id, '${contactId}', 'adresse', 'siege',
                E'1 rue fictive\\n75001 Paris', true, 1
         FROM contacts WHERE id = '${contactId}'`,
      );
    }
  }
  const brouillonId = randomUUID();
  const prep = await creer("/diligences/preparer-facture", {
    id: brouillonId,
    dossier_id: dossierId,
    diligence_ids: [dilId],
    idempotence_cle: `tenue-demo-prep-fact-${brouillonId}`,
  });
  if (!prep?.facture_id) fail("préparation brouillon tenue");
  const val = await fetch(`${demoApi}/factures/${brouillonId}/valider`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
  });
  const texteVal = await val.text();
  if (!val.ok) fail(`validation tenue ${val.status} ${texteVal.slice(0, 180)}`);
  const facturees = Number(
    await sql(
      `SELECT COUNT(*) FROM diligences WHERE id = '${dilId}' AND etat = 'facturee'`,
    ),
  );
  if (facturees !== 1) fail(`diligence non facturée après validation (${facturees})`);
  ok("diligence facturée posée pour les captures Facturées");
}

async function assurerMails() {
  const compte = "0195e100-0000-7000-8000-000000000001";
  await sql(
    `INSERT INTO comptes_mail (id, cabinet_id, type_compte, titulaire_id, adresse, secret_ref)
     SELECT '${compte}', c.id, 'classement', u.id, 'demo@cabinet-fictif.example', 'demo-local'
     FROM cabinets c
     JOIN utilisateurs u ON u.cabinet_id = c.id AND u.email = 'demo@cabinet-fictif.example'
     ON CONFLICT (id) DO NOTHING`,
  );
  const ajoutes = await sql(
    `WITH manquants AS (
       SELECT d.id, d.cabinet_id, d.nom,
              row_number() OVER (ORDER BY d.nom) AS n
       FROM dossiers d
       WHERE d.nom LIKE 'Tenue — %'
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.dossier_id = d.id)
     ), base AS (
       SELECT COALESCE(MAX(uid), 0) AS dernier FROM messages WHERE compte_id = '${compte}'
     )
     INSERT INTO messages (
       id, cabinet_id, compte_id, dossier_id, message_id, uid_validity, uid,
       objet, expediteur, etat_classement, visibilite, restreint, extrait_texte, date_entete, lu
     )
     SELECT gen_random_uuid(), m.cabinet_id, '${compte}', m.id,
            '<tenue-' || m.id || '@cabinet-fictif.example>',
            1, base.dernier + m.n,
            'Au sujet de ' || m.nom,
            'greffe@example.com',
            'classe', 'public', false,
            'Message fictif, pour la tenue visuelle.',
            timestamptz '2026-10-01' + ((m.n % 21) * interval '1 day'),
            false
     FROM manquants m CROSS JOIN base
     RETURNING id`,
  );
  const total = await sql(
    `SELECT COUNT(*) FROM messages m JOIN dossiers d ON d.id = m.dossier_id WHERE d.nom LIKE 'Tenue — %'`,
  );
  if (Number(total) < NOMS.length) fail(`mails du jeu : ${total}`);
  ok(`mails classés du jeu : ${total}${ajoutes ? ` (ajoutés ${ajoutes.split("\n").filter((ligne) => /^[0-9a-f-]{36}$/.test(ligne.trim())).length})` : ""}`);
}

/**
 * Annuaire fictif de l'instance de démonstration (écran Contacts, captures de la tenue visuelle).
 * Tout passe par l'API, comme `annuaire.mjs`. Identifiants déterminés par le nom de chaque élément : un rejeu ne crée
 * rien de ce qui existe déjà. SIREN fictifs de la forme 1000000xx (clé de Luhn valide), jamais un numéro réel.
 */
async function assurerContacts() {
  const idDe = (nom) => {
    const h = createHash("sha1").update(`legalos-demo-annuaire:${nom}`).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };
  const tvaFr = (siren) => `FR${String((12 + 3 * (Number(siren) % 97)) % 97).padStart(2, "0")}${siren}`;
  const luhn = (siren) => {
    let somme = 0;
    [...siren].reverse().forEach((c, i) => {
      let n = Number(c);
      if (i % 2 === 1) {
        n *= 2;
        if (n > 9) n -= 9;
      }
      somme += n;
    });
    return somme % 10 === 0;
  };
  const TABLES = new Set([
    "contacts",
    "contact_coordonnees",
    "contact_liens",
    "contact_notes",
    "dossier_intervenants",
    "dossiers",
    "capital_etats",
    "participations",
  ]);
  const compte = { crees: 0, presents: 0 };
  async function assurer(table, chemin, corps) {
    if (!TABLES.has(table)) fail(`table inattendue : ${table}`);
    const present = Number(await sql(`SELECT COUNT(*) FROM ${table} WHERE id = '${corps.id}'`)) > 0;
    if (present) {
      compte.presents += 1;
      return;
    }
    await creer(chemin, corps);
    compte.crees += 1;
  }
  const qualite = async (code) => {
    const id = await sql(
      `SELECT q.id FROM qualites q JOIN utilisateurs u ON u.cabinet_id = q.cabinet_id
       WHERE u.email = 'demo@cabinet-fictif.example' AND q.code = '${code}' LIMIT 1`,
    );
    if (id === "") fail(`qualité absente : ${code}`);
    return id;
  };

  const SOCIETES = [
    {
      cle: "ferrand", nom: "Ferrand Métal", forme: "5710", siren: "100000017", capital: 5_000_000, greffe: "RCS de Lyon",
      activite: "Fabrication de structures métalliques",
      coord: [
        ["adresse", "siege", "14 rue de la Forge, 69007 Lyon"],
        ["adresse", "facturation", "BP 3021, 69341 Lyon Cedex 07"],
        ["telephone", "siege", "04 65 71 41 18"],
        ["email", "siege", "direction@ferrand-metal.example"],
        ["email", "facturation", "compta@ferrand-metal.example"],
      ],
    },
    {
      cle: "duclos", nom: "Duclos Industrie", forme: "5499", siren: "100000009", capital: 1_000_000, greffe: "RCS de Villefranche-Tarare",
      activite: "Chaudronnerie et tuyauterie",
      coord: [
        ["adresse", "siege", "120 rue de la République, 69400 Villefranche-sur-Saône"],
        ["telephone", "siege", "04 65 71 20 07"],
      ],
    },
    {
      cle: "banque", nom: "Banque Rhodanienne", forme: "5599", siren: "100000025", capital: 8_400_000_000, greffe: "RCS de Lyon",
      activite: "Intermédiation monétaire",
      coord: [["adresse", "siege", "2 place de la Bourse, 69002 Lyon"]],
    },
    {
      cle: "rivegauche", nom: "Rive Gauche Expertise", forme: "5499", siren: "100000033", capital: 2_000_000, greffe: "RCS de Lyon",
      activite: "Activités comptables",
      coord: [
        ["adresse", "siege", "31 cours Gambetta, 69003 Lyon"],
        ["telephone", "siege", "04 65 71 19 40"],
      ],
    },
    {
      cle: "perrache", nom: "Holding Perrache", forme: "5710", siren: "100000041", capital: 25_000_000, greffe: "RCS de Lyon",
      activite: "Activités des sociétés holding",
      coord: [["adresse", "siege", "11 cours de Verdun, 69002 Lyon"]],
    },
  ];
  const PERSONNES = [
    {
      cle: "antoine", civilite: "Monsieur", accord: "masculin", prenoms: "Antoine Louis", nom: "Ferrand", type: "particulier",
      naissance: "1968-06-17", lieu: "Grenoble (Isère)", nationalite: "française", profession: "Dirigeant de société", situation: "marie",
      coord: [
        ["adresse", "domicile", "22 rue Vauban, 69006 Lyon"],
        ["telephone", "domicile", "06 39 98 41 18"],
        ["email", "domicile", "antoine.ferrand@ferrand-metal.example"],
      ],
    },
    {
      cle: "claire", civilite: "Madame", accord: "feminin", prenoms: "Claire", nom: "Ferrand", nomNaissance: "Morel", type: "particulier",
      naissance: "1972-02-09", lieu: "Annecy (Haute-Savoie)", nationalite: "française", profession: "Directrice financière", situation: "marie",
      coord: [["adresse", "domicile", "22 rue Vauban, 69006 Lyon"]],
    },
    {
      cle: "moreau", civilite: "Madame", accord: "feminin", prenoms: "Hélène", nom: "Moreau", nomNaissance: "Bouvier", type: "particulier",
      naissance: "1951-11-04", lieu: "Mâcon (Saône-et-Loire)", nationalite: "française", profession: "Retraitée", situation: "veuf",
      coord: [
        ["adresse", "domicile", "3 allée des Cèdres, 69130 Écully"],
        ["telephone", "domicile", "04 65 71 33 08"],
        ["email", "domicile", "helene.moreau@messagerie-fictive.example"],
      ],
    },
    {
      cle: "perrin", civilite: "Maître", accord: "feminin", prenoms: "Anne", nom: "Perrin", type: "professionnel",
      regl: "avocat", barreau: "Lyon", toque: "1187", profession: "Avocate",
      coord: [
        ["adresse", "cabinet", "18 quai de Bondy, 69005 Lyon"],
        ["telephone", "cabinet", "04 65 71 52 10"],
        ["email", "cabinet", "a.perrin@perrin-avocats.example"],
      ],
    },
    {
      cle: "vasseur", civilite: "Maître", accord: "masculin", prenoms: "Clément", nom: "Vasseur", type: "professionnel",
      regl: "avocat", barreau: "Lyon", toque: "874", profession: "Avocat",
      coord: [
        ["adresse", "cabinet", "6 rue de la Bourse, 69002 Lyon"],
        ["email", "cabinet", "c.vasseur@vasseur-associes.example"],
      ],
    },
    {
      cle: "rambert", civilite: "Maître", accord: "feminin", prenoms: "Julie", nom: "Rambert", type: "professionnel",
      regl: "commissaire_justice", cour: "Cour d'appel de Lyon", profession: "Commissaire de justice",
      coord: [
        ["adresse", "etude", "9 rue Servient, 69003 Lyon"],
        ["telephone", "etude", "04 65 71 60 21"],
      ],
    },
    {
      cle: "operrache", civilite: "Monsieur", accord: "masculin", prenoms: "Olivier", nom: "Perrache", type: "particulier",
      naissance: "1968-06-17", lieu: "Grenoble (Isère)", nationalite: "française", profession: "Dirigeant de société", situation: "marie",
      coord: [
        ["adresse", "domicile", "27 quai Saint-Antoine, 69002 Lyon"],
        ["email", "domicile", "o.perrache@holding-perrache.example"],
      ],
    },
    {
      cle: "ines", civilite: "Madame", accord: "feminin", prenoms: "Inès", nom: "Garnier", type: "particulier",
      naissance: "1983-09-30", lieu: "Villeurbanne (Rhône)", nationalite: "française", profession: "Expert-comptable", situation: "pacse",
      coord: [["adresse", "domicile", "5 rue Garibaldi, 69003 Lyon"]],
    },
  ];

  for (const s of SOCIETES) {
    if (!luhn(s.siren)) fail(`SIREN fictif invalide : ${s.siren}`);
    s.id = idDe(`contact:${s.cle}`);
    await assurer("contacts", "/contacts", {
      id: s.id,
      idempotence_cle: `tenue-annuaire-${s.cle}`,
      nature: "morale",
      nom: s.nom,
      type_client: "professionnel",
      siren: s.siren,
      numero_tva: tvaFr(s.siren),
      forme: s.forme,
      capital_centimes: s.capital,
      monnaie: "EUR",
      greffe_rcs: s.greffe,
      activite: s.activite,
    });
  }
  for (const p of PERSONNES) {
    p.id = idDe(`contact:${p.cle}`);
    await assurer("contacts", "/contacts", {
      id: p.id,
      idempotence_cle: `tenue-annuaire-${p.cle}`,
      nature: "physique",
      nom: p.nom,
      prenoms: p.prenoms,
      civilite: p.civilite,
      accord: p.accord,
      type_client: p.type,
      nom_naissance: p.nomNaissance,
      date_naissance: p.naissance,
      lieu_naissance: p.lieu,
      nationalite: p.nationalite,
      profession: p.profession,
      situation_familiale: p.situation,
      profession_reglementee: p.regl,
      barreau: p.barreau,
      toque: p.toque,
      cour_appel: p.cour,
    });
  }
  for (const c of [...SOCIETES, ...PERSONNES]) {
    const vus = new Set();
    for (const [genre, usage, valeur] of c.coord) {
      const principale = !vus.has(genre);
      vus.add(genre);
      await assurer("contact_coordonnees", `/contacts/${c.id}/coordonnees`, {
        id: idDe(`coord:${c.cle}:${genre}:${usage}:${valeur}`),
        idempotence_cle: `tenue-annuaire-coord-${c.cle}-${genre}-${usage}`,
        genre,
        usage,
        valeur,
        principale,
      });
    }
  }

  const contact = (cle) => [...SOCIETES, ...PERSONNES].find((c) => c.cle === cle).id;
  const LIENS = [
    ["antoine", "ferrand", { type_lien: "mandat_social", fonction: "president", represente_societe: true, debut: "2019-04-04", source: "Kbis du 2 octobre 2026" }],
    ["claire", "ferrand", { type_lien: "mandat_social", fonction: "directeur_general", represente_societe: false, debut: "2019-04-04", fin: "2025-03-12", source: "Procès-verbal du 12 mars 2025" }],
    ["rivegauche", "ferrand", { type_lien: "expert_comptable", represente_societe: false, debut: "2019-06-01", source: "Lettre de mission" }],
    ["ines", "rivegauche", { type_lien: "mandat_social", fonction: "gerant", represente_societe: true, debut: "2018-02-12", source: "Kbis du 2 octobre 2026" }],
    ["operrache", "perrache", { type_lien: "mandat_social", fonction: "president", represente_societe: true, debut: "2022-07-01", source: "Kbis du 6 septembre 2026" }],
  ];
  for (const [source, cible, champs] of LIENS) {
    await assurer("contact_liens", `/contacts/${contact(source)}/liens`, {
      id: idDe(`lien:${source}:${cible}:${champs.type_lien}`),
      idempotence_cle: `tenue-annuaire-lien-${source}-${cible}`,
      contact_cible_id: contact(cible),
      ...champs,
    });
  }

  const NOTES = [
    ["ferrand", "Capital saisi d'après le procès-verbal du 12 mars 2025. Contact comptable : Mme Garnier, de Rive Gauche Expertise."],
    ["antoine", "Rendez-vous du 14 octobre 2026 : joindre de préférence le matin ; pièces comptables attendues avant la fin du mois."],
  ];
  for (const [cle, texte] of NOTES) {
    await assurer("contact_notes", `/contacts/${contact(cle)}/notes`, {
      id: idDe(`note:${cle}`),
      idempotence_cle: `tenue-annuaire-note-${cle}`,
      texte,
    });
  }

  // Structures et capital — Ferrand Métal : trois dates, actions ordinaires + double vote.
  await sql(
    `UPDATE contacts SET regime_vote = 'legal', regime_vote_texte = NULL
     WHERE id = '${contact("ferrand")}' AND (regime_vote IS NULL OR regime_vote <> 'legal')`,
  );
  const etatsCapital = [
    {
      cle: "ferrand-2020",
      date: "2020-01-15",
      montant: 4_000_000_00,
      titres: 800,
      source: "Statuts du 15 janvier 2020",
    },
    {
      cle: "ferrand-2024",
      date: "2024-06-01",
      montant: 5_000_000_00,
      titres: 1000,
      source: "PV d'assemblée du 1er juin 2024",
    },
    {
      cle: "ferrand-2025",
      date: "2025-03-12",
      montant: 5_000_000_00,
      titres: 1000,
      source: "Procès-verbal du 12 mars 2025",
    },
  ];
  for (const e of etatsCapital) {
    const etatId = idDe(`capital-etat:${e.cle}`);
    const catOrd = idDe(`capital-cat:${e.cle}:ord`);
    const catDbl = idDe(`capital-cat:${e.cle}:dbl`);
    const nOrd = Math.trunc(e.titres * 0.8);
    const nDbl = e.titres - nOrd;
    await assurer("capital_etats", `/contacts/${contact("ferrand")}/capital-etats`, {
      id: etatId,
      idempotence_cle: `tenue-capital-${e.cle}`,
      date_effet: e.date,
      montant_centimes: e.montant,
      monnaie: "EUR",
      capital_variable: false,
      nature_titres: "actions",
      source: e.source,
      categories: [
        { id: catOrd, libelle: "Actions ordinaires", nombre_titres: nOrd, voix_par_titre: 1 },
        { id: catDbl, libelle: "Actions à droit de vote double", nombre_titres: nDbl, voix_par_titre: 2 },
      ],
    });
  }
  // Participations actuelles (état 2025) : Antoine 600 ordinaires, Claire 200 ordinaires, Holding 200 double.
  const parts = [
    {
      cle: "antoine-ord",
      det: "antoine",
      cat: "Actions ordinaires",
      n: 600,
      mode: "pleine_propriete",
      entree: "2020-01-15",
    },
    {
      cle: "claire-ord",
      det: "claire",
      cat: "Actions ordinaires",
      n: 200,
      mode: "pleine_propriete",
      entree: "2024-06-01",
    },
    {
      cle: "perrache-dbl",
      det: "perrache",
      cat: "Actions à droit de vote double",
      n: 200,
      mode: "pleine_propriete",
      entree: "2025-03-12",
    },
  ];
  for (const p of parts) {
    await assurer("participations", `/contacts/${contact("ferrand")}/participations`, {
      id: idDe(`participation:${p.cle}`),
      idempotence_cle: `tenue-part-${p.cle}`,
      detenteur_id: contact(p.det),
      categorie_libelle: p.cat,
      nombre_titres: p.n,
      mode: p.mode,
      date_entree: p.entree,
      origine: "souscription",
      source: "Registre des mouvements (démonstration)",
    });
  }

  const DOSSIERS = [
    {
      cle: "ferrand-duclos", nom: "Annuaire — Ferrand Métal c/ Duclos Industrie", chemise: "bleu-classeur", rg: "2026J00311",
      juridiction: "Tribunal des activités économiques de Lyon", type: "contentieux",
      intervenants: [
        ["ferrand", "client", null],
        ["antoine", "representant_legal", "ferrand"],
        ["duclos", "adversaire", null],
        ["perrin", "avocat", "duclos"],
        ["rambert", "commissaire_justice", null],
      ],
    },
    {
      cle: "moreau", nom: "Annuaire — Succession Moreau", chemise: "vert-amande", rg: "2026S00057",
      juridiction: "TJ Lyon", type: "conseil",
      intervenants: [["moreau", "client", null]],
    },
    {
      cle: "perrache", nom: "Annuaire — Holding Perrache, restructuration", chemise: "kraft", rg: "2026C00021",
      juridiction: "TJ Lyon", type: "conseil",
      intervenants: [
        ["perrache", "client", null],
        ["operrache", "representant_legal", "perrache"],
        ["vasseur", "avocat", "perrache"],
      ],
    },
  ];
  for (const d of DOSSIERS) {
    const dossierId = idDe(`dossier:${d.cle}`);
    await assurer("dossiers", "/dossiers", {
      id: dossierId,
      idempotence_cle: `tenue-annuaire-dossier-${d.cle}`,
      nom: d.nom,
      chemise: d.chemise,
      juridiction: d.juridiction,
      numero_rg: d.rg,
      restreint: false,
      type_dossier: d.type,
      etape: "instruction",
    });
    for (const [cle, code, rattache] of d.intervenants) {
      const corps = {
        id: idDe(`intervenant:${d.cle}:${cle}`),
        idempotence_cle: `tenue-annuaire-interv-${d.cle}-${cle}`,
        contact_id: contact(cle),
        qualite_id: await qualite(code),
      };
      if (rattache !== null) corps.rattache_a = idDe(`intervenant:${d.cle}:${rattache}`);
      await assurer("dossier_intervenants", `/dossiers/${dossierId}/intervenants`, corps);
    }
  }
  ok(`annuaire fictif : ${compte.crees} éléments créés, ${compte.presents} déjà présents`);
  await assurerOrganismesReferentiel(idDe, compte);
}

/**
 * Juridiction et administration fictives pour les captures (nature organisme).
 * Insertion SQL : l'API de création de contact ne pose pas la nature organisme / le genre.
 */
async function assurerOrganismesReferentiel(idDe, compte) {
  const cabinet = await sql(
    `SELECT cabinet_id FROM utilisateurs WHERE email = 'demo@cabinet-fictif.example' LIMIT 1`,
  );
  if (cabinet === "") fail("cabinet de démonstration introuvable");

  const tj = idDe("organisme:tj-lyon");
  const sie = idDe("organisme:sie-lyon");
  const chambre = idDe("chambre:tj-lyon-1");
  const instance = idDe("instance:tenue-tj");

  const presentTj = Number(await sql(`SELECT COUNT(*) FROM contacts WHERE id = '${tj}'`)) > 0;
  if (!presentTj) {
    await sql(
      `INSERT INTO contacts (
         id, cabinet_id, nature, nature_annuaire, nom, type_client,
         organisme_genre, organisme_type, referentiel_id,
         adresse_normalisee, telephone_public, email_public, a_completer, revision
       ) VALUES (
         '${tj}', '${cabinet}', 'morale', 'organisme', 'Tribunal judiciaire de Lyon (tenue)',
         'professionnel', 'juridiction', 'tribunal_judiciaire', 'tenue-ref-tj-lyon',
         '67 rue Servient, 69003 Lyon', '04 72 60 70 12', 'tj-lyon@justice.example',
         FALSE, 1
       )`,
    );
    compte.crees += 1;
  } else {
    compte.presents += 1;
  }

  const presentSie = Number(await sql(`SELECT COUNT(*) FROM contacts WHERE id = '${sie}'`)) > 0;
  if (!presentSie) {
    await sql(
      `INSERT INTO contacts (
         id, cabinet_id, nature, nature_annuaire, nom, type_client,
         organisme_genre, organisme_type, referentiel_id,
         adresse_normalisee, telephone_public, designation_proposee, designation_etat,
         a_completer, revision
       ) VALUES (
         '${sie}', '${cabinet}', 'morale', 'organisme',
         'Service des impôts des entreprises de Lyon 1 (tenue)',
         'professionnel', 'administration', 'sie', 'tenue-ref-sie-lyon',
         '3 rue de la Charité, 69002 Lyon', '0806 807 807',
         'Le comptable public responsable du service des impôts des entreprises de Lyon 1.',
         'validee', FALSE, 1
       )`,
    );
    compte.crees += 1;
  } else {
    compte.presents += 1;
  }

  const presentCh = Number(await sql(`SELECT COUNT(*) FROM contact_chambres WHERE id = '${chambre}'`)) > 0;
  if (!presentCh) {
    await sql(
      `INSERT INTO contact_chambres (id, cabinet_id, contact_id, nom, email, telephone, note, revision)
       VALUES (
         '${chambre}', '${cabinet}', '${tj}', '4e chambre civile',
         'ch4@tj-lyon.example', '04 72 60 70 40', 'Contentieux civil', 1
       )`,
    );
    compte.crees += 1;
  } else {
    compte.presents += 1;
  }

  // Instance sur le premier dossier « Tenue — … » pour le bloc Instances des captures.
  const dossierTenue = await sql(
    `SELECT id FROM dossiers WHERE cabinet_id = '${cabinet}' AND nom LIKE 'Tenue — %' ORDER BY nom LIMIT 1`,
  );
  if (dossierTenue !== "") {
    const presentInst =
      Number(await sql(`SELECT COUNT(*) FROM dossier_instances WHERE id = '${instance}'`)) > 0;
    if (!presentInst) {
      const ordre = Number(
        await sql(
          `SELECT COALESCE(MAX(ordre), 0) + 1 FROM dossier_instances WHERE dossier_id = '${dossierTenue}'`,
        ),
      );
      await sql(
        `INSERT INTO dossier_instances (
           id, cabinet_id, dossier_id, ordre, degre, juridiction_contact_id, chambre,
           numero_rg, visibilite, restreint, revision
         ) VALUES (
           '${instance}', '${cabinet}', '${dossierTenue}', ${ordre}, 'premiere_instance',
           '${tj}', '4e chambre civile', '24/05678', 'public', FALSE, 1
         )`,
      );
      compte.crees += 1;
    } else {
      compte.presents += 1;
    }
  }
  // Relance PowerSync pour que les INSERT SQL descendent sur les postes.
  spawnSync("docker", ["restart", "legalos-demo-powersync-1"], { stdio: "inherit" });
  await new Promise((r) => setTimeout(r, 8_000));
  ok(`organismes tenue : TJ + SIE + chambre + instance (PowerSync relancé)`);
}
