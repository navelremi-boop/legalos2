#!/usr/bin/env node
/**
 * Annuaire — écran de l'app Tauri.
 * Navigation Contacts entre Dossiers et Mails, filtres, onglets, fiche personne, fiche société.
 * La reprise, la fusion et les conflits restent dans leurs recettes. La recherche est mesurée ici, sur l'app Tauri,
 * avec 10 000 contacts de démonstration marqués (créés sur le serveur, supprimés à la fin).
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { attendrePage, cliquer } from "./lib/cliquer.mjs";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sleep, sqliteLocal, sqlServeur } from "./lib/poste-session.mjs";

const ui = creerSession("annuaire");
const { api, fail, ok, resetPostes, startApp, stopApp, waitCdp, connectCdp, login, evaluate, fermer } = ui;

async function attendre(send, selecteur) {
  const debut = Date.now();
  while (Date.now() - debut < 30_000) {
    const present = Boolean(await evaluate(send, `Boolean(document.querySelector(${JSON.stringify(selecteur)}))`));
    if (present) return;
    await sleep(250);
  }
  fail(`absent : ${selecteur}`);
}

/** Saisie dans un champ React : valeur native puis événement input. */
async function saisir(send, selecteur, valeur) {
  const pose = await evaluate(
    send,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selecteur)});
      if (!el) return false;
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(valeur)});
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
      return true;
    })()`,
  );
  if (!pose) fail(`champ absent : ${selecteur}`);
}

async function attendreSqlite(id, sql, predicat) {
  const debut = Date.now();
  let dernier = "";
  while (Date.now() - debut < 120_000) {
    try {
      dernier = await sqliteLocal(id, sql);
      if (predicat(dernier)) return;
    } catch (err) {
      dernier = err instanceof Error ? err.message : String(err);
    }
    await sleep(1000);
  }
  fail(`SQLite : ${dernier}`);
}

/** Interroge la base du serveur jusqu'à obtenir la valeur attendue (une écriture locale arrive par la file d'envoi). */
async function attendreServeur(sql, attendu, delai = 90_000) {
  const debut = Date.now();
  let dernier = "";
  while (Date.now() - debut < delai) {
    dernier = (await sqlServeur(sql)).trim();
    if (dernier === attendu) return;
    await sleep(1000);
  }
  fail(`serveur : « ${dernier} » au lieu de « ${attendu} » pour ${sql.replace(/\s+/g, " ").slice(0, 160)}`);
}

async function attendreImport(send) {
  const debut = Date.now();
  while (Date.now() - debut < 20_000) {
    const etat = await evaluate(
      send,
      `(() => ({
        message: (document.querySelector("[data-testid=contacts-import-message]")?.textContent ?? "").replace(/[\\u00a0\\u202f]/g, " "),
        proposition: document.querySelector("[data-testid=contacts-import-proposition]")?.textContent ?? "",
        manuel: Boolean(document.querySelector("[data-testid=contacts-denomination-nom]")),
      }))()`,
    );
    if (etat.proposition !== "" || etat.message.trim() !== "") return etat;
    await sleep(400);
  }
  fail("l'import n'a pas répondu");
}

/** Critère du PLAN : la liste filtrée s'affiche en moins de 300 ms après la frappe, sur 10 000 contacts. */
const SEUIL_RECHERCHE_MS = 300;
const NOMBRE_CONTACTS_MESURE = 10_000;

/** Médiane et maximum d'une série de durées ; `ok` quand le maximum reste sous le seuil. */
export function evaluerMesure(durees, seuilMs) {
  if (durees.length === 0) return { mediane: Number.NaN, max: Number.NaN, ok: false };
  const tri = [...durees].sort((a, b) => a - b);
  const milieu = Math.floor(tri.length / 2);
  const mediane = tri.length % 2 === 1 ? tri[milieu] : (tri[milieu - 1] + tri[milieu]) / 2;
  const max = tri[tri.length - 1];
  return { mediane, max, ok: max < seuilMs };
}

const posteId = "annuaire";
const portRegistre = 18099;
let app = null;
let registre = null;
let nomDirigeant = "Martin";
/** Marque des contacts de la mesure de recherche : sert à les supprimer, y compris après un échec. */
let marqueMesure = null;

/** Supprime les contacts de démonstration de la mesure de recherche et leurs coordonnées. Sans effet s'il n'y en a pas. */
async function supprimerContactsMesure() {
  if (marqueMesure === null) return;
  const marque = marqueMesure;
  await sqlServeur(
    `DELETE FROM contact_coordonnees WHERE contact_id IN (SELECT id FROM contacts WHERE source_import = '${marque}')`,
  );
  // Sans les contrôles de clé étrangère : deux d'entre eux (`cour_appel_ressort_id`, `fusionnee_dans`) parcourent toute la
  // table à chaque ligne, soit plusieurs minutes. Rien d'autre que les coordonnées ne pointe ces contacts.
  await sqlServeur(`BEGIN; SET LOCAL session_replication_role = replica; DELETE FROM contacts WHERE source_import = '${marque}'; COMMIT`);
  const reste = (
    await sqlServeur(
      `SELECT (SELECT COUNT(*) FROM contacts WHERE source_import = '${marque}') || '|' ||
              (SELECT COUNT(*) FROM contact_coordonnees k WHERE k.valeur LIKE '%@mesure-recherche.example')`,
    )
  ).trim();
  if (reste !== "0|0") throw new Error(`FAIL : contacts de mesure restants (${reste})`);
  marqueMesure = null;
  ok("contacts de démonstration de la mesure supprimés (contacts et coordonnées)");
}

function relancerApi(urlRegistre) {
  const env = { ...process.env };
  if (urlRegistre) env.LEGALOS_RECHERCHE_ENTREPRISES_URL = urlRegistre;
  else delete env.LEGALOS_RECHERCHE_ENTREPRISES_URL;
  const resultat = spawnSync(
    "docker",
    ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", "up", "-d", "api"],
    { cwd: ui.root, env, stdio: "inherit" },
  );
  if (resultat.status !== 0) fail(`api non relancée (${resultat.status ?? 1})`);
}

try {
  await ui.assurerInstance();
  registre = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const q = url.searchParams.get("q") ?? "";
    if (q.includes("130025265")) {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("coupe");
      return;
    }
    if (q.includes("100000009")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            {
              siren: "100000009",
              nom_complet: "DUCLOS REGISTRE",
              nom_raison_sociale: "DUCLOS REGISTRE",
              nature_juridique: "5499",
              activite_principale: "25.11Z",
              siege: { adresse: "8 QUAI SAINT-VINCENT 69001 LYON" },
              dirigeants: [
                {
                  nom: nomDirigeant,
                  prenoms: "Camille",
                  date_de_naissance: "1980-03-14",
                  qualite: "Gérant",
                  type_dirigeant: "personne physique",
                },
                {
                  nom: "Renard",
                  prenoms: "Paul",
                  date_de_naissance: "1975-01-02",
                  qualite: "Président",
                  type_dirigeant: "personne physique",
                },
                {
                  nom: "Lambert",
                  prenoms: "Sophie",
                  date_de_naissance: "1990-06-20",
                  qualite: "Directrice générale",
                  type_dirigeant: "personne physique",
                },
              ],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: [] }));
  });
  await new Promise((resolve) => registre.listen(portRegistre, "0.0.0.0", resolve));
  relancerApi(`http://host.docker.internal:${portRegistre}/search`);
  const marque = ui.marque;
  nomDirigeant = `Martin ${marque}`;
  const jeton = await demoAccessToken(api, `annuaire-${marque}`);
  const personneId = randomUUID();
  const societeId = randomUUID();
  const personne = await ui.apiJson(jeton, "POST", "/contacts", {
    id: personneId,
    idempotence_cle: `annuaire-personne-${marque}`,
    nature: "physique",
    nom: `Martin ${marque}`,
    prenoms: "Camille",
    civilite: "Madame",
    type_client: "particulier",
    nom_naissance: "Dupont",
    date_naissance: "1980-03-14",
    lieu_naissance: "Lyon",
    nationalite: "française",
    profession: "avocate",
    situation_familiale: "marie",
  });
  if (personne.status !== 200) fail(`personne ${personne.status} ${personne.texte.slice(0, 180)}`);
  const societe = await ui.apiJson(jeton, "POST", "/contacts", {
    id: societeId,
    idempotence_cle: `annuaire-societe-${marque}`,
    nature: "morale",
    nom: `Duclos ${marque}`,
    type_client: "professionnel",
    siren: "100000009",
    numero_tva: "FR88100000009",
    forme: "5499",
    capital_centimes: 1_000_000,
    monnaie: "EUR",
    greffe_rcs: "RCS de Lyon",
    activite: "Metallurgie",
  });
  if (societe.status !== 200) fail(`société ${societe.status} ${societe.texte.slice(0, 180)}`);
  const coupeId = randomUUID();
  const coupe = await ui.apiJson(jeton, "POST", "/contacts", {
    id: coupeId,
    idempotence_cle: `annuaire-coupe-${marque}`,
    nature: "morale",
    nom: `Coupe ${marque}`,
    type_client: "professionnel",
    siren: "130025265",
  });
  if (coupe.status !== 200) fail(`société coupée ${coupe.status} ${coupe.texte.slice(0, 180)}`);
  // Autre personne physique de l'annuaire : cible d'un lien refusé par le poste, source d'un mandat posé sur le serveur.
  const tiersId = randomUUID();
  const tiers = await ui.apiJson(jeton, "POST", "/contacts", {
    id: tiersId,
    idempotence_cle: `annuaire-tiers-${marque}`,
    nature: "physique",
    nom: `Tiers ${marque}`,
    prenoms: "Alice",
    type_client: "particulier",
  });
  if (tiers.status !== 200) fail(`tiers ${tiers.status} ${tiers.texte.slice(0, 180)}`);
  const jumeauId = randomUUID();
  const jumeau = await ui.apiJson(jeton, "POST", "/contacts", {
    id: jumeauId,
    idempotence_cle: `annuaire-jumeau-${marque}`,
    nature: "physique",
    nom: `Martin ${marque}`,
    prenoms: "Camille",
    type_client: "particulier",
    date_naissance: "1980-03-14",
  });
  if (jumeau.status !== 200) fail(`doublon ${jumeau.status} ${jumeau.texte.slice(0, 180)}`);
  await sqlServeur(
    `UPDATE contacts SET prenoms = 'Camille', civilite = 'Madame', nom_naissance = 'Dupont',
       date_naissance = '1980-03-14', lieu_naissance = 'Lyon', nationalite = 'française',
       profession = 'avocate', situation_familiale = 'marie' WHERE id = '${personneId}'`,
  );
  await sqlServeur(
    `UPDATE contacts SET prenoms = 'Camille', date_naissance = '1980-03-14' WHERE id = '${jumeauId}'`,
  );
  const telJumeau = `06${marque}`;
  await sqlServeur(
    `INSERT INTO contact_coordonnees (id, cabinet_id, contact_id, genre, usage, valeur, principale)
     SELECT '${randomUUID()}', cabinet_id, id, 'telephone', 'domicile', '${telJumeau}', TRUE
     FROM contacts WHERE id = '${jumeauId}'`,
  );
  await sqlServeur(
    `UPDATE contacts SET forme = '5499', capital_centimes = 1000000, monnaie = 'EUR',
       greffe_rcs = 'RCS de Lyon', activite = 'Metallurgie', numero_tva = 'FR88100000009'
     WHERE id = '${societeId}'`,
  );
  const dossierId = randomUUID();
  const dossier = await ui.apiJson(jeton, "POST", "/dossiers", {
    id: dossierId,
    idempotence_cle: `annuaire-dossier-${marque}`,
    nom: `Dossier ${marque}`,
    chemise: "kraft",
    juridiction: "TJ fictif",
    numero_rg: `RG-ANNU-${marque}`,
    restreint: false,
  });
  if (dossier.status !== 200) fail(`dossier ${dossier.status} ${dossier.texte.slice(0, 180)}`);
  const email = `camille-${marque}@example.test`;
  const intervenantId = randomUUID();
  const coordId = randomUUID();
  const factureId = randomUUID();
  const encaissementId = randomUUID();
  const facturePayeeId = randomUUID();
  const facturePartielleId = randomUUID();
  const factureAttenteId = randomUUID();
  const encaissementPayeeId = randomUUID();
  const encaissementPartielId = randomUUID();
  const noteId = randomUUID();
  const messageId = randomUUID();
  // Identité du compte de démo : remise à vide (le profil se saisit dans l'app) ; la note lui est attribuée.
  const moiId = (await sqlServeur(`SELECT id FROM utilisateurs WHERE email = '${demoEmail}'`)).trim();
  if (moiId === "") fail("compte de démo absent de la table utilisateurs");
  await sqlServeur(
    `UPDATE utilisateurs SET civilite = NULL, prenom = NULL, nom = NULL, qualite = NULL, barreau = NULL, toque = NULL
     WHERE id = '${moiId}'`,
  );
  await sqlServeur(
    `INSERT INTO dossier_intervenants (id, cabinet_id, dossier_id, contact_id, qualite_id, visibilite, revision)
     SELECT '${intervenantId}', c.cabinet_id, '${dossierId}', c.id, q.id, 'public', 1
     FROM contacts c
     JOIN qualites q ON q.cabinet_id = c.cabinet_id AND q.code = 'client'
     WHERE c.id = '${personneId}'`,
  );
  await sqlServeur(
    `INSERT INTO contact_coordonnees (id, cabinet_id, contact_id, genre, usage, valeur, principale)
     SELECT '${coordId}', cabinet_id, id, 'email', 'domicile', '${email}', TRUE
     FROM contacts WHERE id = '${personneId}'`,
  );
  await sqlServeur(
    `INSERT INTO factures (
       id, cabinet_id, dossier_id, contact_id, type, statut,
       montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, taux_tva_bp
     )
     SELECT '${factureId}', cabinet_id, '${dossierId}', id, 'facture', 'brouillon',
            10000, 2000, 12000, 2000
     FROM contacts WHERE id = '${personneId}'`,
  );
  await sqlServeur(
    `INSERT INTO facture_encaissements (id, facture_id, montant_centimes, cle_idempotence)
     VALUES ('${encaissementId}', '${factureId}', 4000, 'annuaire-enc-${marque}')`,
  );
  // Trois factures validées (la règle de la consigne du 12/11, soir) : Payée (encaissements = TTC), Partiellement
  // payée (entre zéro et le TTC), En attente (aucun encaissement). Le brouillon ci-dessus (120,00 TTC, 40,00 encaissés)
  // ne compte ni dans « Facturé », ni dans « Encaissé », ni dans l'encours.
  const numeroFacture = 9_000_000 + Number(marque) * 10;
  for (const [id, ttc, numero] of [
    [facturePayeeId, 6000, numeroFacture + 1],
    [facturePartielleId, 9050, numeroFacture + 2],
    [factureAttenteId, 3000, numeroFacture + 3],
  ]) {
    const ht = Math.round((ttc * 5) / 6);
    await sqlServeur(
      `INSERT INTO factures (
         id, cabinet_id, dossier_id, contact_id, type, statut, numero,
         montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, taux_tva_bp
       )
       SELECT '${id}', cabinet_id, '${dossierId}', id, 'facture', 'validee', ${numero},
              ${ht}, ${ttc - ht}, ${ttc}, 2000
       FROM contacts WHERE id = '${personneId}'`,
    );
  }
  await sqlServeur(
    `INSERT INTO facture_encaissements (id, facture_id, montant_centimes, cle_idempotence)
     VALUES ('${encaissementPayeeId}', '${facturePayeeId}', 6000, 'annuaire-enc-payee-${marque}'),
            ('${encaissementPartielId}', '${facturePartielleId}', 3000, 'annuaire-enc-partiel-${marque}')`,
  );
  await sqlServeur(
    `INSERT INTO contact_notes (id, cabinet_id, contact_id, texte, auteur_id, cree_le, modifie_le)
     SELECT '${noteId}', cabinet_id, id, 'Note ${marque}', '${moiId}',
            '2026-10-02 09:30:00+00', '2026-10-14 09:30:00+00'
     FROM contacts WHERE id = '${personneId}'`,
  );
  let compte = (
    await sqlServeur(
      `SELECT id FROM comptes_mail WHERE type_compte = 'classement' AND cabinet_id = (SELECT cabinet_id FROM contacts WHERE id = '${personneId}') LIMIT 1`,
    )
  ).trim();
  if (compte === "") {
    compte = randomUUID();
    await sqlServeur(
      `INSERT INTO comptes_mail (id, cabinet_id, type_compte, adresse, secret_ref)
       SELECT '${compte}', cabinet_id, 'classement', 'classement@cabinet.example', 'srv:annuaire'
       FROM contacts WHERE id = '${personneId}'`,
    );
  }
  const uid = Date.now() % 1_000_000_000;
  await sqlServeur(
    `INSERT INTO messages (
       id, cabinet_id, compte_id, dossier_id, message_id, uid_validity, uid,
       objet, expediteur, etat_classement, visibilite, restreint, date_entete
     )
     SELECT '${messageId}', cabinet_id, '${compte}', '${dossierId}',
            '<annuaire-${marque}@cabinet.example>', 1, ${uid},
            'Courrier ${marque}', '${email}', 'classe', 'public', FALSE, '2026-10-27 09:12:00+00'
     FROM contacts WHERE id = '${personneId}'`,
  );
  // Mail envoyé par le cabinet : l'expéditeur est l'adresse d'un compte mail que le poste connaît (le compte nominatif
  // du compte de démonstration, synchronisé dans `comptes_mail`), la fiche est destinataire. Le compte partagé de
  // classement n'est pas utilisé ici : le poste ne reçoit son adresse que si l'utilisateur en est membre.
  const compteNominatif = (
    await sqlServeur(
      `SELECT id || '|' || adresse FROM comptes_mail WHERE type_compte = 'nominatif' AND titulaire_id = '${moiId}' ORDER BY cree_le LIMIT 1`,
    )
  ).trim();
  const [compteEnvoiId, adresseCabinet] = compteNominatif.split("|");
  if (compteEnvoiId === undefined || adresseCabinet === undefined || adresseCabinet === "") {
    fail("le compte de démonstration n'a aucun compte mail nominatif");
  }
  const messageEnvoyeId = randomUUID();
  await sqlServeur(
    `INSERT INTO messages (
       id, cabinet_id, compte_id, dossier_id, message_id, uid_validity, uid,
       objet, expediteur, destinataires_texte, etat_classement, visibilite, restreint, date_entete
     )
     SELECT '${messageEnvoyeId}', cabinet_id, '${compteEnvoiId}', '${dossierId}',
            '<annuaire-envoye-${marque}@cabinet.example>', 1, ${uid + 1},
            'Suite ${marque}', '${adresseCabinet}', '${email}, copie-${marque}@example.test', 'classe', 'public', FALSE,
            '2026-07-14 12:30:00+00'
     FROM contacts WHERE id = '${personneId}'`,
  );
  ok("fiches créées");

  spawnSync("docker", ["restart", "legalos-instance-powersync-1"], { stdio: "inherit" });
  await sleep(8000);

  resetPostes([posteId]);
  app = startApp(posteId, 9356);
  await waitCdp(app);
  const cdp = await connectCdp(app.port);
  await login(cdp.send, demoEmail, demoPassword, totpSecretB32, `Annuaire ${marque}`);
  await attendreSqlite(posteId, `SELECT COUNT(*) FROM contacts WHERE id = '${personneId}'`, (v) => v === "1");
  await attendreSqlite(posteId, `SELECT COUNT(*) FROM contacts WHERE id = '${coupeId}'`, (v) => v === "1");
  await attendreSqlite(posteId, `SELECT COUNT(*) FROM dossier_intervenants WHERE id = '${intervenantId}'`, (v) => v === "1");
  await attendreSqlite(posteId, `SELECT COUNT(*) FROM factures WHERE contact_id = '${personneId}'`, (v) => v === "4");
  await attendreSqlite(
    posteId,
    `SELECT COUNT(*) FROM facture_encaissements WHERE id IN ('${encaissementId}', '${encaissementPayeeId}', '${encaissementPartielId}')`,
    (v) => v === "3",
  );
  await attendreSqlite(posteId, `SELECT COUNT(*) FROM contact_notes WHERE id = '${noteId}'`, (v) => v === "1");
  await attendreSqlite(
    posteId,
    `SELECT COUNT(*) FROM messages WHERE id IN ('${messageId}', '${messageEnvoyeId}')`,
    (v) => v === "2",
  );
  ok("synchronisé");

  const ordre = await evaluate(
    cdp.send,
    `(() => {
      const ids = ["dossiers", "contacts", "mails"].map((id) => document.querySelector("[data-testid=nav-" + id + "]"));
      if (ids.some((el) => el === null)) return "nav absente";
      if ((ids[0].compareDocumentPosition(ids[1]) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) return "Contacts n'est pas après Dossiers";
      if ((ids[1].compareDocumentPosition(ids[2]) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) return "Mails n'est pas après Contacts";
      return "";
    })()`,
  );
  if (ordre) fail(String(ordre));

  async function texteDe(selecteur) {
    return String(
      (await evaluate(cdp.send, `document.querySelector(${JSON.stringify(selecteur)})?.textContent ?? ""`)) ?? "",
    ).replace(/[\u00a0\u202f]/g, " ");
  }
  async function attendreTexteDe(selecteur, morceau, delai = 20_000) {
    const debut = Date.now();
    while (Date.now() - debut < delai) {
      if ((await texteDe(selecteur)).replace(/\u2019/g, "'").includes(morceau)) return;
      await sleep(300);
    }
    fail(`texte absent (${selecteur}) : ${morceau} — lu : ${(await texteDe(selecteur)).slice(0, 200)}`);
  }
  async function ouvrirMenuCompte(entree) {
    await cliquer(cdp.send, "[data-testid=menu-compte]");
    await attendre(cdp.send, `[data-testid=${entree}]`);
    await cliquer(cdp.send, `[data-testid=${entree}]`);
  }

  /** Choisit un contact dans la liste et attend que ce soit sa fiche qui s'affiche. */
  async function choisirFiche(id) {
    const ligne = `[data-testid=contacts-ligne][data-contact-id="${id}"]`;
    await cliquer(cdp.send, ligne, { delaiMs: 20_000 });
    await attendre(cdp.send, `${ligne}[data-selected=true]`);
  }

  // — « Mon profil » : identité saisie en ligne, invitation tant qu'elle est vide, erreurs en français —
  await ouvrirMenuCompte("menu-compte-profil");
  await attendre(cdp.send, "[data-testid=mon-profil]");
  await attendreTexteDe("[data-testid=profil-invitation]", "Complétez votre profil");
  await saisir(cdp.send, "[data-testid=profil-qualite]", "avocat");
  await attendre(cdp.send, "[data-testid=profil-toque]");
  await saisir(cdp.send, "[data-testid=profil-toque]", "T".repeat(21));
  await cliquer(cdp.send, "[data-testid=profil-enregistrer]");
  await attendreTexteDe("[data-testid=profil-message]", "La toque ne dépasse pas 20 caractères.");
  await sleep(800);
  if ((await sqlServeur(`SELECT COALESCE(qualite, '') FROM utilisateurs WHERE id = '${moiId}'`)).trim() !== "") {
    fail("une saisie refusée par le poste a tout de même été envoyée");
  }
  await saisir(cdp.send, "[data-testid=profil-civilite]", "monsieur");
  await saisir(cdp.send, "[data-testid=profil-prenom]", "Julien");
  await saisir(cdp.send, "[data-testid=profil-nom]", "Marchal");
  await saisir(cdp.send, "[data-testid=profil-barreau]", "Lyon");
  await saisir(cdp.send, "[data-testid=profil-toque]", "1234");
  await cliquer(cdp.send, "[data-testid=profil-enregistrer]");
  await attendreTexteDe("[data-testid=profil-message]", "Identité enregistrée.");
  await attendreServeur(
    `SELECT civilite || '|' || prenom || '|' || nom || '|' || qualite || '|' || barreau || '|' || toque
     FROM utilisateurs WHERE id = '${moiId}'`,
    "monsieur|Julien|Marchal|avocat|Lyon|1234",
    20_000,
  );
  if (await evaluate(cdp.send, `Boolean(document.querySelector("[data-testid=profil-invitation]"))`)) {
    fail("l'invitation « Complétez votre profil » reste affichée une fois l'identité saisie");
  }
  // Refus de l'API : le serveur a changé de qualité entre-temps, la toque n'a plus de sens ; le message est en français.
  await sqlServeur(`UPDATE utilisateurs SET qualite = 'juriste', barreau = NULL, toque = NULL WHERE id = '${moiId}'`);
  await saisir(cdp.send, "[data-testid=profil-toque]", "T 42");
  await cliquer(cdp.send, "[data-testid=profil-enregistrer]");
  await attendreTexteDe("[data-testid=profil-message]", "ne se renseignent que pour un avocat");
  await sqlServeur(
    `UPDATE utilisateurs SET qualite = 'avocat', barreau = 'Lyon', toque = '1234' WHERE id = '${moiId}'`,
  );
  await cliquer(cdp.send, "[data-testid=panneau-profil] [data-fermer]");
  await attendreSqlite(
    posteId,
    `SELECT COALESCE(prenom, '') || '|' || COALESCE(qualite, '') FROM utilisateurs WHERE id = '${moiId}'`,
    (v) => v === "Julien|avocat",
  );
  // Hors ligne : message en français, saisie désactivée, identité connue lue dans la base locale.
  await evaluate(cdp.send, `window.dispatchEvent(new Event("offline"))`);
  await ouvrirMenuCompte("menu-compte-profil");
  await attendre(cdp.send, "[data-testid=profil-hors-ligne]");
  await attendreTexteDe("[data-testid=profil-hors-ligne]", "Hors ligne");
  const horsLigneProfil = await evaluate(
    cdp.send,
    `JSON.stringify({ prenom: document.querySelector("[data-testid=profil-prenom]")?.disabled, valeur: document.querySelector("[data-testid=profil-prenom]")?.value, bouton: document.querySelector("[data-testid=profil-enregistrer]")?.disabled })`,
  );
  if (horsLigneProfil !== JSON.stringify({ prenom: true, valeur: "Julien", bouton: true })) {
    fail(`« Mon profil » hors ligne : ${String(horsLigneProfil)}`);
  }
  await cliquer(cdp.send, "[data-testid=panneau-profil] [data-fermer]");
  await evaluate(cdp.send, `window.dispatchEvent(new Event("online"))`);
  ok("Mon profil");

  // — Réglages, Utilisateurs : liste des membres, identité modifiée par un administrateur —
  await ouvrirMenuCompte("menu-reglages");
  await attendre(cdp.send, "[data-testid=reglages-section-utilisateurs]");
  await cliquer(cdp.send, "[data-testid=reglages-section-utilisateurs]");
  await attendreTexteDe("[data-testid=utilisateurs-liste]", "Me Julien Marchal");
  await cliquer(cdp.send, `[data-testid=utilisateur][data-utilisateur-id="${moiId}"] [data-testid=utilisateur-modifier]`);
  await attendre(cdp.send, "[data-testid=utilisateur-edition]");
  await saisir(cdp.send, "[data-testid=utilisateur-toque]", "5678");
  await cliquer(cdp.send, "[data-testid=utilisateur-enregistrer]");
  await attendreTexteDe("[data-testid=utilisateur-message]", "Identité enregistrée.");
  await attendreServeur(`SELECT toque FROM utilisateurs WHERE id = '${moiId}'`, "5678", 20_000);
  await sqlServeur(`UPDATE utilisateurs SET toque = '1234' WHERE id = '${moiId}'`);
  ok("Réglages, Utilisateurs");

  await cliquer(cdp.send, "[data-testid=nav-contacts]");
  await attendre(cdp.send, "[data-testid=barre-actions]");
  await attendre(cdp.send, "[data-testid=contacts-nouveau]");
  await attendre(cdp.send, "[data-testid=contacts-importer-siren]");
  // Création dans la fiche (maquette) : étiquette, bascule morale / physique, formulaire de chaque nature.
  await cliquer(cdp.send, "[data-testid=contacts-nouveau]");
  await attendre(cdp.send, "[data-testid=contacts-nouveau-contact]");
  await attendre(cdp.send, "[data-testid=contacts-creation-nature-morale]");
  await attendre(cdp.send, "[data-testid=contacts-creation-nature-physique]");
  await attendre(cdp.send, "[data-testid=contacts-creation-personne]");
  await cliquer(cdp.send, "[data-testid=contacts-creation-nature-morale]");
  await attendre(cdp.send, "[data-testid=contacts-creation-siren]");
  await attendre(cdp.send, "[data-testid=contacts-creation-interroger]");
  await attendre(cdp.send, "[data-testid=contacts-creation-creer]");
  const creationTexte = String(
    (await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-nouveau-contact]")?.textContent ?? ""`)) ?? "",
  ).replace(/\s/g, " ");
  for (const attendu of ["Nouveau contact", "La fiche rejoint l'annuaire commun du cabinet.", "Chercher dans le registre", "Calculé à partir du SIREN", "Code postal", "Commune", "Enregistrer la fiche"]) {
    if (!creationTexte.replace(/’/g, "'").includes(attendu)) fail(`création : « ${attendu} » absent`);
  }
  await cliquer(cdp.send, "[data-testid=contacts-creation-annuler]");
  await attendrePage(cdp.send, "la création reste ouverte après Annuler", `document.querySelector("[data-testid=contacts-nouveau-contact]") === null`);
  // Enregistrement d'une société depuis le formulaire : SIREN contrôlé, TVA calculée, adresse assemblée.
  const nomCreation = `Atelier ${marque}`;
  // SIREN propre à chaque exécution (clé de Luhn valide) : l'annuaire d'un poste de développement
  // garde les sociétés créées par les exécutions précédentes, et un SIREN déjà connu bloque la création.
  const sirenCreation = (() => {
    const base = `1${String(marque).replace(/\D/g, "").padStart(6, "0").slice(-6)}0`;
    for (let cle = 0; cle < 10; cle += 1) {
      const candidat = `${base}${String(cle)}`;
      let somme = 0;
      for (let i = 0; i < 9; i += 1) {
        let chiffre = Number(candidat[8 - i]);
        if (i % 2 === 1) {
          chiffre *= 2;
          if (chiffre > 9) chiffre -= 9;
        }
        somme += chiffre;
      }
      if (somme % 10 === 0) return candidat;
    }
    return "100000108";
  })();
  await cliquer(cdp.send, "[data-testid=contacts-importer-siren]");
  await attendre(cdp.send, "[data-testid=contacts-creation-siren]");
  await saisir(cdp.send, "[data-testid=contacts-creation-siren]", "123456789");
  await cliquer(cdp.send, "[data-testid=contacts-creation-interroger]");
  await attendre(cdp.send, "[data-testid=contacts-creation-siren-erreur]");
  await saisir(cdp.send, "[data-testid=contacts-creation-siren]", sirenCreation);
  const tvaCalculee = String(
    (await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-creation-tva]")?.value ?? ""`)) ?? "",
  );
  if (!new RegExp(`^FR\\d{2}${sirenCreation}$`).test(tvaCalculee)) fail(`TVA calculée : ${tvaCalculee}`);
  await saisir(cdp.send, "[data-testid=contacts-creation-denomination]", nomCreation);
  await saisir(cdp.send, "[data-testid=contacts-creation-forme]", "5710");
  await saisir(cdp.send, "[data-testid=contacts-creation-capital]", "50 000");
  await saisir(cdp.send, "[data-testid=contacts-creation-greffe]", "Lyon");
  await saisir(cdp.send, "[data-testid=contacts-creation-adresse]", "14 rue de la Forge");
  await saisir(cdp.send, "[data-testid=contacts-creation-code-postal]", "69007");
  await attendre(cdp.send, "select[data-testid=contacts-creation-commune]");
  await cliquer(cdp.send, "[data-testid=contacts-creation-creer]");
  let creee = "";
  const debutCreation = Date.now();
  while (Date.now() - debutCreation < 20_000) {
    creee = (
      await sqlServeur(
        `SELECT COALESCE(siren,'') || '|' || COALESCE(numero_tva,'') || '|' || COALESCE(forme,'') || '|' || COALESCE(capital_centimes::text,'') FROM contacts WHERE nom = '${nomCreation}'`,
      )
    ).trim();
    if (creee !== "") break;
    await sleep(500);
  }
  if (creee !== `${sirenCreation}|${tvaCalculee}|5710|5000000`) fail(`société créée depuis le formulaire : ${creee}`);
  // Le siège est une autre écriture de la file : il arrive après la fiche.
  let siegeCree = "";
  for (const debutSiege = Date.now(); siegeCree === "" && Date.now() - debutSiege < 20_000; await sleep(500)) {
    siegeCree = (
      await sqlServeur(
        `SELECT valeur FROM contact_coordonnees WHERE contact_id = (SELECT id FROM contacts WHERE nom = '${nomCreation}') AND usage = 'siege'`,
      )
    ).trim();
  }
  if (!siegeCree.startsWith("14 rue de la Forge, 69007")) fail(`siège créé : ${siegeCree}`);
  await attendre(cdp.send, "[data-testid=contacts-fiche] [data-testid=contacts-onglet-general]");
  if ((await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-nouveau-contact]") !== null`)) === true) {
    fail("la création reste ouverte après Enregistrer");
  }
  ok("société créée depuis le formulaire");
  await choisirFiche(personneId);
  // Comme la maquette, « Factures » n'apparaît que pour un contact qui en a : la personne en a une,
  // lue en base locale après l'ouverture de la fiche.
  {
    const debutOnglet = Date.now();
    while (
      (await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-onglet-factures]") !== null`)) !== true
    ) {
      if (Date.now() - debutOnglet > 20_000) fail("onglet Factures absent pour une personne qui a une facture");
      await sleep(300);
    }
  }
  const personneEcran = await evaluate(
    cdp.send,
    `(() => {
      const boutons = [...document.querySelectorAll("button")].map((el) => el.textContent.replace(/\\s+/g, " ").trim());
      const civilite = document.querySelector("[data-testid=contacts-civilite]");
      const options = civilite ? [...civilite.options].map((o) => o.textContent.trim()) : [];
      const fax = /fax/i.test(document.body.innerText);
      const sexe = [...document.querySelectorAll("label, span")].some((el) => el.textContent.trim() === "Sexe");
      return {
        filtres: ["Tous", "Personnes", "Sociétés", "Professions"].every((mot) => boutons.some((b) => b.startsWith(mot))),
        onglets: ["Général", "Liens", "Dossiers", "Factures", "Mails", "Notes"].every((mot) => boutons.some((b) => b === mot || (b.startsWith(mot) && /^[0-9]+$/.test(b.slice(mot.length))))),
        options,
        fax,
        sexe,
        designation: document.querySelector("[data-testid=contacts-designation]")?.textContent ?? "",
        mademoiselle: options.some((o) => /mademoiselle/i.test(o)),
        // Lecture de l'état civil : « Née le 14 mars 1980 à Lyon », valeurs à la majuscule initiale.
        etatCivil: Object.fromEntries(
          [...document.querySelectorAll("[data-testid=contacts-fiche] .faits > div")].map((ligne) => [
            (ligne.querySelector("dt")?.textContent ?? "").replace(/[\\u00a0\\u202f\\s]+/g, " ").trim(),
            (ligne.querySelector("dd")?.textContent ?? "").replace(/[\\u00a0\\u202f\\s]+/g, " ").trim(),
          ]),
        ),
      };
    })()`,
  );
  if (!personneEcran.filtres) fail("filtres absents");
  if (!personneEcran.onglets) fail("onglets absents");
  if (personneEcran.fax) fail("un champ fax est présent");
  if (personneEcran.sexe) fail("un champ sexe est présent");
  if (personneEcran.mademoiselle) fail("Mademoiselle est proposée");
  if (!personneEcran.options.includes("Madame") || !personneEcran.options.includes("Maître")) fail("civilités de départ absentes");
  if (!personneEcran.designation.includes("Camille")) fail(`désignation : ${personneEcran.designation.slice(0, 120)}`);
  {
    const designation = personneEcran.designation.replace(/[\u00a0\u202f]/g, " ");
    if (!designation.includes(`Mme Camille Martin ${marque}, née Dupont le 14 mars 1980 à Lyon, de nationalité française, avocate`)) {
      fail(`formule des personnes : ${designation.slice(0, 200)}`);
    }
  }
  // Lieu de naissance : la fiche en lecture écrit la date puis le lieu saisi (14 mars 1980, Lyon).
  if (personneEcran.etatCivil["Née le"] !== "14 mars 1980 à Lyon") {
    fail(`naissance en lecture : ${JSON.stringify(personneEcran.etatCivil["Née le"] ?? personneEcran.etatCivil["Né le"])}`);
  }
  // Valeurs stockées en minuscules (« française », « avocate »), affichées à la majuscule initiale.
  if (personneEcran.etatCivil["Nationalité"] !== "Française") {
    fail(`nationalité en lecture : ${JSON.stringify(personneEcran.etatCivil["Nationalité"])}`);
  }
  if (personneEcran.etatCivil["Profession"] !== "Avocate") {
    fail(`profession en lecture : ${JSON.stringify(personneEcran.etatCivil["Profession"])}`);
  }
  ok("fiche personne");

  /**
   * Mesure de recherche (PLAN, Annuaire) : 10 000 contacts de démonstration créés sur le serveur, attendus dans le
   * SQLite du poste, puis frappes dans le champ de recherche de la liste. Durée = de la frappe à l'affichage de la
   * liste filtrée, plus un rendu d'image. « Liste filtrée affichée » : le total annoncé par la liste (`data-total`) est
   * celui que le serveur calcule avec la même règle de recherche, et le premier lot de résultats (au moins 40 lignes, ou tous
   * s'il y en a moins) est dans la page ; le reste de la liste se complète ensuite en arrière-plan, par lots. Médiane et maximum affichés ; échec au-delà de 300 ms ; essai négatif avec un filtre ralenti.
   */
  async function mesurerRecherche() {
    marqueMesure = `mesure-recherche-${ui.marque}`;
    const cabinetId = (await sqlServeur(`SELECT cabinet_id FROM contacts WHERE id = '${personneId}'`)).trim();
    const debutCreation = Date.now();
    await sqlServeur(
      `INSERT INTO contacts (id, cabinet_id, nature, nom, siren, type_client, prenoms, source_import)
       SELECT gen_random_uuid(), '${cabinetId}',
              CASE WHEN n % 5 = 0 THEN 'morale' ELSE 'physique' END,
              CASE WHEN n % 5 = 0
                   THEN (ARRAY['Atelier','Comptoir','Maison','Groupe','Manufacture'])[1 + n % 5] || ' ' || (ARRAY['Abrial','Belmont','Cazeneuve','Delorme','Esteve','Fabregue','Gaillard','Hubert','Imbert','Jourdan','Kervella','Lacombe','Maillard','Nogaret','Ollivier','Pellerin','Quentin','Rochefort','Savary','Tellier','Ulrich','Vidal','Wagner','Yvert','Zurbano'])[1 + (n / 5) % 25]
                   ELSE (ARRAY['Abrial','Belmont','Cazeneuve','Delorme','Esteve','Fabregue','Gaillard','Hubert','Imbert','Jourdan','Kervella','Lacombe','Maillard','Nogaret','Ollivier','Pellerin','Quentin','Rochefort','Savary','Tellier','Ulrich','Vidal','Wagner','Yvert','Zurbano'])[1 + n % 25]
              END,
              CASE WHEN n % 5 = 0 THEN (800000000 + n)::text ELSE NULL END,
              CASE WHEN n % 5 = 0 THEN 'professionnel' ELSE 'particulier' END,
              CASE WHEN n % 5 = 0 THEN NULL
                   ELSE (ARRAY['Adele','Basile','Camille','Damien','Elise','Fabien','Gaelle','Hugo','Ines','Julien','Karine','Lucas','Manon','Nicolas','Oceane','Paul','Rose','Sophie','Thomas','Valentin'])[1 + (n / 25) % 20] END,
              '${marqueMesure}'
       FROM generate_series(1, ${NOMBRE_CONTACTS_MESURE}) AS n`,
    );
    await sqlServeur(
      `INSERT INTO contact_coordonnees (id, cabinet_id, contact_id, genre, usage, valeur, principale)
       SELECT gen_random_uuid(), cabinet_id, id, 'email', CASE WHEN nature = 'morale' THEN 'cabinet' ELSE 'domicile' END,
              'contact.' || substr(md5(id::text), 1, 8) || '@mesure-recherche.example', TRUE
       FROM contacts WHERE source_import = '${marqueMesure}'`,
    );
    await sqlServeur(
      `INSERT INTO contact_coordonnees (id, cabinet_id, contact_id, genre, usage, valeur, principale)
       SELECT gen_random_uuid(), cabinet_id, id, 'adresse', CASE WHEN nature = 'morale' THEN 'siege' ELSE 'domicile' END,
              (1 + abs(hashtext(id::text)) % 98) || ' rue de la Mesure, ' ||
              (ARRAY['69001 Lyon','75011 Paris','13001 Marseille','33000 Bordeaux','31000 Toulouse','59000 Lille','44000 Nantes','67000 Strasbourg','35000 Rennes','38000 Grenoble'])[1 + abs(hashtext(id::text || 'v')) % 10],
              TRUE
       FROM contacts WHERE source_import = '${marqueMesure}'`,
    );
    const crees = (await sqlServeur(`SELECT COUNT(*) FROM contacts WHERE source_import = '${marqueMesure}'`)).trim();
    if (crees !== String(NOMBRE_CONTACTS_MESURE)) fail(`contacts de mesure créés : ${crees}`);
    ok(`${crees} contacts de démonstration créés sur le serveur en ${((Date.now() - debutCreation) / 1000).toFixed(1)} s`);

    // Arrivée dans le SQLite du poste (flux de l'annuaire du cabinet).
    const debutSync = Date.now();
    await attendreSqliteLong(
      `SELECT COUNT(*) FROM contacts WHERE source_import = '${marqueMesure}'`,
      (v) => v === String(NOMBRE_CONTACTS_MESURE),
      600_000,
    );
    await attendreSqliteLong(
      `SELECT COUNT(*) FROM contact_coordonnees WHERE contact_id IN (SELECT id FROM contacts WHERE source_import = '${marqueMesure}')`,
      (v) => v === String(2 * NOMBRE_CONTACTS_MESURE),
      600_000,
    );
    ok(`contacts et coordonnées arrivés dans le SQLite du poste en ${((Date.now() - debutSync) / 1000).toFixed(1)} s`);

    // Nombre de lignes que la liste doit afficher pour une saisie : même règle que l'index FTS5 du poste (mots en
    // préfixe, sans accent ni casse, sur prénoms, nom, SIREN, e-mails, téléphones et villes) calculée par le serveur
    // sur tous les contacts du cabinet. Casse par ICU : la base est en locale « C », où `lower()` laisse « Î » tel quel
    // et le fait passer pour un séparateur (« Île » comptait pour « l »).
    const corps = `translate(lower(concat_ws(' ', c.prenoms, c.nom, regexp_replace(coalesce(c.siren, ''), '[^0-9]', '', 'g'),
        (SELECT string_agg(k.valeur, ' ') FROM contact_coordonnees k WHERE k.contact_id = c.id AND k.genre = 'email'),
        (SELECT string_agg(regexp_replace(k.valeur, '[^0-9]', '', 'g'), ' ') FROM contact_coordonnees k WHERE k.contact_id = c.id AND k.genre = 'telephone'),
        (SELECT string_agg(substring(k.valeur from '[0-9]{5}[[:space:]]+(.+)$'), ' ') FROM contact_coordonnees k WHERE k.contact_id = c.id AND k.genre = 'adresse')) COLLATE "und-x-icu"),
      'àâäéèêëîïôöùûüç', 'aaaeeeeiioouuuc')`;
    async function attendu(saisie) {
      if (saisie === "") return Number((await sqlServeur(`SELECT COUNT(*) FROM contacts WHERE cabinet_id = '${cabinetId}'`)).trim());
      return Number(
        (
          await sqlServeur(
            `SELECT COUNT(*) FROM contacts c WHERE c.cabinet_id = '${cabinetId}' AND ${corps} ~ '(^|[^a-z0-9])${saisie}'`,
          )
        ).trim(),
      );
    }

    // Retour à l'écran Contacts : la liste relit la base locale et l'index se construit sur les 10 000 fiches.
    await cliquer(cdp.send, "[data-testid=nav-dossiers]", { delaiMs: 30_000 });
    await attendre(cdp.send, "[data-testid=ecran-dossiers]");
    await cliquer(cdp.send, "[data-testid=nav-contacts]", { delaiMs: 30_000 });
    await attendre(cdp.send, "[data-testid=contacts-recherche]");

    /** Frappe : durée jusqu'à ce que la liste annonce `nombre` résultats et affiche son premier lot, plus un rendu d'image. */
    async function frapper(texte, nombre) {
      const duree = await evaluate(
        cdp.send,
        `(async () => {
          const champ = document.querySelector("[data-testid=contacts-recherche]");
          const liste = document.querySelector("[data-testid=contacts-liste]");
          const pret = () =>
            liste.getAttribute("data-total") === String(${nombre}) &&
            document.querySelectorAll("[data-testid=contacts-ligne]").length >= Math.min(${nombre}, 40);
          const t0 = performance.now();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(champ, ${JSON.stringify(texte)});
          champ.dispatchEvent(new Event("input", { bubbles: true }));
          while (!pret()) {
            if (performance.now() - t0 > 30000) return -1;
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
          await new Promise((resolve) => {
            let fini = false;
            const terminer = () => { if (!fini) { fini = true; resolve(); } };
            requestAnimationFrame(terminer);
            setTimeout(terminer, 100);
          });
          return performance.now() - t0;
        })()`,
        40_000,
      );
      if (duree < 0) fail(`la liste n'a pas annoncé ${nombre} résultats pour « ${texte} »`);
      return duree;
    }

    // Échauffement : attend la construction de l'index FTS (la liste complète puis la première lettre filtrée).
    const total = await attendu("");
    const debutIndex = Date.now();
    await attendreLignes(total);
    await frapper("b", await attendu("b"));
    await frapper("", total);
    ok(`index FTS construit en ${((Date.now() - debutIndex) / 1000).toFixed(1)} s, ${total} contacts dans la liste`);

    const durees = [];
    const detail = [];
    for (const mot of ["belmont", "adele", "lyon"]) {
      for (let i = 1; i <= mot.length; i += 1) {
        const saisie = mot.slice(0, i);
        const nombre = await attendu(saisie);
        const duree = await frapper(saisie, nombre);
        durees.push(duree);
        detail.push(`${saisie} (${nombre}) ${duree.toFixed(0)} ms`);
      }
      await frapper("", total);
    }
    const mesure = evaluerMesure(durees, SEUIL_RECHERCHE_MS);
    ok(`recherche sur ${total} contacts, ${durees.length} frappes : médiane ${mesure.mediane.toFixed(0)} ms, maximum ${mesure.max.toFixed(0)} ms (seuil ${SEUIL_RECHERCHE_MS} ms)`);
    console.log(`annuaire: détail des frappes : ${detail.join(" ; ")}`);
    if (!mesure.ok) fail(`recherche trop lente : maximum ${mesure.max.toFixed(0)} ms au-delà de ${SEUIL_RECHERCHE_MS} ms (${detail.join(" ; ")})`);

    // Essais négatifs : un seuil impossible fait échouer, un filtre volontairement ralenti (350 ms par frappe) aussi.
    if (evaluerMesure(durees, 0).ok) fail("essai négatif : un seuil impossible n'a pas fait échouer la mesure");
    if (evaluerMesure([...durees, SEUIL_RECHERCHE_MS + 1], SEUIL_RECHERCHE_MS).ok) {
      fail("essai négatif : une frappe de 301 ms n'a pas fait échouer la mesure");
    }
    await evaluate(
      cdp.send,
      `(() => {
        window.__ralentisseur = () => { const t = performance.now(); while (performance.now() - t < 350); };
        document.querySelector("[data-testid=contacts-recherche]").addEventListener("input", window.__ralentisseur, true);
        return true;
      })()`,
    );
    const lente = await frapper("belmont", await attendu("belmont"));
    await evaluate(
      cdp.send,
      `(() => { document.querySelector("[data-testid=contacts-recherche]").removeEventListener("input", window.__ralentisseur, true); return true; })()`,
    );
    if (evaluerMesure([lente], SEUIL_RECHERCHE_MS).ok) {
      fail(`essai négatif : le filtre ralenti (${lente.toFixed(0)} ms) n'a pas fait échouer la mesure`);
    }
    await frapper("", total);
    ok(`essais négatifs de la mesure (seuil impossible, filtre ralenti : ${lente.toFixed(0)} ms)`);
    await supprimerContactsMesure();
  }

  async function attendreLignes(nombre) {
    const debut = Date.now();
    while (Date.now() - debut < 300_000) {
      const annonce = await evaluate(
        cdp.send,
        `document.querySelector("[data-testid=contacts-liste]")?.getAttribute("data-total") ?? ""`,
      );
      if (annonce === String(nombre)) return;
      await sleep(500);
    }
    fail(`la liste n'affiche pas ${nombre} contacts`);
  }

  async function attendreSqliteLong(sql, predicat, delai) {
    const debut = Date.now();
    let dernier = "";
    while (Date.now() - debut < delai) {
      try {
        dernier = await sqliteLocal(posteId, sql);
        if (predicat(dernier)) return;
      } catch (err) {
        dernier = err instanceof Error ? err.message : String(err);
      }
      await sleep(2000);
    }
    fail(`SQLite (${Math.round(delai / 1000)} s) : ${dernier}`);
  }

  async function attendreTexte(selecteur, morceau) {
    const debut = Date.now();
    while (Date.now() - debut < 20_000) {
      const lu = String(
        (await evaluate(cdp.send, `document.querySelector(${JSON.stringify(selecteur)})?.textContent ?? ""`)) ?? "",
      ).replace(/[\u00a0\u202f]/g, " ");
      if (lu.includes(morceau)) return;
      await sleep(400);
    }
    fail(`texte absent (${selecteur}) : ${morceau}`);
  }

  await cliquer(cdp.send, "[data-testid=contacts-onglet-dossiers]");
  await attendreTexte("[data-testid=contacts-dossiers]", `Dossier ${marque}`);
  await attendreTexte("[data-testid=contacts-dossiers]", "Client");
  await attendreTexte("[data-testid=contacts-dossier] .contacts-dos__ref", "20");
  // Point de chemise de la pastille : une couleur résolue depuis le jeton, jamais transparente.
  const pointChemise = String(
    await evaluate(
      cdp.send,
      `getComputedStyle(document.querySelector("[data-testid=contacts-dossier] .contacts-dos__ref i")).backgroundColor`,
    ),
  );
  if (pointChemise === "rgba(0, 0, 0, 0)" || pointChemise === "") fail("point de chemise de la pastille sans couleur");
  await cliquer(cdp.send, "[data-testid=contacts-onglet-factures]");
  // Règle de la consigne du 12/11 (soir), qui remplace l'ancienne assertion « encours 80,00 avec une facture en
  // brouillon » : un brouillon ne compte NI dans « Facturé » NI dans « Encaissé » NI dans l'encours, et il reste listé.
  // Facturé = 60 + 90,50 + 30 = 180,50 ; encaissé = 60 + 30 = 90 ; encours = 0 + 60,50 + 30 = 90,50.
  // Montants sans centimes quand ils sont ronds (écart 11).
  await attendreTexte("[data-testid=contacts-facture-encours]", "90,50 €");
  const tuilesFactures = await evaluate(
    cdp.send,
    `Object.fromEntries(["facture", "encaisse", "encours"].map((id) => [id, (document.querySelector("[data-testid=contacts-facture-" + id + "] b")?.textContent ?? "").replace(/[\\u00a0\\u202f]/g, " ")]))`,
  );
  if (tuilesFactures.facture !== "180,50 €") fail(`Facturé (le brouillon ne compte pas) : ${JSON.stringify(tuilesFactures)}`);
  if (tuilesFactures.encaisse !== "90 €") fail(`Encaissé (sans centimes, brouillon exclu) : ${JSON.stringify(tuilesFactures)}`);
  if (tuilesFactures.encours !== "90,50 €") fail(`Encours (brouillon exclu) : ${JSON.stringify(tuilesFactures)}`);
  const lignesFactures = await evaluate(
    cdp.send,
    `[...document.querySelectorAll("[data-testid=contacts-facture]")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent.replace(/[\\u00a0\\u202f]/g, " ").trim()).slice(-2).join(" | "))`,
  );
  const attenduFactures = ["30 € | En attente", "60 € | Payée", "90,50 € | Partiellement payée", "120 € | Brouillon"];
  if (JSON.stringify([...lignesFactures].sort()) !== JSON.stringify([...attenduFactures].sort())) {
    fail(`lignes de factures : ${JSON.stringify(lignesFactures)}`);
  }
  // La base locale n'a ni date ni objet de facture : la tuile ne cite pas d'année et les colonnes sont absentes.
  await attendreTexte("[data-testid=contacts-facture-facture]", "Facturé");
  if ((await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-factures] table")?.innerText ?? ""`)).includes("Objet")) {
    fail("colonne Objet affichée sans donnée d'objet en base locale");
  }
  await cliquer(cdp.send, "[data-testid=contacts-onglet-notes]");
  await attendreTexte("[data-testid=contacts-notes]", `Note ${marque}`);
  // L'auteur de la note est résolu dans la table des membres : « Modifié par Me Julien Marchal le 14 octobre 2026 ».
  await attendreTexte("[data-testid=contacts-note-signature]", "Modifié par Me Julien Marchal le 14 octobre 2026");
  // Bloc de notes de la maquette : fond teinté, rayon 12 px, rembourrage 12 et 14 px, 13 px, interligne 1,55.
  const blocNotes = String(
    await evaluate(
      cdp.send,
      `(() => { const c = getComputedStyle(document.querySelector("[data-testid=contacts-notes]")); return [c.backgroundColor, c.borderTopLeftRadius, c.paddingTop, c.paddingLeft, c.fontSize, String(parseFloat(c.lineHeight) / parseFloat(c.fontSize))].join("|"); })()`,
    ),
  );
  const [fondNotes, rayonNotes, hautNotes, gaucheNotes, tailleNotes, interligneNotes] = blocNotes.split("|");
  if (
    fondNotes === "rgba(0, 0, 0, 0)" ||
    rayonNotes !== "12px" ||
    hautNotes !== "12px" ||
    gaucheNotes !== "14px" ||
    tailleNotes !== "13px" ||
    Number(interligneNotes) < 1.54 ||
    Number(interligneNotes) > 1.56
  ) {
    fail(`bloc de notes différent de la maquette : ${blocNotes}`);
  }
  await cliquer(cdp.send, "[data-testid=contacts-onglet-mails]");
  await attendreTexte("[data-testid=contacts-mails]", `Courrier ${marque}`);
  await attendreTexte("[data-testid=contacts-mails]", `Suite ${marque}`);
  {
    // Sens du mail et heure de Paris : « De : » l'expéditeur d'un mail reçu, « À : » les destinataires d'un mail
    // envoyé par le cabinet ; date_entete (instant) est affichée à l'heure de Paris (27 octobre : UTC+1 ; 14 juillet : UTC+2).
    const lignesMails = await evaluate(
      cdp.send,
      `[...document.querySelectorAll("[data-testid=contacts-mail]")].map((li) => li.textContent.replace(/[\\u00a0\\u202f]/g, " ").replace(/\\s+/g, " ").trim())`,
    );
    const recu = lignesMails.find((ligne) => ligne.includes(`Courrier ${marque}`)) ?? "";
    const envoye = lignesMails.find((ligne) => ligne.includes(`Suite ${marque}`)) ?? "";
    if (!recu.includes(`De : Mme Camille Martin ${marque}`)) fail(`mail reçu sans « De : » : ${recu}`);
    if (!/27 octobre( 2026)? à 10 h 12/.test(recu)) fail(`heure de Paris du mail reçu (09:12 UTC, hiver) : ${recu}`);
    if (!envoye.includes(`À : Mme Camille Martin ${marque}, copie-${marque}@example.test`)) {
      fail(`mail envoyé sans « À : » : ${envoye}`);
    }
    if (!/14 juillet( 2026)? à 14 h 30/.test(envoye)) fail(`heure de Paris du mail envoyé (12:30 UTC, été) : ${envoye}`);
    if (envoye.includes("De :") || recu.includes("À :")) fail(`sens des mails mélangé : ${recu} / ${envoye}`);
  }
  await attendreTexte(
    "[data-testid=contacts-mails-mention]",
    "Mails classés dont l’expéditeur ou un destinataire est une adresse de cette fiche.",
  );
  ok("historique");

  await cliquer(cdp.send, "[data-testid=contacts-onglet-general]");
  // Alerte passive (maquette) : la détection part seule à l'ouverture de la fiche, sans clic.
  await attendreTexte("[data-testid=contacts-doublon]", "Doublon possible");
  await attendreTexte("[data-testid=contacts-doublon]", "mêmes nom");
  await cliquer(cdp.send, "[data-testid=contacts-doublon-comparer]");
  await attendre(cdp.send, "[data-testid=contacts-doublon-fusionner]");
  const fusionInactive = await evaluate(
    cdp.send,
    `document.querySelector("[data-testid=contacts-doublon-fusionner]")?.disabled ?? true`,
  );
  if (fusionInactive) fail("la fusion est désactivée en ligne");
  await cliquer(cdp.send, "[data-testid=contacts-doublon-fusionner]");
  const debutFusion = Date.now();
  let fusion = "";
  while (Date.now() - debutFusion < 12_000) {
    fusion = String(
      (await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-doublons-message]")?.textContent ?? ""`)) ?? "",
    );
    if (fusion.includes("Fusion enregistrée") || fusion.includes("échoué")) break;
    await sleep(300);
  }
  if (!fusion.includes("Fusion enregistrée")) fail(`fusion : ${fusion.slice(0, 160)}`);
  const absorbee = (
    await sqlServeur(
      `SELECT archivee::text || '|' || COALESCE(fusionnee_dans::text, '') FROM contacts WHERE id = '${jumeauId}'`,
    )
  ).trim();
  if (absorbee !== `true|${personneId}`) fail(`fiche absorbée : ${absorbee}`);
  const tel = (
    await sqlServeur(
      `SELECT COUNT(*) FROM contact_coordonnees WHERE contact_id = '${personneId}' AND valeur = '${telJumeau}'`,
    )
  ).trim();
  if (tel !== "1") fail(`téléphone non reporté : ${tel}`);
  const deuxieme = await ui.apiJson(jeton, "POST", `/contacts/${personneId}/fusion`, {
    idempotence_cle: randomUUID(),
    absorbee_id: jumeauId,
    champs_absorbes: [],
  });
  if (deuxieme.status !== 200) fail(`deuxième fusion ${deuxieme.status} ${deuxieme.texte.slice(0, 120)}`);
  const telApres = (
    await sqlServeur(
      `SELECT COUNT(*) FROM contact_coordonnees WHERE valeur = '${telJumeau}'`,
    )
  ).trim();
  if (telApres !== "1") fail(`téléphone dupliqué : ${telApres}`);
  ok("doublon fusionné");

  await choisirFiche(societeId);
  const societeEcran = await evaluate(
    cdp.send,
    `(() => {
      const valeur = (id) => document.querySelector("[data-testid=" + JSON.stringify(id) + "]")?.value ?? "";
      const designation = document.querySelector("[data-testid=contacts-designation]")?.textContent ?? "";
      return {
        denomination: valeur("contacts-denomination-nom"),
        siren: valeur("contacts-siren"),
        tva: valeur("contacts-tva"),
        greffe: valeur("contacts-greffe"),
        activite: valeur("contacts-activite"),
        forme: Boolean(document.querySelector("[data-testid=contacts-forme]")),
        capital: Boolean(document.querySelector("[data-testid=contacts-capital]")),
        designation,
      };
    })()`,
  );
  if (!societeEcran.denomination.includes(marque)) fail(`dénomination : ${societeEcran.denomination}`);
  if (societeEcran.siren !== "100000009") fail(`SIREN : ${societeEcran.siren}`);
  if (societeEcran.tva !== "FR88100000009") fail(`TVA : ${societeEcran.tva}`);
  if (societeEcran.greffe !== "RCS de Lyon") fail(`greffe : ${societeEcran.greffe}`);
  if (societeEcran.activite !== "Metallurgie") fail(`activité : ${societeEcran.activite}`);
  if (!societeEcran.forme || !societeEcran.capital) fail("forme ou capital absent");
  {
    const designation = societeEcran.designation.replace(/[\u00a0\u202f]/g, " ");
    if (!designation.includes("100 000 009")) fail(`la désignation ne reprend pas le SIREN par groupes de trois : ${designation.slice(0, 200)}`);
    if (!designation.includes(`La société Duclos ${marque}, société à responsabilité limitée au capital de 10 000 €`)) {
      fail(`formule des sociétés : ${designation.slice(0, 200)}`);
    }
    if (!designation.includes("immatriculée au registre du commerce et des sociétés de Lyon sous le numéro 100 000 009")) {
      fail(`greffe et numéro : ${designation.slice(0, 260)}`);
    }
  }
  {
    // Le compteur de la fiche précédente disparaît dès que la lecture locale de la société aboutit.
    const debutAbsent = Date.now();
    while ((await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-onglet-factures]") !== null`)) === true) {
      if (Date.now() - debutAbsent > 8_000) fail("onglet Factures présent pour une société sans facture");
      await sleep(300);
    }
  }
  ok("fiche société");

  const sirenInvalide = await ui.apiJson(jeton, "GET", "/contacts/recherche-siren/123456789");
  if (sirenInvalide.status !== 400 || !sirenInvalide.texte.includes("SIREN invalide")) {
    fail(`SIREN invalide → ${sirenInvalide.status} ${sirenInvalide.texte.slice(0, 120)}`);
  }
  const boutonInactif = await evaluate(
    cdp.send,
    `document.querySelector("[data-testid=contacts-import-siren]")?.disabled ?? true`,
  );
  if (boutonInactif) fail("le bouton d'import est désactivé en ligne");
  await cliquer(cdp.send, "[data-testid=contacts-import-siren]");
  const importEcran = await attendreImport(cdp.send);
  if (!importEcran.manuel) fail("la saisie manuelle a disparu");
  if (!importEcran.proposition.includes("DUCLOS REGISTRE") || !importEcran.proposition.includes("capital") || !importEcran.proposition.includes("greffe")) {
    fail(`proposition : ${(importEcran.proposition || importEcran.message).slice(0, 180)}`);
  }
  ok("proposition du registre");

  await cliquer(cdp.send, "[data-testid=contacts-import-retenir-denomination]");
  const debutRetenu = Date.now();
  let retenu = "";
  while (Date.now() - debutRetenu < 5_000) {
    retenu = String(
      (await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-import-retenu]")?.textContent ?? ""`)) ?? "",
    );
    if (retenu.includes("Dénomination")) break;
    await sleep(200);
  }
  if (!retenu.includes("Dénomination")) fail(`champ non retenu : ${retenu.slice(0, 120)}`);
  await cliquer(cdp.send, "[data-testid=contacts-import-enregistrer]");
  const debutSource = Date.now();
  let source = "";
  while (Date.now() - debutSource < 15_000) {
    source = String(
      (await evaluate(
        cdp.send,
        `document.querySelector("[data-testid=contacts-import-source]")?.textContent ?? ""`,
      )) ?? "",
    ).replace(/[\u00a0\u202f]/g, " ").replace(/\u2019/g, "'");
    if (source.includes("Recherche d'entreprises")) break;
    await sleep(300);
  }
  if (!source.includes("Recherche d'entreprises")) fail(`source : ${source.slice(0, 160)}`);
  const conserve = (
    await sqlServeur(
      `SELECT nom || '|' || COALESCE(source_import, '') || '|' || COALESCE(greffe_rcs, '') || '|' || capital_centimes::text
       FROM contacts WHERE id = '${societeId}'`,
    )
  ).trim();
  if (conserve !== "DUCLOS REGISTRE|recherche-entreprises|RCS de Lyon|1000000") {
    fail(`fiche après import : ${conserve}`);
  }
  ok("champ retenu");

  const dirigeants = String(
    (await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-dirigeants]")?.textContent ?? ""`)) ?? "",
  );
  if (!dirigeants.includes("Camille") || !dirigeants.includes("Paul Renard")) {
    fail(`dirigeants : ${dirigeants.slice(0, 200)}`);
  }
  if (!dirigeants.includes("Créer une fiche") || !dirigeants.includes("Ignorer")) fail("les choix créer et ignorer manquent");
  await cliquer(cdp.send, "[data-testid=contacts-dirigeant-relier]");
  const debutLien = Date.now();
  let etatDirigeant = "";
  while (Date.now() - debutLien < 12_000) {
    etatDirigeant = String(
      (await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-dirigeants]")?.textContent ?? ""`)) ?? "",
    );
    if (etatDirigeant.includes("Relié") || etatDirigeant.includes("pas été enregistré")) break;
    await sleep(300);
  }
  if (!etatDirigeant.includes("Relié")) fail(`lien dirigeant : ${etatDirigeant.slice(0, 200)}`);
  // Le lien est écrit dans la base locale puis arrive sur le serveur par la file d'envoi (plus d'appel direct de l'écran).
  await attendreServeur(
    `SELECT COUNT(*) FROM contact_liens
     WHERE contact_source_id = '${personneId}' AND contact_cible_id = '${societeId}'
       AND type_lien = 'mandat_social' AND fonction = 'gerant'`,
    "1",
  );
  // Écart 15 : « Créer une fiche » crée la fiche ET le lien dans la même transaction locale, la fiche avant le lien.
  await evaluate(cdp.send, `window.__legalosRecette.disconnectSync()`);
  await sleep(500);
  const creer = await evaluate(cdp.send, `document.querySelectorAll("[data-testid=contacts-dirigeant-creer]").length`);
  if (creer !== 3) fail(`boutons créer : ${String(creer)}`);
  await cliquer(cdp.send, "[data-testid=contacts-dirigeant]:nth-child(3) [data-testid=contacts-dirigeant-creer]");
  const debutCreationFiche = Date.now();
  while (Date.now() - debutCreationFiche < 10_000) {
    etatDirigeant = String(
      (await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-dirigeants]")?.textContent ?? ""`)) ?? "",
    );
    if (etatDirigeant.includes("Fiche créée")) break;
    await sleep(200);
  }
  if (!etatDirigeant.includes("Fiche créée")) fail(`fiche du dirigeant : ${etatDirigeant.slice(0, 200)}`);
  const fileLocale = await sqliteLocal(
    posteId,
    `SELECT group_concat(t, ',') FROM (SELECT tx_id || ':' || json_extract(data, '$.type') AS t FROM ps_crud ORDER BY id)`,
  );
  if (!/(\d+):contacts,\1:contact_liens$/.test(fileLocale)) {
    fail(`la fiche et le lien ne sont pas dans la même transaction, la fiche d'abord : ${fileLocale}`);
  }
  await evaluate(cdp.send, `window.__legalosRecette.reconnectSync()`);
  await attendreServeur(
    `SELECT COUNT(*) FROM contacts c JOIN contact_liens l ON l.contact_source_id = c.id
     WHERE c.nom = 'Lambert' AND c.prenoms = 'Sophie' AND c.source_import = 'recherche-entreprises'
       AND l.contact_cible_id = '${societeId}'`,
    "1",
  );
  await attendreServeur(
    `SELECT COUNT(*) FROM contact_liens l JOIN contacts c ON c.id = l.contact_source_id
     WHERE c.nom = 'Lambert' AND c.prenoms = 'Sophie' AND l.contact_cible_id = '${societeId}'
       AND l.type_lien = 'mandat_social' AND l.fonction = 'directeur_general' AND NOT l.represente_societe`,
    "1",
  );
  ok("fiche du dirigeant et lien créés ensemble");
  const ignore = await evaluate(cdp.send, `document.querySelectorAll("[data-testid=contacts-dirigeant-ignorer]").length`);
  if (ignore !== 3) fail(`boutons ignorer : ${String(ignore)}`);
  await cliquer(cdp.send, "[data-testid=contacts-dirigeant]:nth-child(2) [data-testid=contacts-dirigeant-ignorer]");
  const debutIgnore = Date.now();
  while (Date.now() - debutIgnore < 5_000) {
    etatDirigeant = String(
      (await evaluate(cdp.send, `document.querySelector("[data-testid=contacts-dirigeants]")?.textContent ?? ""`)) ?? "",
    );
    if (etatDirigeant.includes("Ignoré")) break;
    await sleep(200);
  }
  if (!etatDirigeant.includes("Ignoré")) fail(`dirigeant ignoré : ${etatDirigeant.slice(0, 200)}`);
  const lien = (
    await sqlServeur(
      `SELECT COUNT(*) FROM contact_liens
       WHERE contact_source_id = '${personneId}' AND contact_cible_id = '${societeId}'
         AND type_lien = 'mandat_social' AND fonction = 'gerant'`,
    )
  ).trim();
  if (lien !== "1") fail(`lien en base : ${lien}`);
  const paul = (
    await sqlServeur(`SELECT COUNT(*) FROM contacts WHERE nom = 'Renard' AND prenoms = 'Paul'`)
  ).trim();
  if (paul !== "0") fail("Paul Renard a été créé d'office");
  ok("dirigeants");

  // ——— « Ajouter un lien » (écart 12) : écriture locale synchronisée, contrôles du poste, refus de l'API ———
  // Le registre simulé donne le même nom à toutes les sociétés des essais précédents : la cible porte un nom propre à cet essai.
  const nomSociete = `Cible ${marque}`;
  await sqlServeur(`UPDATE contacts SET nom = '${nomSociete}' WHERE id = '${societeId}'`);
  await attendreSqlite(posteId, `SELECT nom FROM contacts WHERE id = '${societeId}'`, (v) => v === nomSociete);
  async function ouvrirFormulaireLien() {
    await choisirFiche(personneId);
    await cliquer(cdp.send, "[data-testid=contacts-onglet-liens]");
    await attendre(cdp.send, "[data-testid=contacts-lien-ajouter]");
    const ouvert = await evaluate(cdp.send, `Boolean(document.querySelector("[data-testid=contacts-lien-formulaire]"))`);
    if (!ouvert) await cliquer(cdp.send, "[data-testid=contacts-lien-ajouter]");
    await attendre(cdp.send, "[data-testid=contacts-lien-formulaire]");
  }
  async function choisirAvec(recherche, id) {
    await saisir(cdp.send, "[data-testid=contacts-lien-avec]", recherche);
    await attendre(cdp.send, `[data-testid=contacts-lien-candidat][data-contact-id="${id}"]`);
    await cliquer(cdp.send, `[data-testid=contacts-lien-candidat][data-contact-id="${id}"]`);
  }
  async function enregistrerLien(attenduMessage) {
    await cliquer(cdp.send, "[data-testid=contacts-lien-enregistrer]");
    if (attenduMessage !== null) await attendreTexteDe("[data-testid=contacts-lien-message]", attenduMessage, 8_000);
  }
  await ouvrirFormulaireLien();
  // Contrôles du poste, refus lisibles, rien n'est écrit.
  await choisirAvec(`Tiers ${marque}`, tiersId);
  await enregistrerLien("Un mandat social vise une personne morale.");
  await saisir(cdp.send, "[data-testid=contacts-lien-type]", "salarie");
  await choisirAvec(nomSociete, societeId);
  await saisir(cdp.send, "[data-testid=contacts-lien-fin]", "2024-01-01");
  await enregistrerLien("Indiquez la date de début pour poser une date de fin.");
  await saisir(cdp.send, "[data-testid=contacts-lien-debut]", "2024-06-01");
  await enregistrerLien("La fin doit être postérieure au début.");
  const ecritLocalement = await sqliteLocal(
    posteId,
    `SELECT COUNT(*) FROM contact_liens WHERE contact_source_id = '${personneId}' AND type_lien = 'salarie'`,
  );
  if (ecritLocalement !== "0") fail(`un lien refusé par le poste a été écrit : ${ecritLocalement}`);
  // En ligne : écriture locale, puis arrivée sur le serveur.
  await saisir(cdp.send, "[data-testid=contacts-lien-debut]", "2021-02-01");
  await saisir(cdp.send, "[data-testid=contacts-lien-fin]", "");
  await saisir(cdp.send, "[data-testid=contacts-lien-source]", "Contrat de travail");
  await enregistrerLien(null);
  await attendreTexte("[data-testid=contacts-liens]", "Salarié de");
  await attendreSqlite(
    posteId,
    `SELECT COUNT(*) FROM contact_liens WHERE contact_source_id = '${personneId}' AND contact_cible_id = '${societeId}' AND type_lien = 'salarie'`,
    (v) => v === "1",
  );
  await attendreServeur(
    `SELECT debut::text || '|' || COALESCE(source, '') FROM contact_liens
     WHERE contact_source_id = '${personneId}' AND contact_cible_id = '${societeId}' AND type_lien = 'salarie'`,
    "2021-02-01|Contrat de travail",
  );
  ok("lien ajouté en ligne");

  // Date de fin posée sur un mandat : « Modifier ».
  async function modifierLigne(motif) {
    await cliquer(cdp.send, "[data-testid=contacts-lien-modifier]", { dans: { selecteur: "[data-testid=contacts-lien]", texte: motif } });
    await attendre(cdp.send, "[data-testid=contacts-lien-edition]");
  }
  await modifierLigne("Gérant");
  await saisir(cdp.send, "[data-testid=contacts-lien-edition-fin]", "2024-06-30");
  await cliquer(cdp.send, "[data-testid=contacts-lien-edition-enregistrer]");
  await attendreTexteDe("[data-testid=contacts-lien-edition-message]", "Indiquez la date de début pour poser une date de fin.", 8_000);
  await saisir(cdp.send, "[data-testid=contacts-lien-edition-debut]", "2019-01-01");
  await cliquer(cdp.send, "[data-testid=contacts-lien-edition-enregistrer]");
  await attendreTexte("[data-testid=contacts-liens]", "du 1er janvier 2019 au 30 juin 2024");
  await attendreServeur(
    `SELECT debut::text || '|' || fin::text FROM contact_liens
     WHERE contact_source_id = '${personneId}' AND contact_cible_id = '${societeId}' AND fonction = 'gerant'`,
    "2019-01-01|2024-06-30",
  );
  ok("date de fin posée");

  // Hors ligne : le lien s'écrit localement, puis arrive sur le serveur au retour de la synchronisation.
  await evaluate(cdp.send, `window.__legalosRecette.disconnectSync()`);
  await sleep(500);
  await ouvrirFormulaireLien();
  await saisir(cdp.send, "[data-testid=contacts-lien-type]", "expert_comptable");
  await choisirAvec(nomSociete, societeId);
  await saisir(cdp.send, "[data-testid=contacts-lien-debut]", "2022-01-01");
  await enregistrerLien(null);
  await attendreTexte("[data-testid=contacts-liens]", "Expert-comptable de");
  const horsLigneLocal = await sqliteLocal(
    posteId,
    `SELECT COUNT(*) FROM contact_liens WHERE contact_source_id = '${personneId}' AND type_lien = 'expert_comptable'`,
  );
  const fileHorsLigne = await sqliteLocal(posteId, `SELECT COUNT(*) FROM ps_crud`);
  const serveurAvant = (
    await sqlServeur(`SELECT COUNT(*) FROM contact_liens WHERE contact_source_id = '${personneId}' AND type_lien = 'expert_comptable'`)
  ).trim();
  if (horsLigneLocal !== "1" || Number(fileHorsLigne) < 1 || serveurAvant !== "0") {
    fail(`lien hors ligne : local ${horsLigneLocal}, file ${fileHorsLigne}, serveur ${serveurAvant}`);
  }
  await evaluate(cdp.send, `window.__legalosRecette.reconnectSync()`);
  await attendreServeur(
    `SELECT COUNT(*) FROM contact_liens WHERE contact_source_id = '${personneId}' AND type_lien = 'expert_comptable'`,
    "1",
  );
  ok("lien ajouté hors ligne");

  // Refus de l'API lisible : le poste ignore un mandat posé entre-temps sur le serveur, l'API le refuse à l'envoi.
  await evaluate(cdp.send, `window.__legalosRecette.disconnectSync()`);
  await sleep(500);
  await sqlServeur(
    `INSERT INTO contact_liens (id, cabinet_id, contact_source_id, contact_cible_id, type_lien, fonction, represente_societe, debut, revision)
     SELECT '${randomUUID()}', cabinet_id, '${tiersId}', '${societeId}', 'mandat_social', 'directeur_general_delegue', TRUE, '2020-01-01', 1
     FROM contacts WHERE id = '${societeId}'`,
  );
  await ouvrirFormulaireLien();
  await saisir(cdp.send, "[data-testid=contacts-lien-fonction]", "directeur_general_delegue");
  await choisirAvec(nomSociete, societeId);
  await saisir(cdp.send, "[data-testid=contacts-lien-debut]", "2023-01-01");
  await cliquer(cdp.send, "[data-testid=contacts-lien-represente]");
  await enregistrerLien(null);
  await attendreSqlite(
    posteId,
    `SELECT COUNT(*) FROM contact_liens WHERE contact_source_id = '${personneId}' AND fonction = 'directeur_general_delegue'`,
    (v) => v === "1",
  );
  await evaluate(cdp.send, `window.__legalosRecette.reconnectSync()`);
  await attendreSqlite(
    posteId,
    // Lecture en ASCII : la sortie de python n'est pas en UTF-8 ; le texte complet est vérifié dans l'écran, plus bas.
    `SELECT COUNT(*) FROM refus_sync WHERE table_cible = 'contact_liens' AND message LIKE 'Un mandat en cours repr%'`,
    (v) => Number(v) >= 1,
  );
  await ouvrirMenuCompte("menu-reglages");
  await attendre(cdp.send, "[data-testid=refus-sync]");
  await attendreTexteDe("[data-testid=refus-sync]", "Un mandat en cours représente déjà la société pour cette fonction");
  await attendreServeur(
    `SELECT COUNT(*) FROM contact_liens WHERE contact_source_id = '${personneId}' AND fonction = 'directeur_general_delegue'`,
    "0",
    10_000,
  );
  await cliquer(cdp.send, "[data-testid=nav-contacts]");
  // L'écran Contacts se remonte après Réglages : la liste se relit dans la base locale avant la suite.
  await attendre(cdp.send, `[data-testid=contacts-ligne][data-contact-id="${coupeId}"]`);
  ok("refus de l'API lisible");

  await choisirFiche(coupeId);
  await attendre(cdp.send, "[data-testid=contacts-import-siren]");
  await cliquer(cdp.send, "[data-testid=contacts-import-siren]");
  const coupeEcran = await attendreImport(cdp.send);
  if (!coupeEcran.manuel) fail("la saisie manuelle a disparu quand le registre est coupé");
  if (!coupeEcran.message.includes("indisponible")) fail(`registre coupé : ${coupeEcran.message.slice(0, 160)}`);
  ok("registre coupé");

  await attendre(cdp.send, "[data-testid=contacts-supprimer]");
  await cliquer(cdp.send, "[data-testid=contacts-supprimer]");
  const debutSeul = Date.now();
  let seulPresent = true;
  while (Date.now() - debutSeul < 12_000) {
    seulPresent = Boolean(
      await evaluate(
        cdp.send,
        `Boolean(document.querySelector("[data-testid=contacts-ligne][data-contact-id='${coupeId}']"))`,
      ),
    );
    if (!seulPresent) break;
    await sleep(300);
  }
  if (seulPresent) fail("le contact jamais lié est encore dans la liste");
  const seulReste = (await sqlServeur(`SELECT COUNT(*) FROM contacts WHERE id = '${coupeId}'`)).trim();
  if (seulReste !== "0") fail(`contact jamais lié encore en base : ${seulReste}`);
  const journalSuppression = (
    await sqlServeur(
      `SELECT COUNT(*) FROM journal_modifications WHERE enregistrement_id = '${coupeId}' AND champ = 'suppression'`,
    )
  ).trim();
  if (journalSuppression === "0") fail("la suppression n'est pas journalisée");
  ok("contact jamais lié supprimé");

  await choisirFiche(societeId);
  await attendre(cdp.send, "[data-testid=contacts-archiver]");
  await cliquer(cdp.send, "[data-testid=contacts-archiver]");
  const debutArchive = Date.now();
  let archive = "";
  while (Date.now() - debutArchive < 12_000) {
    archive = String(
      (await evaluate(
        cdp.send,
        `document.querySelector("[data-testid=contacts-ligne][data-contact-id='${societeId}']")?.textContent ?? ""`,
      )) ?? "",
    );
    if (archive.includes("Archivé")) break;
    await sleep(300);
  }
  if (!archive.includes("Archivé")) fail(`contact lié : ${archive.slice(0, 160)}`);
  const societeReste = (
    await sqlServeur(`SELECT archivee::text FROM contacts WHERE id = '${societeId}'`)
  ).trim();
  if (societeReste !== "true") fail(`fiche liée : ${societeReste}`);
  const journalArchive = (
    await sqlServeur(
      `SELECT COUNT(*) FROM journal_modifications WHERE enregistrement_id = '${societeId}' AND champ = 'archive'`,
    )
  ).trim();
  if (journalArchive === "0") fail("l'archivage n'est pas journalisé");
  ok("contact lié archivé");

  await mesurerRecherche();

  await cliquer(cdp.send, "[data-testid=nav-dossiers]", { delaiMs: 30_000 });
  await attendre(cdp.send, "[data-testid=ecran-dossiers]");
  await ui.ouvrirPalette(cdp.send);
  await attendre(cdp.send, "[data-testid=palette-contacts]");
  await cliquer(cdp.send, "[data-testid=palette-contacts]");
  await attendre(cdp.send, "[data-testid=ecran-contacts]");
  ok("palette");
  ok("OK");
} catch (err) {
  if (app) console.error(app.logTail?.() ?? "");
  if (!(err instanceof Error) || !String(err.message).includes("FAIL")) {
    fail(err instanceof Error ? err.message : String(err));
  }
  process.exitCode = 1;
} finally {
  try {
    await supprimerContactsMesure();
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exitCode = 1;
  }
  if (app) await stopApp(app);
  if (registre) registre.close();
  relancerApi();
  fermer();
}
