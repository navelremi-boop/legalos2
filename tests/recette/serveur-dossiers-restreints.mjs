#!/usr/bin/env node
/**
 * Dossiers restreints (consigne de l'architecte du 27/12/2026, point E) : API et Postgres réels, puis l'application.
 *
 * 1. API : lire, ajouter, retirer un membre, restreindre, rouvrir ; un administrateur non membre reçoit le 404 d'un dossier
 *    inconnu ; le dernier membre actif reste ; désactiver le seul membre d'un dossier exige un successeur, qui reçoit
 *    l'accès, et l'administrateur n'apprend que le nombre de dossiers.
 * 2. Poste d'un collaborateur : l'ajout fait descendre le dossier et tout ce qu'il contient ; le retrait l'efface de la
 *    base locale, de ses fichiers, du cache des documents, de la recherche et de l'écran, le poste étant allumé, hors ligne
 *    puis éteint au moment du retrait. Une modification faite hors ligne avant le retrait est refusée et consignée, sans
 *    bloquer la file, jamais appliquée. Un document que l'instance ne connaît plus, dans un dossier encore ouvert, reste.
 * 3. Poste d'un membre resté : rien n'a disparu.
 *
 * Usage : node tests/recette/serveur-dossiers-restreints.mjs [--build] [--api]
 * `--api` : première partie seule. Données fictives ; ne journalise aucun secret.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUGGESTION_SQL } from "../../apps/poste/src/messagerie/classement.ts";
import { attendrePage, cliquer } from "./lib/cliquer.mjs";
import { creerCollaborateur } from "./lib/compte-invite.mjs";
import { accessToken, demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { lieuxPoste, repertoireDonnees } from "./lib/effacer-poste.mjs";
import { creerSession, sleep, sqliteLocal, sqlServeur } from "./lib/poste-session.mjs";
import { creerRelais } from "./lib/relais-instance.mjs";
import { norm } from "./lib/ui-mails.mjs";

const ETIQUETTE = "serveur-dossiers-restreints";
const session = creerSession(ETIQUETTE);
const { api, instanceUrl, marque, fail, ok, evaluate } = session;
/** Présent dans tout ce que le dossier restreint contient, et nulle part ailleurs. */
const SECRET = `Zq${marque}confidentiel`;
/** Ce que l'utilisateur tape pour retrouver le dossier et son courrier. */
const CHERCHE = `Kw${marque}`;
/** Dossiers de la première partie : le collaborateur reste membre de certains. */
const NOM_API = `Affaire${marque}`;
const INCONNU = "Dossier introuvable";
/** Messages posés dans la boîte de classement du cabinet : retirés à la fin. */
const courriers = [];

const demander = (jeton, methode, chemin, corps) => session.apiJson(jeton, methode, chemin, corps);
async function exiger(jeton, methode, chemin, corps, statut = 200) {
  const r = await demander(jeton, methode, chemin, corps);
  if (r.status !== statut) fail(`${methode} ${chemin.replace(/[0-9a-f-]{36}/gu, "{id}")} → ${String(r.status)} au lieu de ${String(statut)} : ${r.texte.slice(0, 200)}`);
  return r.json;
}
function verifier(quoi, vrai) {
  if (!vrai) fail(quoi);
}
const membresDe = (reponse) => reponse.membres.map((m) => m.utilisateur_id).sort();
const memes = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const cle = (suffixe) => `restreints-${marque}-${suffixe}`;

async function creerDossier(jeton, nom, restreint) {
  const id = randomUUID();
  await exiger(jeton, "POST", "/dossiers", {
    id,
    idempotence_cle: cle(id),
    nom,
    chemise: "kraft",
    juridiction: "Tribunal judiciaire de Lyon",
    numero_rg: `26/${marque}`,
    restreint,
  });
  return id;
}

const connecter = ({ email, password, secret }) => accessToken(api, { email, password, totpSecret: secret, nomAppareil: ETIQUETTE });

// ——— 1. API ———

async function eprouverApi(admin, membre, autre) {
  const id = await creerDossier(membre.jeton, `${NOM_API} partagée`, true);
  const membres = `/dossiers/${id}/membres`;

  // Administrateur et collaborateur non membres : le refus d'un dossier inconnu, sur chaque route.
  for (const { jeton, qui } of [{ jeton: admin.jeton, qui: "administrateur" }, { jeton: autre.jeton, qui: "collaborateur" }]) {
    for (const [methode, suite, corps] of [
      ["GET", "membres"],
      ["PUT", `membres/${autre.id}`],
      ["DELETE", `membres/${membre.id}`],
      ["POST", "restreindre", {}],
      ["POST", "rouvrir"],
    ]) {
      const vu = await demander(jeton, methode, `/dossiers/${id}/${suite}`, corps);
      const inconnu = await demander(jeton, methode, `/dossiers/${randomUUID()}/${suite}`, corps);
      verifier(`${qui}, ${methode} ${suite.slice(0, 8)} : ${String(vu.status)} ${vu.texte}`, vu.status === 404 && vu.texte === inconnu.texte && vu.json.message === INCONNU);
    }
  }
  verifier("la liste ne contient que l'auteur", memes(membresDe(await exiger(membre.jeton, "GET", membres)), [membre.id]));
  ok("API : non-membres, administrateur compris, reçoivent le 404 d'un dossier inconnu sur les cinq routes");

  verifier("membre ajouté", memes(membresDe(await exiger(membre.jeton, "PUT", `${membres}/${autre.id}`)), [membre.id, autre.id]));
  await exiger(autre.jeton, "GET", membres);
  await exiger(membre.jeton, "PUT", `${membres}/${randomUUID()}`, undefined, 400);
  await exiger(autre.jeton, "DELETE", `${membres}/${membre.id}`, undefined, 204);
  await exiger(membre.jeton, "GET", membres, undefined, 404);
  await exiger(autre.jeton, "DELETE", `${membres}/${autre.id}`, undefined, 409);
  ok("API : un membre en ajoute un autre et se fait retirer par lui ; le dernier membre actif ne se retire pas");

  await exiger(autre.jeton, "POST", `/dossiers/${id}/rouvrir`);
  await exiger(admin.jeton, "GET", membres);
  const ferme = await exiger(autre.jeton, "POST", `/dossiers/${id}/restreindre`, { membres: [membre.id] });
  verifier("restreint à l'auteur et à la liste", ferme.restreint === true && memes(membresDe(ferme), [membre.id, autre.id]));
  await exiger(admin.jeton, "GET", membres, undefined, 404);
  ok("API : rouvert, le dossier se lit de tout le cabinet ; restreint de nouveau, de l'auteur et de sa liste seulement");
}

/** Rend le dossier transmis. */
async function eprouverSuccession(admin, successeur) {
  const partant = await creerCollaborateur(api, admin.jeton);
  const jeton = await connecter(partant);
  const id = await creerDossier(jeton, `${NOM_API} transmise`, true);
  await creerDossier(jeton, `${NOM_API} transmise aussi`, true);
  const desactiver = `/utilisateurs/${partant.id}/desactiver`;
  const refus = await demander(admin.jeton, "POST", desactiver);
  verifier(`successeur demandé : ${refus.texte}`, refus.status === 409 && refus.json.code === "successeur_requis" && refus.json.message.includes(" 2 dossiers restreints"));
  verifier("le refus ne nomme aucun dossier", !refus.texte.includes(NOM_API) && !refus.texte.includes(id));
  await exiger(jeton, "GET", `/dossiers/${id}/membres`);
  const fait = await demander(admin.jeton, "POST", desactiver, { successeur_id: successeur.id });
  verifier(`désactivation : ${String(fait.status)}`, fait.status === 200 && fait.json.etat === "desactive" && !fait.texte.includes(id));
  verifier("le successeur est membre", membresDe(await exiger(successeur.jeton, "GET", `/dossiers/${id}/membres`)).includes(successeur.id));
  await exiger(admin.jeton, "GET", `/dossiers/${id}/membres`, undefined, 404);
  ok("API : désactiver le seul membre de deux dossiers exige un successeur, qui en reçoit l'accès ; l'administrateur n'en a que le nombre");
  return id;
}

// ——— 2. Contenu du dossier ———

async function deposer(jeton, dossier, nom, texte) {
  const contenu = Buffer.from(texte);
  const empreinte = createHash("sha256").update(contenu).digest("hex");
  const document = randomUUID();
  const depot = await exiger(jeton, "POST", "/documents", { id: document, dossier_id: dossier, nom, idempotence_cle: cle(document) });
  const depose = await fetch(depot.url, { method: "PUT", body: contenu, headers: depot.entetes });
  verifier(`dépôt de la pièce : ${String(depose.status)}`, depose.ok);
  await exiger(jeton, "POST", `/documents/${document}/versions/1/sceller`, { empreinte, idempotence_cle: cle(`sceau-${document}`) });
  return document;
}

/** Une ligne au moins par table qui suit les droits du dossier. Rend les identifiants utiles. */
async function peupler(jeton, dossier, lie) {
  const poster = async (chemin, corps) => {
    const id = randomUUID();
    await exiger(jeton, "POST", chemin, { id, idempotence_cle: cle(id), ...corps });
    return id;
  };
  const dans = (suite) => `/dossiers/${dossier}/${suite}`;
  const contact = await poster("/contacts", { nature: "physique", nom: `Fiche ${marque}`, type_client: "particulier" });
  const [qualite, typeDiligence] = (
    await sqlServeur(
      `SELECT (SELECT id FROM qualites WHERE cabinet_id = d.cabinet_id AND code = 'adversaire') || ' ' ||
              (SELECT id FROM types_diligence WHERE cabinet_id = d.cabinet_id AND code = 'forfait') FROM dossiers d WHERE d.id = '${dossier}'`,
    )
  ).split(" ");
  const partie = await poster(dans("parties"), { role: "client", nom: `${SECRET} partie`, contact_id: contact });
  await exiger(jeton, "PATCH", `/parties/${partie}`, { base_revision: 1, idempotence_cle: cle("journal"), nom: `${SECRET} partie renommée` });
  await poster(dans("intervenants"), { contact_id: contact, qualite_id: qualite });
  await poster(dans("instances"), { ordre: 1, degre: "premiere_instance", numero_rg: `${SECRET} rg` });
  await poster(dans("agenda"), { type_element: "tache", titre: `${SECRET} échéance`, debut: "2027-02-01T09:00:00Z" });
  await poster(dans("liens"), { lie_a_id: lie });
  // Dans l'autre sens, le lien entre au journal du dossier ouvert.
  await poster(`/dossiers/${lie}/liens`, { lie_a_id: dossier });
  await poster("/repertoires", { dossier_id: dossier, nom: `${SECRET} sous-chemise` });
  const document = await deposer(jeton, dossier, `${SECRET}.txt`, `${SECRET} contenu de la pièce\n`);
  const intercalaire = await poster(dans("intercalaires"), { nom: `${SECRET} intercalaire` });
  await poster(`/intercalaires/${intercalaire}/elements`, { type_element: "piece", element_id: document });
  const temps = await poster("/temps", { dossier_id: dossier, minutes: 30, libelle: `${SECRET} temps`, taux_centimes_heure: 20_000 });
  await poster("/brouillons-facture", { dossier_id: dossier, temps_id: temps, libelle: `${SECRET} brouillon`, ht_centimes: 10_000, taux_centimes_heure: 20_000 });
  await poster("/taux-horaires", { dossier_id: dossier, centimes_par_heure: 20_000 });
  await poster("/conventions", { dossier_id: dossier, statut: "brouillon", mode: "forfait" });
  const diligence = await poster("/diligences", {
    dossier_id: dossier,
    date_diligence: "2026-12-01",
    type_id: typeDiligence,
    quantite_milli: 1_000,
    prix_unitaire_centimes: 10_000,
    description: `${SECRET} diligence`,
  });
  // Facture validée et courrier classé : posés en base, leur chemin complet a ses propres recettes.
  const facture = await poster("/factures", {
    dossier_id: dossier,
    type_client: "particulier",
    lignes: [{ libelle: `${SECRET} honoraires`, nature: "honoraires", montant_ht_centimes: 12_300 }],
  });
  const message = randomUUID();
  const suggere = randomUUID();
  await sqlServeur(`
    UPDATE factures SET statut = 'validee', numero = (SELECT COALESCE(MAX(numero), 0) + 1 FROM factures f WHERE f.cabinet_id = factures.cabinet_id),
           objet = '${SECRET} objet', date_emission = CURRENT_DATE, date_echeance = CURRENT_DATE WHERE id = '${facture}';
    INSERT INTO facture_encaissements (id, facture_id, montant_centimes, cle_idempotence) VALUES ('${randomUUID()}', '${facture}', 100, '${cle("encaissement")}');
    INSERT INTO envois_plateforme (cle_idempotence, facture_id, identifiant_pa) VALUES ('${cle("depot")}', '${facture}', '${SECRET}');
    INSERT INTO comptes_mail (id, cabinet_id, type_compte, adresse, secret_ref)
      SELECT '${randomUUID()}', cabinet_id, 'classement', 'classement@cabinet.example', 'essai' FROM dossiers WHERE id = '${dossier}' ON CONFLICT DO NOTHING;
    INSERT INTO messages (id, cabinet_id, compte_id, dossier_id, suggestion_dossier_id, message_id, uid_validity, uid, objet, expediteur, etat_classement)
      SELECT v.id::uuid, d.cabinet_id, c.id, CASE WHEN v.etat = 'classe' THEN d.id END, CASE WHEN v.etat = 'suggestion' THEN d.id END,
             '<' || v.id || '@example.test>', ${marque}, v.uid, v.objet, 'greffe@example.test', v.etat
      FROM dossiers d JOIN comptes_mail c ON c.cabinet_id = d.cabinet_id AND c.type_compte = 'classement', (VALUES ('${message}', 1, '${SECRET} courrier ${CHERCHE}', 'classe'), ('${suggere}', 2, 'À classer ${marque}', 'suggestion')) AS v(id, uid, objet, etat)
      WHERE d.id = '${dossier}';
    INSERT INTO contenus_messages (message_id_ref, cabinet_id, html_nettoye, texte_brut) SELECT id, cabinet_id, '', '${SECRET} corps du courrier' FROM messages WHERE id = '${message}';`);
  courriers.push(message, suggere);
  return { document, diligence, facture, message, suggere };
}


/** Table locale et condition : la même des deux côtés. */
const TABLES = [
  ["dossiers", "id"],
  ...[
    "parties", "dossier_intervenants", "dossier_instances", "agenda_elements", "repertoires", "documents", "document_versions",
    "intercalaires_personnalises", "intercalaire_elements", "temps_saisis", "brouillons_facture", "taux_horaires", "conventions_honoraires",
    "diligences", "factures", "messages", "journal_modifications",
  ].map((table) => [table, "dossier_id"]),
  ["facture_encaissements", "facture"],
  ["envois_plateforme", "facture"],
  ["dossier_liens", "lien"],
  ["suggestions_restreintes", "suggestion"],
];

function requeteComptes(dossier, facture, serveur) {
  const parties = TABLES.map(([table, par]) => {
    if (par === "facture") return `(SELECT COUNT(*) FROM ${table} WHERE facture_id = '${facture}')`;
    if (par === "lien") return `(SELECT COUNT(*) FROM ${table} WHERE dossier_id = '${dossier}' OR lie_a_id = '${dossier}')`;
    if (par === "suggestion") return serveur ? `(SELECT COUNT(*) FROM messages WHERE suggestion_dossier_id = '${dossier}')` : `(SELECT COUNT(*) FROM ${table} WHERE dossier_id = '${dossier}')`;
    return `(SELECT COUNT(*) FROM ${table} WHERE ${par} = '${dossier}')`;
  });
  return `SELECT ${parties.join(" || ',' || ")}`;
}
const lireComptes = (texte) => Object.fromEntries(texte.split(",").map((n, i) => [TABLES[i][0], Number(n)]));

async function attendre(quoi, lire, delaiMs = 120_000) {
  const debut = Date.now();
  let vu;
  while (Date.now() - debut < delaiMs) {
    vu = await lire().catch((err) => ({ erreur: String(err.message ?? err).slice(0, 200) }));
    if (vu?.fait === true) return (Date.now() - debut) / 1_000;
    await sleep(200);
  }
  fail(`${quoi} : délai de ${String(delaiMs / 1_000)} s dépassé ${JSON.stringify(vu ?? null).slice(0, 600)}`);
  return 0;
}

const locaux = async (poste, jeu) => lireComptes(await sqliteLocal(poste, requeteComptes(jeu.dossier, jeu.facture, false)));
const descendu = (poste, jeu) => async () => {
  const vus = await locaux(poste, jeu);
  const ecarts = Object.fromEntries(Object.entries(jeu.attendus).filter(([table, n]) => vus[table] !== n).map(([table, n]) => [table, `${String(vus[table])}/${String(n)}`]));
  return { fait: Object.keys(ecarts).length === 0, ecarts };
};
const efface = (poste, jeu) => async () => {
  const restes = Object.fromEntries(Object.entries(await locaux(poste, jeu)).filter(([, n]) => n > 0));
  return { fait: Object.keys(restes).length === 0, restes };
};

/** Tables de la base locale, tables internes de PowerSync comprises, où `texte` figure encore. */
function tablesContenant(poste, texte) {
  const script = `
import sqlite3,sys
c=sqlite3.connect(sys.argv[1]); r=[]
for (t,) in c.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall():
    colonnes=[l[1] for l in c.execute('PRAGMA table_info("%s")'%t)]
    ou=' OR '.join('CAST("%s" AS TEXT) LIKE ?1'%k for k in colonnes)
    if colonnes and c.execute('SELECT COUNT(*) FROM "%s" WHERE %s'%(t,ou),('%'+sys.argv[2]+'%',)).fetchone()[0]: r.append(t)
print(','.join(r))`;
  const r = spawnSync("python", ["-c", script, lieuxPoste(poste).base, texte], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) fail(`lecture des tables locales : ${r.stderr.slice(-200)}`);
  return r.stdout.trim().split(",").filter(Boolean);
}

/** Fichiers du poste dont le nom ou le contenu porte `SECRET` ou `CHERCHE` : base et son journal, cache, profil de la WebView. */
function fichiersContenant(poste) {
  const lieux = lieuxPoste(poste);
  const trouves = [];
  const examiner = (chemin) => {
    if (!existsSync(chemin)) return;
    if (chemin.includes(SECRET)) trouves.push(chemin);
    else if (statSync(chemin).isDirectory()) for (const nom of readdirSync(chemin)) examiner(join(chemin, nom));
    else {
      try {
        const octets = readFileSync(chemin);
        if (octets.includes(SECRET) || octets.includes(CHERCHE)) trouves.push(chemin);
      } catch {
        /* fichier tenu par la WebView */
      }
    }
  };
  for (const chemin of [lieux.base, lieux.wal, lieux.documents, lieux.references, join(repertoireDonnees(), "journal-erreurs"), join(tmpdir(), `legalos-webview-${ETIQUETTE}-${poste}-${marque}`)]) {
    examiner(chemin);
  }
  return trouves.map((chemin) => chemin.replaceAll(SECRET, "SECRET").split(/[/\\]/u).slice(-2).join("/"));
}

/**
 * Identifiant du dossier admis après le retrait, jamais son contenu : le brouillon de message du collaborateur, qui est à
 * lui, et ses propres écritures (révision vue, refus consigné).
 */
const IDENTIFIANT_ADMIS = ["ps_data__brouillons_message", "ps_oplog", "revision_edition", "ps_data_local__refus_sync"];

async function verifierAucuneTrace(poste, jeu, quand) {
  const contenu = tablesContenant(poste, SECRET);
  const identifiant = tablesContenant(poste, jeu.dossier).filter((table) => !IDENTIFIANT_ADMIS.includes(table));
  verifier(`${quand} : contenu encore dans ${contenu.join(", ")}`, contenu.length === 0);
  verifier(`${quand} : dossier encore nommé dans ${identifiant.join(", ")}`, identifiant.length === 0);
  let fichiers = [];
  await attendre(`${quand} : octets du dossier dans les fichiers du poste`, () => {
    fichiers = fichiersContenant(poste);
    return Promise.resolve({ fait: fichiers.length === 0, fichiers });
  }, 30_000);
}

// ——— 3. Postes ———

const hook = (send, expression) => evaluate(send, `window.__legalosRecette.${expression}`);
const POSTE_B = { id: "restreintsb", port: 9391 };
const POSTE_A = { id: "restreintsa", port: 9392 };

async function dansLePoste(poste, compte, instance, faire) {
  const { child, page } = await session.ouvrirPoste(poste.id, poste.port, { ...compte, nomAppareil: `Restreints ${marque}`, instance });
  try {
    return await faire(page.send);
  } finally {
    page.ws.close();
    await session.stopApp(child);
  }
}

/** Ouvre la pièce comme l'utilisateur ; le programme du système n'est pas lancé. Rend le fichier du cache. */
async function mettreEnCache(send, document, texte = SECRET) {
  const chemin = await hook(send, `ouvrirDocument(${JSON.stringify(document)})`);
  verifier("la pièce est dans le cache", existsSync(chemin) && readFileSync(chemin, "utf8").includes(texte));
  return chemin;
}
const cacheVide = (chemin) => () => Promise.resolve({ fait: !existsSync(chemin) });

/** Réponses de la recherche des mails et de la palette qui portent `SECRET`. */
async function chercher(send) {
  await cliquer(send, "[data-testid=nav-mails]");
  await attendrePage(send, "recherche des mails absente", `Boolean(document.getElementById("recherche-mails"))`);
  await session.setField(send, "recherche-mails", CHERCHE);
  await sleep(1_500);
  const mails = Number(await evaluate(send, `document.querySelectorAll("[data-testid=recherche-mail-hit]").length`));
  await session.setField(send, "recherche-mails", "");
  await session.ouvrirPalette(send);
  await session.setField(send, "palette-recherche", CHERCHE);
  await sleep(1_000);
  const palette = Number(await evaluate(send, `document.querySelectorAll("[data-testid=palette-resultat]").length`));
  await session.fermerPanneau(send);
  return { mails, palette };
}

const attendreAnnonce = (send, texte) =>
  attendre(`annonce « ${texte} »`, async () => ({
    fait: norm(await evaluate(send, `document.querySelector("[data-testid=annonces-poste]")?.textContent ?? ""`)).includes(texte),
  }), 10_000);

const secondes = (n) => `${n.toFixed(1).replace(".", ",")} s`;

async function posteAllume(send, jeu, { proprietaire, collab, transmis, ouvert }) {
  const b = POSTE_B.id;
  await attendre("dossier transmis par la succession", async () => ({ fait: (await sqliteLocal(b, `SELECT COUNT(*) FROM dossiers WHERE id = '${transmis}'`)) === "1" }));
  verifier("témoin : rien du dossier restreint avant l'ajout", (await efface(b, jeu)()).fait);
  verifier(
    "le mail à classer est là, sans le dossier suggéré",
    (await sqliteLocal(b, `SELECT etat_classement || '|' || IFNULL(suggestion_dossier_id, 'tu') FROM messages WHERE id = '${jeu.suggere}'`)) === "a_classer|tu",
  );
  verifier("rien du dossier fermé dans la base du non-membre", tablesContenant(b, jeu.dossier).length === 0);

  await exiger(proprietaire.jeton, "PUT", `/dossiers/${jeu.dossier}/membres/${collab.id}`);
  const ajout = await attendre("descente du dossier", descendu(b, jeu));
  ok(`poste allumé : ajouté, le dossier descend en ${secondes(ajout)} (${Object.entries(jeu.attendus).map(([t, n]) => `${t} ${String(n)}`).join(", ")})`);

  const suggestion = await hook(send, `lireSqlite(${JSON.stringify(`SELECT ${SUGGESTION_SQL} FROM messages WHERE id = '${jeu.suggere}'`)})`);
  verifier("le membre retrouve le dossier suggéré", suggestion?.[0]?.suggestion_dossier_id === jeu.dossier);
  await exiger(collab.jeton, "PUT", `/messagerie/brouillons/${randomUUID()}`, { dossier_id: jeu.dossier, a: ["client@example.test"], objet: `Brouillon à moi ${marque}`, corps: "Essai" });
  const trouve = await chercher(send);
  verifier(`témoin : la recherche trouve le mail et le dossier (${JSON.stringify(trouve)})`, trouve.mails === 1 && trouve.palette >= 1);
  const chemin = await mettreEnCache(send, jeu.document);
  await session.ouvrirDossier(send, jeu.dossier);

  await exiger(proprietaire.jeton, "DELETE", `/dossiers/${jeu.dossier}/membres/${collab.id}`, undefined, 204);
  const retrait = await attendre("effacement du dossier", efface(b, jeu));
  const fichier = retrait + (await attendre("effacement de la pièce du cache", cacheVide(chemin), 30_000));
  await attendrePage(send, "l'onglet du dossier retiré reste ouvert", `document.querySelector("[data-testid=ecran-dossier], [data-testid=ecran-dossier-chargement]") === null`, 15_000);
  await attendreAnnonce(send, "n'est plus accessible sur ce poste");
  const apres = await chercher(send);
  verifier(`la recherche ne trouve plus rien (${JSON.stringify(apres)})`, apres.mails === 0 && apres.palette === 0);
  // L'annonce nomme le dossier tant qu'elle n'est pas fermée : elle n'est qu'en mémoire.
  await verifierAucuneTrace(b, jeu, "poste allumé");
  verifier("le brouillon du collaborateur reste le sien", (await sqliteLocal(b, `SELECT COUNT(*) FROM brouillons_message WHERE dossier_id = '${jeu.dossier}'`)) === "1");
  ok(`poste allumé : retiré, le dossier quitte la base en ${secondes(retrait)} et le cache en ${secondes(fichier)} ; ni recherche, ni écran, ni octet dans les fichiers`);

  // Un dossier ouvert qu'un confrère restreint sans moi, puis rouvre.
  const present = async (attendu) => ({ fait: (await sqliteLocal(b, `SELECT COUNT(*) FROM dossiers WHERE id = '${ouvert}'`)) === attendu });
  verifier("témoin : le dossier ouvert est là", (await present("1")).fait);
  await exiger(proprietaire.jeton, "POST", `/dossiers/${ouvert}/restreindre`, {});
  const restriction = await attendre("dossier restreint sans le collaborateur", () => present("0"));
  await exiger(proprietaire.jeton, "POST", `/dossiers/${ouvert}/rouvrir`);
  const ouverture = await attendre("dossier rouvert", () => present("1"));
  ok(`poste allumé : un dossier ouvert puis restreint s'efface en ${secondes(restriction)}, rouvert il revient en ${secondes(ouverture)}`);
}

/** L'instance est restaurée d'une sauvegarde d'avant le dépôt : elle a le dossier, plus le document. */
async function instanceRestauree(send, { proprietaire, ouvert }) {
  const b = POSTE_B.id;
  const texte = `Note du jour ${marque}`;
  const document = await deposer(proprietaire.jeton, ouvert, `Note ${marque}.txt`, texte);
  const present = async (attendu) => ({ fait: (await sqliteLocal(b, `SELECT COUNT(*) FROM documents WHERE id = '${document}'`)) === attendu });
  await attendre("descente de la note", () => present("1"));
  const chemin = await mettreEnCache(send, document, texte);
  // La base refuse cette suppression à l'API : une restauration ne passe pas par ses déclencheurs.
  await sqlServeur(`SET session_replication_role = replica; DELETE FROM document_versions_en_cours WHERE document_id = '${document}'; DELETE FROM document_versions WHERE document_id = '${document}'; DELETE FROM documents WHERE id = '${document}'`);
  await attendre("la note quitte la base", () => present("0"));
  await attendreAnnonce(send, "Le serveur du cabinet ne connaît plus");
  await sleep(5_000);
  verifier("le fichier reste sur le poste", existsSync(chemin) && readFileSync(chemin, "utf8") === texte);
  verifier("une seule consignation", (await sqliteLocal(b, `SELECT group_concat(operation) FROM refus_sync WHERE enregistrement_id = '${document}'`)) === "INCONNU");
  ok("poste allumé : un document que l'instance ne connaît plus, dans un dossier encore ouvert, reste sur le poste, et c'est dit");
}

async function posteHorsLigne(send, jeu, relais, { proprietaire, collab, ouvert }) {
  const b = POSTE_B.id;
  await exiger(proprietaire.jeton, "PUT", `/dossiers/${jeu.dossier}/membres/${collab.id}`);
  await attendre("descente du dossier", descendu(b, jeu));
  const chemin = await mettreEnCache(send, jeu.document);
  const avant = await sqlServeur(etatServeur(jeu));

  relais.passer("coupe");
  await sleep(1_000);
  appendFileSync(chemin, `${SECRET} ajout hors ligne\n`);
  await hook(send, `patchChampSeul("diligences", ${JSON.stringify(jeu.diligence)}, "${SECRET} hors ligne")`);
  await hook(send, `patchChamp("dossiers", ${JSON.stringify(jeu.dossier)}, "juridiction", "${SECRET} hors ligne")`);
  const sousChemise = randomUUID();
  await hook(
    send,
    `injecterCrud(${JSON.stringify({ op: "PUT", table: "repertoires", id: sousChemise, data: { dossier_id: jeu.dossier, nom: `${SECRET} hors ligne`, ordre: 9 } })})`,
  );
  // En dernier : elle ne part que si les refus n'ont pas bloqué la file.
  await hook(send, `patchChamp("dossiers", ${JSON.stringify(ouvert)}, "juridiction", "Témoin hors ligne")`);
  verifier("quatre écritures en file", (await sqliteLocal(b, "SELECT COUNT(*) FROM ps_crud")) === "4");

  await exiger(proprietaire.jeton, "DELETE", `/dossiers/${jeu.dossier}/membres/${collab.id}`, undefined, 204);
  await sleep(3_000);
  verifier("tant qu'il est hors ligne, le poste ne peut rien apprendre du retrait", (await sqliteLocal(b, `SELECT COUNT(*) FROM dossiers WHERE id = '${jeu.dossier}'`)) === "1");

  relais.passer("normal");
  const retrait = await attendre("effacement du dossier au retour du réseau", efface(b, jeu));
  const fichier = retrait + (await attendre("effacement de la pièce modifiée", cacheVide(chemin), 90_000));
  verifier("file vide", (await sqliteLocal(b, "SELECT COUNT(*) FROM ps_crud")) === "0");
  const refus = JSON.parse(
    await sqliteLocal(
      b,
      `SELECT json_group_array(table_cible || ' ' || operation || ' ' || statut) FROM (SELECT DISTINCT table_cible, operation, statut FROM refus_sync
       WHERE enregistrement_id IN ('${jeu.diligence}', '${jeu.dossier}', '${sousChemise}', '${jeu.document}') ORDER BY 1)`,
    ),
  );
  verifier(`refus consignés : ${refus.join(", ")}`, memes(refus, ["diligences PATCH 404", "documents VERSION 404", "dossiers PATCH 404", "repertoires PUT 404"]));
  verifier("rien n'est appliqué", (await sqlServeur(etatServeur(jeu))) === avant && (await sqlServeur(`SELECT COUNT(*) FROM repertoires WHERE id = '${sousChemise}'`)) === "0");
  verifier("l'écriture suivante, permise, est appliquée", (await sqlServeur(`SELECT juridiction FROM dossiers WHERE id = '${ouvert}'`)) === "Témoin hors ligne");
  await attendreAnnonce(send, "Vos dernières modifications n'ont pas été envoyées");
  await verifierAucuneTrace(b, jeu, "poste hors ligne au retrait");
  ok(`poste hors ligne : au retour du réseau, dossier effacé en ${secondes(retrait)}, pièce modifiée en ${secondes(fichier)} ; quatre refus 404 consignés, file non bloquée, rien d'appliqué`);
}

const etatServeur = (jeu) =>
  `SELECT (SELECT description FROM diligences WHERE id = '${jeu.diligence}') || '|' || (SELECT juridiction || revision FROM dossiers WHERE id = '${jeu.dossier}') || '|' ||
          (SELECT COUNT(*) FROM document_versions WHERE document_id = '${jeu.document}')`;

async function eprouverPostes(jeu, contexte) {
  const { proprietaire, collab } = contexte;
  const b = POSTE_B.id;
  const relais = await creerRelais(instanceUrl);
  const ecartes = { ...collab.compte };
  try {
    let chemin = "";
    await dansLePoste(POSTE_B, ecartes, relais.url, async (send) => {
      await posteAllume(send, jeu, contexte);
      await instanceRestauree(send, contexte);
      await posteHorsLigne(send, jeu, relais, contexte);
      await exiger(proprietaire.jeton, "PUT", `/dossiers/${jeu.dossier}/membres/${collab.id}`);
      await attendre("descente du dossier", descendu(b, jeu));
      chemin = await mettreEnCache(send, jeu.document);
    });

    // Éteint au moment du retrait, puis rallumé sans réseau.
    await exiger(proprietaire.jeton, "DELETE", `/dossiers/${jeu.dossier}/membres/${collab.id}`, undefined, 204);
    relais.passer("coupe");
    await dansLePoste(POSTE_B, ecartes, relais.url, async (send) => {
      await sleep(3_000);
      verifier("rallumé sans réseau, le poste a encore le dossier : il ne peut pas savoir", (await descendu(b, jeu)()).fait && existsSync(chemin));
      relais.passer("normal");
      const retrait = await attendre("effacement après l'extinction", efface(b, jeu));
      const fichier = retrait + (await attendre("effacement de la pièce du cache", cacheVide(chemin), 90_000));
      verifier("la coque est ouverte", Boolean(await evaluate(send, `document.querySelector("[data-testid=barre-haut]") !== null`)));
      await verifierAucuneTrace(b, jeu, "poste éteint au retrait");
      ok(`poste éteint au retrait : rallumé, puis relié au réseau, dossier effacé en ${secondes(retrait)}, pièce en ${secondes(fichier)}`);
    });
  } finally {
    relais.fermer();
  }

  await dansLePoste(POSTE_A, { email: demoEmail, password: demoPassword, secret: totpSecretB32 }, instanceUrl, async () => {
    await attendre("témoin : poste du membre resté", descendu(POSTE_A.id, jeu), 180_000);
    ok("poste du membre resté : le dossier et tout ce qu'il contient y sont");
  });
}

// ——— Déroulé ———

let code = 0;
try {
  await session.assurerInstance();
  const jetonAdmin = await demoAccessToken(api, ETIQUETTE);
  const idAdmin = await sqlServeur(`SELECT id FROM utilisateurs WHERE email = '${demoEmail}'`);
  const admin = { id: idAdmin, jeton: jetonAdmin };
  const nouveau = async () => {
    const compte = await creerCollaborateur(api, jetonAdmin);
    return { id: compte.id, compte, jeton: await connecter(compte) };
  };
  const [collab, autre] = [await nouveau(), await nouveau()];
  await eprouverApi(admin, collab, autre);
  const transmis = await eprouverSuccession(admin, collab);

  if (!process.argv.includes("--api")) {
    const ouvert = await creerDossier(jetonAdmin, `Dossier ouvert ${marque}`, false);
    const dossier = await creerDossier(jetonAdmin, `${SECRET} dossier ${CHERCHE}`, true);
    const jeu = { dossier, ...(await peupler(jetonAdmin, dossier, ouvert)) };
    jeu.attendus = lireComptes(await sqlServeur(requeteComptes(dossier, jeu.facture, true)));
    const vides = Object.entries(jeu.attendus).filter(([, n]) => n === 0).map(([table]) => table);
    verifier(`chaque table a sa ligne : ${vides.join(", ")}`, vides.length === 0);
    session.resetPostes([POSTE_A.id, POSTE_B.id]);
    await eprouverPostes(jeu, { proprietaire: admin, collab, transmis, ouvert });
    session.resetPostes([POSTE_A.id, POSTE_B.id]);
  }
  ok("OK");
} catch (err) {
  console.error(`${ETIQUETTE}: ${err instanceof Error ? err.message : String(err)}`);
  code = 1;
} finally {
  // Dépôts posés sans passer par la file : `serveur-plateforme` les prendrait pour des dépôts oubliés.
  await sqlServeur("DELETE FROM envois_plateforme WHERE cle_idempotence LIKE 'restreints-%-depot' AND identifiant_pa LIKE 'Zq%confidentiel'").catch(() => {
    code = 1;
    console.error(`${ETIQUETTE}: dépôts d'essai restés`);
  });
  const poses = courriers.map((id) => `'${id}'`).join(",");
  if (poses !== "") {
    await sqlServeur(`DELETE FROM contenus_messages WHERE message_id_ref IN (${poses}); DELETE FROM messages WHERE id IN (${poses});`).catch(() => {
      code = 1;
      console.error(`${ETIQUETTE}: messages d'essai restés dans la boîte de classement`);
    });
  }
  session.fermer();
}
process.exitCode = code;
