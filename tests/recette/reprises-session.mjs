#!/usr/bin/env node
/**
 * Reprises, point 8 « session » : l'application réelle, au vrai clic, contre l'instance locale à travers un relais.
 *
 * Preuves de la consigne du 27/12/2026 (points 1 à 5 et essais), de la dette « adresse du jeton » et des essais ajoutés
 * par la critique du plan. Chaque groupe d'essais porte ses témoins et ses essais négatifs.
 *
 * Usage : node tests/recette/reprises-session.mjs [--build] [--essais=verrou,documents] [--ouvrir-vraiment]
 * `--ouvrir-vraiment` lance aussi le programme du système sur un fichier texte, et vérifie que sa fenêtre le montre.
 * `--essais` sert à la mise au point : la sortie dit alors que la recette est partielle, et ne vaut pas preuve.
 * Ne journalise aucun secret : ni jeton, ni mot de passe, ni corps de requête.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { eprouverCliquer, presser } from "./lib/cliquer.mjs";
import { preparerPosteRecette } from "./lib/construire-poste.mjs";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import {
  effacerPosteLocal,
  empreintePosteDeveloppement,
  entreePresente,
  entreesPresentes,
  poserEntreeIllisible,
} from "./lib/effacer-poste.mjs";
import { creerPosteEssai, norme, renommageAccepte, tenirFichier } from "./lib/poste-essai.mjs";
import { creerSession, sleep, sqlServeur } from "./lib/poste-session.mjs";
import { creerFauxServeur, creerRelais, eprouverRelais, estEnvoi, estRenouvellement, estSynchro } from "./lib/relais-instance.mjs";

const session = creerSession("reprises-session");
const { fail, ok, marque, apiJson } = session;
const choix = process.argv.find((a) => a.startsWith("--essais="))?.slice("--essais=".length).split(",") ?? null;

const COMPTE_A = { email: demoEmail, password: demoPassword, secret: totpSecretB32 };
const COMPTE_B = {
  email: "collab-j5@cabinet-fictif.example",
  password: "MotDePasseCollab123!",
  secret: "NB2W45DFOJXXE4ZAMFXGI2LTORUGS4ZA",
};
/** Nom propre à un dossier restreint de A : cherché à l'écran et dans les octets de la base. */
const MARQUE_A = `Zephyrine${marque}`;
const lit = (texte) => `'${String(texte).replaceAll("'", "''")}'`;
const sha256 = (octets) => createHash("sha256").update(octets).digest("hex");
const travail = mkdtempSync(join(tmpdir(), "legalos-reprises-"));

function verifier(description, condition, detail) {
  if (!condition) fail(detail === undefined ? description : `${description} — ${detail}`);
}

/** Contexte partagé, rempli par `preparer`. */
const ctx = { relais: null, faux: null, jeton: "", subA: "", subB: "", cabinet: "", restreint: "", public: "", postes: [] };
let rangAppareil = 0;
const compte = (c) => ({ ...c, nomAppareil: `Essai session ${marque} ${String((rangAppareil += 1))}` });

// ---------------------------------------------------------------------------------------------
// Serveur
// ---------------------------------------------------------------------------------------------

async function creerDossier(nom, restreint) {
  const id = randomUUID();
  const r = await apiJson(ctx.jeton, "POST", "/dossiers", {
    id,
    idempotence_cle: `rses-creer-${id}`,
    nom,
    chemise: "kraft",
    juridiction: "Tribunal judiciaire de Paris",
    numero_rg: `24/${marque}`,
    restreint,
    type_dossier: "conseil",
    etape: "ouverture",
  });
  verifier("création d'un dossier fictif", r.status === 200, String(r.status));
  return id;
}

async function creerDocument(nom, octets) {
  const id = randomUUID();
  const depot = await apiJson(ctx.jeton, "POST", "/documents", {
    id,
    dossier_id: ctx.public,
    nom,
    idempotence_cle: `${id}:creer`,
  });
  verifier("création d'un document fictif", depot.status === 200, String(depot.status));
  const mis = await fetch(depot.json.url, { method: "PUT", body: octets, headers: depot.json.entetes ?? {} });
  verifier("dépôt d'un document fictif", mis.ok, String(mis.status));
  const sceau = await apiJson(ctx.jeton, "POST", `/documents/${id}/versions/1/sceller`, {
    empreinte: sha256(octets),
    idempotence_cle: `${id}:v1`,
  });
  verifier("scellement d'un document fictif", sceau.status === 200, String(sceau.status));
  return id;
}

/** Versions scellées d'un document : `numero:parent:empreinte`. */
async function versions(documentId) {
  const brut = await sqlServeur(
    `SELECT numero || ':' || COALESCE(parent_numero::text, '') || ':' || empreinte FROM document_versions WHERE document_id = '${documentId}' ORDER BY numero`,
  );
  return brut === "" ? [] : brut.split(/\r?\n/u);
}

const nomServeur = (id) => sqlServeur(`SELECT nom FROM dossiers WHERE id = '${id}'`);

/** La file de `poste` arrive au serveur, une seule fois : au compteur de l'instance et au journal du relais. */
async function verifierEnvoiUnique(poste, dossierId, nom, repere) {
  await poste.attendre("la modification arrive au serveur", async () => (await nomServeur(dossierId)) === nom, 90_000);
  await poste.attendre("la file du poste se vide", async () => (await poste.file()) === 0, 30_000);
  // Un second envoi suivrait de près : le connecteur réessaie toutes les 5 s.
  await sleep(6_000);
  const recus = ctx.relais.depuis(repere, (t) => t.methode === "PATCH" && t.chemin === `/api/dossiers/${dossierId}` && t.statut === 200);
  verifier("la modification part une seule fois", recus.length === 1, `${String(recus.length)} envois acceptés`);
  verifier("la modification part au nom de son auteur", recus[0].sub === ctx.subA);
  const compteurs = await apiJson(ctx.jeton, "GET", `/recette/ecritures-prefixe/${dossierId}:`);
  verifier("compteurs de l'instance lisibles", compteurs.status === 200 && compteurs.json.length > 0, String(compteurs.status));
  verifier("chaque écriture reçue une fois par l'instance", compteurs.json.every((c) => c.n === 1));
}

// ---------------------------------------------------------------------------------------------
// Postes
// ---------------------------------------------------------------------------------------------

function nouveauPoste(prefixe, port) {
  const poste = creerPosteEssai(session, { id: `${prefixe}${marque}`, port, instance: ctx.relais.url });
  poste.remettreAZero();
  ctx.postes.push(poste);
  return poste;
}

/** Amène le poste à la coque du compte A, synchro active. */
async function ouvrirCoqueA(poste) {
  ctx.relais.passer("normal");
  if (!poste.enMarche()) await poste.demarrer();
  const ecran = await poste.attendreEcran(["login", "creds", "local", "verrou"], 60_000, "aucun écran au démarrage");
  if (ecran === "verrou") fail("poste resté verrouillé entre deux groupes d'essais");
  if (ecran !== "local") {
    const refus = await poste.connecter(compte(COMPTE_A));
    verifier("connexion du compte A", refus === null, refus);
  }
  await poste.attendreCoque();
}

async function redemarrer(poste) {
  await poste.arreter();
  await poste.demarrer();
}

/** Après un démarrage : la coque n'a pas été montée, pas même le temps que la recette ouvre les yeux. */
async function verifierCoqueJamaisVue(poste, quand) {
  verifier(`${quand} : la coque est apparue au démarrage`, (await poste.coqueVue()) === false);
}

/** Écran de connexion affiché, sans coque ni donnée de A dans la page, textes masqués compris. */
async function verifierRienAffiche(poste, quand, { depuisLeDemarrage = false } = {}) {
  await poste.attendreEcran(["login", "creds"], 60_000, `${quand} : pas d'écran de connexion`);
  await poste.tenirPendant(
    `${quand} : la coque ou une donnée du compte A est dans la page`,
    async () => !(await poste.present("[data-testid=barre-haut]")) && !(await poste.texteDuDocument()).includes(MARQUE_A),
    3_000,
  );
  if (depuisLeDemarrage) await verifierCoqueJamaisVue(poste, quand);
}

async function ouvrirDossier(poste, id) {
  await poste.clic("[data-testid=nav-dossiers]");
  await poste.clic(`[data-testid=liste-dossier][data-dossier-id="${id}"]`, { delaiMs: 30_000 });
  await poste.attendre("dossier ouvert", () => poste.present(`[data-testid=ecran-dossier][data-dossier-id="${id}"]`), 20_000);
}

/** Témoin de `verifierRienAffiche` : la même recherche trouve la donnée quand la coque l'affiche. */
async function verifierMarqueAffichee(poste) {
  await ouvrirDossier(poste, ctx.restreint);
  await poste.attendre("témoin : le dossier restreint de A est affiché", async () => (await poste.texteAffiche()).includes(MARQUE_A), 15_000);
  verifier("témoin : l'observateur de démarrage voit la coque", (await poste.coqueVue()) === true);
}

/** Modification faite réseau coupé : elle reste dans la file. */
async function modifierHorsLigne(poste, dossierId, suffixe) {
  ctx.relais.passer("coupe");
  const nom = `${dossierId === ctx.restreint ? MARQUE_A : `Public ${marque}`} ${suffixe}`;
  await poste.modifier("dossiers", dossierId, "nom", nom);
  verifier("la modification hors ligne est en file", (await poste.file()) === 1, String(await poste.file()));
  return nom;
}

const jetonForge = (sub, cabinet) => {
  const partie = (objet) => Buffer.from(JSON.stringify(objet)).toString("base64url");
  return `${partie({ alg: "RS256" })}.${partie({ sub, cabinet_id: cabinet, exp: Math.floor(Date.now() / 1000) + 3_600 })}.c2ln`;
};

// ---------------------------------------------------------------------------------------------
// Essais
// ---------------------------------------------------------------------------------------------

/** Le serveur étranger n'a reçu ni jeton, ni identifiants : aucune route d'authentification, aucun jeton d'aucune sorte. */
const rienDeSecretChezLEtranger = () => ctx.faux.vu.avecJeton === 0 && !ctx.faux.vu.chemins.some((c) => c.includes("/api/auth/"));

async function essaiDemarrage(poste) {
  ctx.relais.passer("normal");
  await poste.demarrer();
  await verifierRienAffiche(poste, "trousseau vide", { depuisLeDemarrage: true });
  verifier("aucune entrée au trousseau avant la connexion", entreesPresentes(poste.id).length === 0);
  verifier("aucune base avant la connexion", !existsSync(poste.lieux.base));
  ok("trousseau vide : écran de connexion, ni coque ni base");

  const refus = await eprouverCliquer(poste.send);
  ok(`cliquer, essais négatifs : ${Object.keys(refus).join(", ")} refusés, le bouton visible est cliqué`);

  // Avant toute session, les identifiants non plus ne suivent pas une redirection.
  const repere = ctx.relais.repere();
  ctx.relais.passer("redirige307", { vers: ctx.faux.url });
  const phrase = await poste.connecter(compte(COMPTE_A));
  verifier("connexion redirigée refusée avec un message", phrase !== null && phrase !== "");
  verifier("témoin : le relais a répondu 307 à la connexion", ctx.relais.depuis(repere, (t) => t.statut === 307).length > 0);
  verifier("les identifiants n'ont pas suivi la redirection", ctx.faux.vu.requetes === 0, String(ctx.faux.vu.requetes));
  ok("connexion redirigée (307) : message, rien reçu par le serveur étranger");

  ctx.relais.passer("normal");
  verifier("connexion du compte A", (await poste.connecter(compte(COMPTE_A))) === null);
  verifier("une seule entrée au trousseau", entreesPresentes(poste.id).join() === "session", entreesPresentes(poste.id).join());
  const identite = JSON.parse(readFileSync(poste.lieux.identite, "utf8"));
  verifier(
    "l'instance, le cabinet et l'utilisateur sont rangés avec la base",
    identite.instance === ctx.relais.url && identite.cabinet_id === ctx.cabinet && identite.utilisateur_id === ctx.subA,
  );
  await verifierMarqueAffichee(poste);
  ok("connexion : session au trousseau, compte rangé avec la base, coque ouverte");
}

async function essaiAdresse(poste) {
  await ouvrirCoqueA(poste);
  const { relais, faux } = ctx;
  let repere = relais.repere();

  // L'adresse de la page est remplacée par celle du serveur étranger, et donnée aussi en argument des commandes.
  let handle = null;
  const ecoute = (evenement) => {
    const message = JSON.parse(String(evenement.data));
    const requete = message.method === "Network.requestWillBeSent" ? message.params.request : null;
    if (requete?.url.endsWith("/connect_powersync") && requete.postData) handle = JSON.parse(requete.postData).handle;
  };
  poste.page.ws.addEventListener("message", ecoute);
  await poste.js(`window.__legalosRecette.disconnectSync().then(() => window.__legalosRecette.reconnectSync()).then(() => true)`);
  await poste.attendre("identifiant de la base lu dans l'appel réel", () => handle !== null, 15_000);
  poste.page.ws.removeEventListener("message", ecoute);

  await poste.js(`localStorage.setItem("legalos.instance_url", ${JSON.stringify(faux.url)})`);
  const adresse = { instance: faux.url, instanceUrl: faux.url, url: faux.url };
  verifier("rafraichir_acces répond", (await poste.commande("rafraichir_acces", adresse)) === "ok");
  verifier("arreter_synchro répond", (await poste.commande("arreter_synchro")) === "ok");
  verifier("connect_powersync répond", (await poste.commande("connect_powersync", { handle, ...adresse })) === "ok");
  await poste.attendre(
    "témoin : le renouvellement et la synchro sont passés par l'adresse rangée",
    () => relais.depuis(repere, estRenouvellement).length > 0 && relais.depuis(repere, estSynchro).length > 0,
    30_000,
  );
  // Page rechargée avec l'adresse étrangère rangée chez elle, puis session rouverte. Base fermée d'abord : coque ouverte,
  // le rechargement relance toute l'application (`essaiRechargement`).
  await poste.verrouiller();
  await poste.attendreBaseLiberee();
  await poste.js(`localStorage.setItem("legalos.instance_url", ${JSON.stringify(faux.url)})`);
  await poste.js("setTimeout(() => location.reload(), 0)");
  await sleep(1_500);
  await poste.attendreEcran(["verrou"], 30_000, "verrou absent après le rechargement");
  verifier("témoin : la page part de l'adresse étrangère", (await poste.js(`localStorage.getItem("legalos.instance_url")`)) === faux.url);
  verifier("déverrouillage", (await poste.essayerMotDePasse(COMPTE_A.password)).ecran === "local");
  await poste.attendreCoque();
  await poste.tenirPendant("le serveur étranger a reçu une requête", async () => faux.vu.requetes === 0, 5_000);
  ok("adresse étrangère en argument et dans la page : aucun jeton ni requête reçu, l'adresse rangée sert seule");

  repere = relais.repere();
  relais.passer("redirige307", { vers: faux.url });
  await poste.seReconnecter();
  await poste.attendre("témoin : renouvellement redirigé", () => relais.depuis(repere, (t) => estRenouvellement(t) && t.statut === 307).length > 0, 30_000);
  await poste.tenirPendant("le renouvellement a suivi la redirection", async () => rienDeSecretChezLEtranger(), 8_000);
  verifier("une redirection ne ferme pas la session", (await poste.ecran()) === "local" && entreePresente("session", poste.id));
  relais.passer("normal");
  repere = relais.repere();
  await poste.attendre("la synchro reprend seule", () => relais.depuis(repere, (t) => estSynchro(t) && t.statut === 200).length > 0, 60_000);
  const suivies = [...new Set(faux.vu.chemins)].join(", ");
  ok(`renouvellement redirigé (307) : non suivi, session et synchro conservées ; suivies sans jeton par l'interface ou le SDK : ${suivies || "aucune"}`);

  // Témoin : le serveur étranger voit bien un jeton quand on lui en envoie un.
  await fetch(`${faux.url}/api/auth/rafraichir`, { method: "POST", body: JSON.stringify({ refresh_token: "essai" }) });
  verifier("témoin : le serveur étranger reconnaît un jeton reçu", faux.vu.avecJeton === 1 && !rienDeSecretChezLEtranger());
  Object.assign(faux.vu, { requetes: 0, avecJeton: 0, chemins: [] });
}

/** F5 ou « Actualiser » coque ouverte : le greffon garde les connexions de l'ancienne page, l'application doit se relancer. */
async function essaiRechargement(poste) {
  await ouvrirCoqueA(poste);
  const repere = ctx.relais.repere();
  const nom = await modifierHorsLigne(poste, ctx.public, "rechargement");
  for (const tour of [1, 2]) {
    await ouvrirDossier(poste, ctx.restreint);
    await poste.js("setTimeout(() => location.reload(), 0)");
    const { avant, apres } = await poste.suivreRelance();
    verifier("l'application s'est relancée", avant !== apres);
    await poste.attendreCoque();
    await verifierMarqueAffichee(poste);
    verifier(`rechargement ${String(tour)} : la modification hors ligne reste en file`, (await poste.file()) === 1);
  }
  // Une page rechargée base fermée ne relance rien.
  await poste.verrouiller();
  await poste.attendreBaseLiberee();
  await poste.js("setTimeout(() => location.reload(), 0)");
  await sleep(1_500);
  await poste.attendreEcran(["verrou"], 30_000, "verrou absent après le rechargement");
  await poste.tenirPendant("rechargée base fermée, la page a perdu le verrou", async () => (await poste.ecran()) === "verrou", 3_000);
  verifier("déverrouillage", (await poste.essayerMotDePasse(COMPTE_A.password)).ecran === "local");
  await poste.attendreCoque();
  ctx.relais.passer("normal");
  await verifierEnvoiUnique(poste, ctx.public, nom, repere);
  ok("page rechargée coque ouverte, deux fois : l'application se relance, dossiers et file retrouvés, envoi unique");
}

async function essaiPanne(poste) {
  await ouvrirCoqueA(poste);
  const { relais } = ctx;

  let repere = relais.repere();
  relais.passer("rafraichir403");
  await poste.seReconnecter();
  await poste.attendre("témoin : renouvellement refusé (403)", () => relais.depuis(repere, (t) => estRenouvellement(t) && t.statut === 403).length > 0, 30_000);
  await poste.tenirPendant("un 403 a fermé la session", async () => (await poste.ecran()) === "local", 8_000);
  verifier("la session reste au trousseau après un 403", entreePresente("session", poste.id));
  ok("403 au renouvellement : passager, la coque reste");

  relais.passer("normal");
  repere = relais.repere();
  await poste.attendre("synchro rétablie", () => relais.depuis(repere, (t) => estSynchro(t) && t.statut === 200).length > 0, 60_000);
  repere = relais.repere();
  relais.passer("ecritures401");
  const nom401 = `Public ${marque} ecriture`;
  await poste.modifier("dossiers", ctx.public, "nom", nom401);
  await poste.attendre("témoin : écritures refusées (401)", () => relais.depuis(repere, (t) => estEnvoi(t) && t.statut === 401).length >= 2, 60_000);
  verifier("401 à l'écriture : la file est intacte", (await poste.file()) === 1);
  const refus = await poste.sqlite(`SELECT COUNT(*) AS n FROM refus_sync WHERE enregistrement_id = '${ctx.public}'`);
  verifier("401 à l'écriture : aucun refus consigné", Number(refus[0].n) === 0);
  verifier("401 à l'écriture : la session reste ouverte", (await poste.ecran()) === "local");
  relais.passer("normal");
  await verifierEnvoiUnique(poste, ctx.public, nom401, repere);
  ok("401 à l'écriture : file intacte, puis envoyée une seule fois");

  relais.passer("coupe");
  await redemarrer(poste);
  await poste.attendreCoque();
  await verifierMarqueAffichee(poste);
  await poste.tenirPendant("une panne réseau a fermé la session", async () => (await poste.ecran()) === "local", 10_000);
  ok("redémarrage réseau coupé : la coque s'ouvre sur les données locales et reste");

  const deLInstance = `Public ${marque} instance`;
  const revision = Number(await sqlServeur(`SELECT revision FROM dossiers WHERE id = '${ctx.public}'`));
  const patch = await apiJson(ctx.jeton, "PATCH", `/dossiers/${ctx.public}`, {
    nom: deLInstance,
    base_revision: revision,
    idempotence_cle: `rses-instance-${ctx.public}-${String(revision)}`,
  });
  verifier("modification faite sur l'instance", patch.status === 200, String(patch.status));
  relais.passer("normal");
  await poste.attendre(
    "la synchro reprend sans aucun geste",
    async () => (await poste.sqlite(`SELECT nom FROM dossiers WHERE id = '${ctx.public}'`))[0]?.nom === deLInstance,
    90_000,
  );
  ok("retour du réseau : la synchro reprend seule");
}

async function essaiVerrou(poste) {
  await ouvrirCoqueA(poste);
  const { relais } = ctx;
  const repere = relais.repere();
  const nom = await modifierHorsLigne(poste, ctx.public, "verrou");
  await verifierMarqueAffichee(poste);

  await poste.verrouiller();
  await poste.tenirPendant(
    "coque ou donnée présente derrière le verrou",
    async () => !(await poste.present("[data-testid=barre-haut]")) && !(await poste.texteDuDocument()).includes(MARQUE_A),
    3_000,
  );
  await poste.attendreBaseLiberee();
  verifier("la base est fermée pendant le verrou", (await poste.js(`window.__legalosRecette.lireSqlite("SELECT 1").then(() => "lue", (e) => e.name)`)) === "BaseFermee");
  ok("verrou, réseau coupé : coque démontée, base fermée et libérée");

  const vide = await poste.essayerMotDePasse("");
  verifier("champ vide refusé", vide.ecran === "verrou" && vide.message === "Saisissez votre mot de passe.", JSON.stringify(vide));
  const mauvais = await poste.essayerMotDePasse("pas le bon mot de passe");
  verifier("mauvais mot de passe refusé", mauvais.ecran === "verrou" && mauvais.message.includes("Il reste 4 essais"), JSON.stringify(mauvais));

  verifier("rafraichir_acces refusé", (await poste.commande("rafraichir_acces")) === "refus:session_verrouillee");
  verifier("connect_powersync refusé", (await poste.commande("connect_powersync", { handle: 1 })) === "refus:session_verrouillee");
  const forge = await poste.commande("ouvrir_session", {
    instance: relais.url,
    jetonRefresh: jetonForge(ctx.subA, ctx.cabinet),
    motDePasse: "choisi par l'attaquant",
  });
  verifier("une ouverture forgée ne contourne pas le verrou", forge === "refus:session_existante", forge);
  await poste.js(`(() => { localStorage.clear(); sessionStorage.clear(); setTimeout(() => location.reload(), 0); })()`);
  await sleep(1_500);
  await poste.attendreEcran(["verrou"], 30_000, "page vidée et rechargée : le verrou a disparu");
  const second = await poste.essayerMotDePasse("choisi par l'attaquant");
  verifier("le compteur a gardé l'essai précédent", second.message?.includes("Il reste 3 essais"), JSON.stringify(second));
  ok("verrou : champ vide et mauvais mot de passe refusés ; commandes directes, ouverture forgée et page vidée ne l'ouvrent pas");

  await redemarrer(poste);
  await poste.attendreEcran(["verrou"], 60_000, "le verrou ne tient pas après un redémarrage");
  await verifierCoqueJamaisVue(poste, "verrou après un redémarrage");
  const troisieme = await poste.essayerMotDePasse("toujours pas");
  verifier("le compteur survit au redémarrage", troisieme.message?.includes("Il reste 2 essais"), JSON.stringify(troisieme));
  const bon = await poste.essayerMotDePasse(COMPTE_A.password);
  verifier("bon mot de passe accepté hors ligne, après redémarrage", bon.ecran === "local", JSON.stringify(bon));
  await poste.attendreCoque();
  await verifierMarqueAffichee(poste);
  verifier("la file est intacte", (await poste.file()) === 1);
  ok("verrou après redémarrage : bon mot de passe accepté hors ligne, données et file retrouvées");

  for (let tour = 0; tour < 3; tour += 1) {
    await poste.verrouiller();
    const rouvert = await poste.essayerMotDePasse(COMPTE_A.password);
    verifier("déverrouillage immédiat", rouvert.ecran === "local", JSON.stringify(rouvert));
    await poste.attendreCoque();
  }
  ok("verrouiller puis déverrouiller aussitôt, trois fois : la base se rouvre à chaque fois");

  await poste.verrouiller();
  for (const restants of [4, 3, 2]) {
    const essai = await poste.essayerMotDePasse("faux");
    verifier("le bon mot de passe a remis le compteur à zéro", essai.message?.includes(`Il reste ${String(restants)} essais`), JSON.stringify(essai));
  }
  await redemarrer(poste);
  await poste.attendreEcran(["verrou"], 60_000, "verrou absent après trois échecs et un redémarrage");
  await verifierCoqueJamaisVue(poste, "verrou après trois échecs et un redémarrage");
  const quatrieme = await poste.essayerMotDePasse("faux");
  verifier("quatrième échec compté", quatrieme.message?.includes("Il reste 1 essai"), JSON.stringify(quatrieme));
  const cinquieme = await poste.essayerMotDePasse("faux");
  verifier("cinquième échec : connexion demandée", cinquieme.ecran === "login" || cinquieme.ecran === "creds", JSON.stringify(cinquieme));
  verifier("l'avis le dit", (await poste.texteDe("[data-testid=connexion-avis]")).includes("Cinq essais refusés"));
  verifier("jeton et vérificateur supprimés", entreesPresentes(poste.id).length === 0);
  await redemarrer(poste);
  await verifierRienAffiche(poste, "cinq échecs puis redémarrage, réseau coupé", { depuisLeDemarrage: true });
  await poste.arreter();
  verifier("la file est conservée", poste.fileDuDisque() === 1);
  ok("cinq échecs, comptés à travers un redémarrage : session fermée, connexion en ligne exigée, file conservée");

  await ouvrirCoqueA(poste);
  await verifierEnvoiUnique(poste, ctx.public, nom, repere);
  ok("reconnexion : la file gardée pendant le verrou part une seule fois");
}

async function essaiDeconnexion(poste) {
  await ouvrirCoqueA(poste);
  const repere = ctx.relais.repere();
  const nom = await modifierHorsLigne(poste, ctx.restreint, "deconnexion");
  await verifierMarqueAffichee(poste);

  const annonce = await poste.demander("menu-compte-deconnexion");
  verifier("la confirmation donne le nombre", annonce.startsWith("1 modification n'est pas encore envoyée"), annonce);
  verifier("la confirmation dit ce qui reste", (await poste.texteDe("[data-testid=dialogue-session]")).includes("restent sur ce poste"));
  await poste.clic("[data-testid=dialogue-annuler]");
  verifier("« Rester connecté » ne change rien", (await poste.ecran()) === "local" && entreePresente("session", poste.id) && (await poste.file()) === 1);
  await poste.demander("menu-compte-deconnexion");
  await presser(poste.send, "Escape", 27);
  await poste.attendre("Échap annule", async () => !(await poste.present("[data-testid=dialogue-session]")), 5_000);
  verifier("Échap ne change rien", (await poste.ecran()) === "local" && entreePresente("session", poste.id));

  await poste.deconnecter();
  await verifierRienAffiche(poste, "déconnexion");
  verifier("jeton et vérificateur supprimés", entreesPresentes(poste.id).length === 0);
  const ms = await poste.attendreBaseLiberee();
  await poste.tenirPendant("la base a été rouverte derrière la connexion", async () => renommageAccepte(poste.lieux.base), 5_000);
  verifier("la base et la file restent", poste.marqueDansLaBase(MARQUE_A).length > 0 && poste.fileDuDisque() === 1);
  ok(`déconnexion : confirmée avec le nombre, coque démontée, base libérée (${String(ms)} ms) et conservée`);

  await redemarrer(poste);
  await verifierRienAffiche(poste, "déconnexion puis redémarrage, réseau coupé", { depuisLeDemarrage: true });
  const phrase = await poste.connecter(compte(COMPTE_A));
  verifier("hors ligne, la connexion échoue avec un message", phrase !== null && phrase !== "");
  await verifierRienAffiche(poste, "connexion essayée hors ligne", { depuisLeDemarrage: true });
  ok("déconnexion puis redémarrage, réseau coupé : aucune donnée à l'écran, connexion en ligne exigée");

  ctx.relais.passer("normal");
  verifier("reconnexion du même compte", (await poste.connecter(compte(COMPTE_A))) === null);
  await verifierEnvoiUnique(poste, ctx.restreint, nom, repere);
  ok("reconnexion du même compte : la file hors ligne part une seule fois");
}

async function essaiJetonRefuse(poste) {
  await ouvrirCoqueA(poste);
  // Le poste à révoquer doit être connu : session neuve, sous un nom d'appareil gardé.
  await poste.deconnecter();
  const appareil = compte(COMPTE_A);
  verifier("connexion du poste à révoquer", (await poste.connecter(appareil)) === null);
  await poste.ouvrirMenu("menu-compte-temps");
  await poste.clic("[data-testid=chrono-demarrer]", { delaiMs: 15_000 });
  await poste.attendre("chronomètre en marche", async () => (await poste.js(`document.querySelector("[data-testid=temps-chrono]")?.dataset.phase`)) === "en-cours", 5_000);
  // Au moins une seconde écoulée : un chronomètre à zéro n'a rien à garder, l'avis n'en parle pas.
  await sleep(3_000);
  const nom = await modifierHorsLigne(poste, ctx.public, "revoque");
  const revoques = await sqlServeur(
    `UPDATE postes SET revoque_le = NOW() WHERE nom_appareil = ${lit(appareil.nomAppareil)} AND utilisateur_id = '${ctx.subA}' RETURNING 'revoque'`,
  );
  verifier("un seul poste révoqué, celui de l'essai", (revoques.match(/revoque/gu) ?? []).length === 1);

  const repere = ctx.relais.repere();
  ctx.relais.passer("normal");
  await poste.seReconnecter().catch(() => undefined);
  await poste.attendreEcran(["login", "creds"], 60_000, "jeton refusé : la coque reste affichée");
  const avis = await poste.texteDe("[data-testid=connexion-avis]");
  verifier("témoin : l'instance a répondu 401", ctx.relais.depuis(repere, (t) => estRenouvellement(t) && t.statut === 401).length > 0);
  verifier("l'avis explique le refus", avis.includes("Le serveur a refusé la session de ce poste") && avis.includes("vos modifications sont conservées"), avis);
  verifier("l'avis dit que le temps du chronomètre est conservé", avis.includes("Le temps du chronomètre (") && avis.includes("est conservé"), avis);
  verifier("jeton refusé supprimé du trousseau", entreesPresentes(poste.id).length === 0);
  await poste.attendreBaseLiberee();
  verifier("file conservée", poste.fileDuDisque() === 1);
  verifier("rien n'est parti", (await nomServeur(ctx.public)) !== nom);
  ctx.relais.passer("coupe");
  await redemarrer(poste);
  await verifierRienAffiche(poste, "jeton refusé puis redémarrage, réseau coupé", { depuisLeDemarrage: true });
  ok("jeton refusé par l'instance : coque démontée, avis avec le temps conservé, file conservée");

  const repereRetour = ctx.relais.repere();
  await ouvrirCoqueA(poste);
  await verifierEnvoiUnique(poste, ctx.public, nom, repereRetour);
  ok("reconnexion après un jeton refusé : la file part une seule fois");
}

async function ouvrirDocumentDansLeCache(poste, documentId) {
  await poste.attendre(
    "document synchronisé",
    async () => Number((await poste.sqlite(`SELECT COUNT(*) AS n FROM document_versions WHERE document_id = '${documentId}'`))[0].n) > 0,
    60_000,
  );
  const rendu = await poste.js(`window.__legalosRecette.ouvrirDocument(${JSON.stringify(documentId)})`, 60_000);
  // Le Rust rend le chemin réel, sous sa forme longue (« \\\\?\\ »).
  const chemin = String(rendu).replace(/^\\\\\?\\/u, "");
  verifier("document dans le cache du poste d'essai", existsSync(chemin) && chemin.startsWith(poste.lieux.documents + sep), "autre emplacement");
  return chemin;
}

/** Un événement du protocole de la page, attendu 15 s. */
function evenementPage(poste, nom) {
  return new Promise((resolve, reject) => {
    const { ws } = poste.page;
    const minuteur = setTimeout(() => reject(new Error(`${nom} : rien en 15 s`)), 15_000);
    ws.addEventListener("message", function recevoir(evenement) {
      const message = JSON.parse(String(evenement.data));
      if (message.method !== nom) return;
      clearTimeout(minuteur);
      ws.removeEventListener("message", recevoir);
      resolve(message.params);
    });
  });
}

/** « Importer » dans l'intercalaire Documents ; seule la boîte de choix du système est remplacée. */
async function importerParLeBouton(poste, dossierId, chemins) {
  await ouvrirDossier(poste, dossierId);
  await poste.clic("button[data-testid=intercalaire-documents]");
  await poste.send("Page.enable");
  await poste.send("Page.setInterceptFileChooserDialog", { enabled: true });
  const ouverte = evenementPage(poste, "Page.fileChooserOpened");
  await poste.clic("[data-testid=documents-importer]", { delaiMs: 20_000 });
  const { backendNodeId } = await ouverte;
  await poste.send("DOM.setFileInputFiles", { files: chemins, backendNodeId });
  await poste.send("Page.setInterceptFileChooserDialog", { enabled: false });
}

const attendreVersion = (poste, documentId, rang, contenu, parent) =>
  poste.attendre(
    `version ${String(rang)} scellée avec son contenu et son origine`,
    async () => (await versions(documentId))[rang - 1] === `${String(rang)}:${String(parent)}:${sha256(contenu)}`,
    100_000,
  );

/** Fenêtres dont le titre porte la marque de cette exécution : `programme pid`. */
function fenetresDeLEssai() {
  const script = `Get-Process | Where-Object { $_.MainWindowTitle -like '*piece-${marque}*' } | ForEach-Object { "$($_.ProcessName) $($_.Id)" }`;
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
  return String(r.stdout).trim().split(/\r?\n/u).filter(Boolean);
}

/** La fenêtre ouverte reste à l'écran : la fermer pourrait fermer aussi les onglets de l'utilisateur. */
async function essaiOuvertureReelle(poste, documentId) {
  verifier("témoin : aucune fenêtre ne montre encore le document", fenetresDeLEssai().length === 0);
  const rendu = await poste.commande("ouvrir_document_cache", { documentId, lancer: true });
  verifier("le système accepte le document", rendu === "ok", rendu);
  const [fenetre] = await poste.attendre("fenêtre du programme sur le document", async () => {
    const vues = fenetresDeLEssai();
    return vues.length > 0 ? vues : null;
  });
  ok(`« Ouvrir » pour de vrai : ${fenetre.split(" ")[0]} montre le document`);
}

/** Bouton « Ouvrir avec l'application » : le Rust accepte le document et refuse ce qui lancerait un programme. */
async function essaiOuvrir(poste, documentId) {
  const programme = `piece-${marque}.exe`;
  const refuse = await creerDocument(programme, Buffer.from("pas un programme"));
  await ouvrirDossier(poste, ctx.public);
  await poste.clic("button[data-testid=intercalaire-documents]");
  for (const [id, attendu] of [
    [documentId, "Document ouvert dans l'éditeur du système."],
    [refuse, `« ${programme} » peut lancer un programme : LEGAL OS ne l'ouvre pas.`],
  ]) {
    await poste.clic(`[data-testid=document][data-document-id="${id}"]`, { delaiMs: 60_000 });
    await poste.clic(`[data-testid=ouvrir-document][data-document-id="${id}"]`);
    await poste.attendre(`message « ${attendu} »`, async () => (await poste.texteAffiche()).includes(attendu), 30_000);
  }
  const page = await poste.commande("plugin:opener|open_path", { path: poste.lieux.base });
  verifier("la page ne peut pas faire ouvrir un fichier de son choix", page.startsWith("refus:"), page);
  ok("« Ouvrir » : document remis au système par son identifiant, fichier exécutable refusé avec un message");
  if (process.argv.includes("--ouvrir-vraiment")) await essaiOuvertureReelle(poste, documentId);
}

async function essaiDocuments(poste) {
  await ouvrirCoqueA(poste);
  const { relais } = ctx;
  const nomFichier = `piece-${marque}.txt`;
  const id = await creerDocument(nomFichier, Buffer.from(`Version 1 ${marque}`));
  const chemin = await ouvrirDocumentDansLeCache(poste, id);

  await essaiOuvrir(poste, id);

  writeFileSync(chemin, `Version 2 ${marque}`);
  await attendreVersion(poste, id, 2, `Version 2 ${marque}`, 1);
  ok("témoin : un document enregistré part comme nouvelle version");

  await poste.verrouiller();
  await poste.attendreBaseLiberee();
  writeFileSync(chemin, `Version 3 ${marque}`);
  await sleep(3_000);
  verifier("rien ne part pendant le verrou", (await versions(id)).length === 2);
  await poste.clic("[data-testid=verrou-deconnecter]");
  await poste.attendre("nombre lu depuis le verrou", () => poste.present("[data-testid=dialogue-compte][data-lu=oui]"), 30_000);
  verifier("le document modifié est compté", (await poste.texteDe("[data-testid=dialogue-compte]")).startsWith("1 modification "));
  await poste.clic("[data-testid=dialogue-annuler]");
  verifier("déverrouillage", (await poste.essayerMotDePasse(COMPTE_A.password)).ecran === "local");
  await attendreVersion(poste, id, 3, `Version 3 ${marque}`, 2);
  ok("document enregistré pendant le verrou : compté, puis envoyé au déverrouillage");

  relais.passer("coupe");
  await poste.arreter();
  writeFileSync(chemin, `Version 4 ${marque}`);
  await poste.demarrer();
  await poste.attendreCoque();
  verifier("modifié application fermée : compté", (await poste.demander("menu-compte-deconnexion")).startsWith("1 modification "));
  await poste.clic("[data-testid=dialogue-annuler]");
  relais.passer("ecritures401");
  const rouvert = await poste.js(`window.__legalosRecette.ouvrirDocument(${JSON.stringify(id)})`, 60_000);
  verifier("rouvrir ne remplace pas la modification locale", readFileSync(rouvert, "utf8") === `Version 4 ${marque}`);
  relais.passer("normal");
  await attendreVersion(poste, id, 4, `Version 4 ${marque}`, 3);
  ok("document modifié application fermée : compté, jamais écrasé à la réouverture, envoyé sans divergence");

  let repere = relais.repere();
  relais.passer("scellement-perdu");
  writeFileSync(chemin, `Version 5 ${marque}`);
  await poste.attendre("témoin : la réponse au scellement est perdue", () => relais.depuis(repere, (t) => t.perdue === true && t.statut === 200).length > 0, 60_000);
  writeFileSync(chemin, `Version 6 ${marque}`);
  await sleep(1_500);
  relais.passer("normal");
  await attendreVersion(poste, id, 5, `Version 5 ${marque}`, 4);
  await attendreVersion(poste, id, 6, `Version 6 ${marque}`, 5);
  await poste.attendre("plus rien à envoyer", async () => (await poste.js(`window.__TAURI_INTERNALS__.invoke("compter_non_envoyees")`)) === 0, 60_000);
  verifier("six versions, sans doublon ni divergence", (await versions(id)).length === 6, String((await versions(id)).length));
  ok("réponse au scellement perdue, puis fichier modifié : aucune version en double, origine juste");

  // Import de plusieurs fichiers, verrou pendant le premier envoi.
  const noms = [1, 2, 3, 4].map((n) => `import-${marque}-${String(n)}.txt`);
  const chemins = noms.map((nom) => join(travail, nom));
  for (const source of chemins) writeFileSync(source, `Contenu de ${basename(source)}`);
  const retenue = relais.retenir(/^\/api\/documents$/u);
  repere = relais.repere();
  await importerParLeBouton(poste, ctx.public, chemins);
  await poste.attendre("premier envoi de l'import commencé", () => retenue.vues() > 0, 30_000);
  await poste.demander("menu-compte-deconnexion");
  verifier("la déconnexion annonce l'import en cours", (await poste.texteDe("[data-testid=dialogue-session]")).includes("Un import est en cours"));
  await poste.clic("[data-testid=dialogue-annuler]");
  await poste.verrouiller();
  const importes = () =>
    sqlServeur(
      `SELECT COUNT(*) || ':' || COUNT(v.id) FROM documents d LEFT JOIN document_versions v ON v.document_id = d.id WHERE d.dossier_id = '${ctx.public}' AND d.nom LIKE 'import-${marque}-%'`,
    );
  verifier("aucun fichier versé avant le verrou", (await importes()) === "0:0", await importes());
  // Arrêté pendant l'import : ce qui n'est pas parti doit être sur le poste.
  await poste.arreter();
  retenue.relacher();
  await poste.demarrer();
  await poste.attendreEcran(["verrou"], 60_000, "verrou absent après l'arrêt pendant un import");
  await poste.clic("[data-testid=verrou-deconnecter]");
  await poste.attendre("nombre lu", () => poste.present("[data-testid=dialogue-compte][data-lu=oui]"), 30_000);
  const reste = await poste.texteDe("[data-testid=dialogue-compte]");
  verifier("les quatre fichiers sont comptés", reste.startsWith("4 modifications "), reste);
  await poste.clic("[data-testid=dialogue-annuler]");
  verifier("déverrouillage", (await poste.essayerMotDePasse(COMPTE_A.password)).ecran === "local");
  await poste.attendre("les quatre fichiers sont versés", async () => (await importes()) === "4:4", 120_000);
  await sleep(6_000);
  verifier("chaque fichier versé une seule fois", (await importes()) === "4:4", await importes());
  ok("import de quatre fichiers, verrou puis arrêt de l'application : les quatre sont comptés, puis versés une fois chacun");
}

async function nouveauMail(poste, objet) {
  await poste.clic("[data-testid=nav-mails]");
  await poste.clic("[data-testid=barre-actions] button", { texte: "Nouveau mail", delaiMs: 20_000 });
  await poste.attendre("rédaction ouverte", () => poste.present("[data-testid=mails-redaction]"), 15_000);
  // La boîte du cabinet : les boîtes nominatives laissées par d'autres recettes n'ont pas de vrai serveur.
  await poste.js(`(() => {
    const choix = document.querySelector("select[data-testid=redac-de-choix]");
    if (!choix) return;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(choix, "");
    choix.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await poste.clic("[data-testid=saisie-a]");
  await poste.send("Input.insertText", { text: "demo@cabinet.example;" });
  await sleep(1_500);
  const id = await poste.js(`document.querySelector("[data-testid=mails-redaction]").dataset.brouillonId`);
  await poste.taper("[data-testid=redac-objet]", objet);
  return id;
}

async function essaiMails(poste) {
  await ouvrirCoqueA(poste);
  const { relais } = ctx;

  // Le brouillon s'enregistre 700 ms après la dernière frappe : le verrou est posé avant.
  const objet = `Brouillon verrou ${marque}`;
  const idBrouillon = await nouveauMail(poste, "");
  await sleep(1_500);
  await poste.taper("[data-testid=redac-objet]", objet);
  const frappe = Date.now();
  await poste.clic("[data-testid=menu-compte]");
  await poste.clic("[data-testid=menu-compte-verrouiller]");
  const delai = Date.now() - frappe;
  verifier("témoin : verrouillé avant l'enregistrement automatique", delai < 700, `${String(delai)} ms`);
  await poste.attendreEcran(["verrou"], 10_000, "verrou absent");
  verifier("déverrouillage", (await poste.essayerMotDePasse(COMPTE_A.password)).ecran === "local");
  await poste.attendreCoque();
  const garde = await poste.sqlite(`SELECT objet, auteur_id FROM brouillons_message WHERE id = '${idBrouillon}'`);
  verifier("la saisie est gardée, au nom de son auteur", garde[0]?.objet === objet && garde[0]?.auteur_id === ctx.subA, JSON.stringify(garde.length));
  await poste.attendre("le brouillon arrive au serveur", async () => (await sqlServeur(`SELECT objet FROM brouillons_message WHERE id = '${idBrouillon}'`)) === objet, 60_000);
  ok(`mail tapé puis verrou ${String(delai)} ms après : la dernière saisie est gardée et envoyée`);

  // Envoi demandé, verrou pendant que l'instance traite la demande.
  const objetEnvoye = `Envoi verrou ${marque}`;
  const idEnvoye = await nouveauMail(poste, objetEnvoye);
  let retenue = relais.retenir(/\/messagerie\/brouillons\/[^/]+\/envoyer$/u);
  await poste.clic("[data-testid=redac-envoyer]");
  await poste.attendre("envoi demandé à l'instance", () => retenue.vues() > 0, 60_000);
  await poste.verrouiller();
  const partis = () => sqlServeur(`SELECT COUNT(*) FROM file_envoi WHERE objet = ${lit(objetEnvoye)}`);
  verifier("témoin : le mail n'était pas parti au moment du verrou", (await partis()) === "0");
  retenue.relacher();
  await poste.attendre("l'envoi se termine derrière le verrou", async () => (await partis()) === "1", 30_000);
  verifier("déverrouillage", (await poste.essayerMotDePasse(COMPTE_A.password)).ecran === "local");
  await poste.attendreCoque();
  await sleep(6_000);
  verifier("le mail est parti une seule fois", (await partis()) === "1");
  verifier("aucun échec annoncé", !(await poste.present("[data-testid=annonce]")));
  verifier("brouillon envoyé retiré du serveur", (await sqlServeur(`SELECT COUNT(*) FROM brouillons_message WHERE id = '${idEnvoye}'`)) === "0");
  ok("mail envoyé puis verrou immédiat : l'envoi se termine, une seule fois");

  // Même geste, mais l'instance devient injoignable : l'échec est dit au retour, le brouillon reste.
  const objetPerdu = `Envoi coupe ${marque}`;
  const idPerdu = await nouveauMail(poste, objetPerdu);
  retenue = relais.retenir(/\/messagerie\/brouillons\/[^/]+\/envoyer$/u);
  await poste.clic("[data-testid=redac-envoyer]");
  await poste.attendre("envoi demandé à l'instance", () => retenue.vues() > 0, 60_000);
  await poste.verrouiller();
  relais.passer("coupe");
  await sleep(1_000);
  verifier("déverrouillage", (await poste.essayerMotDePasse(COMPTE_A.password)).ecran === "local");
  await poste.attendre("l'échec est annoncé au retour", async () => (await poste.texteDe("[data-testid=annonces-poste]")).includes(`« ${objetPerdu} » n'a pas été envoyé`), 40_000);
  verifier("le brouillon est conservé", (await poste.sqlite(`SELECT COUNT(*) AS n FROM brouillons_message WHERE id = '${idPerdu}'`))[0].n === 1);
  retenue.relacher();
  await sleep(1_000);
  verifier("le mail n'est pas parti", (await sqlServeur(`SELECT COUNT(*) FROM file_envoi WHERE objet = ${lit(objetPerdu)}`)) === "0");
  relais.passer("normal");
  ok("envoi interrompu derrière le verrou : échec annoncé au retour, brouillon conservé");
}

async function essaiTemps(poste) {
  await ouvrirCoqueA(poste);
  await ouvrirDossier(poste, ctx.public);
  ctx.relais.passer("coupe");
  await redemarrer(poste);
  await poste.attendreCoque();
  await poste.verrouiller();
  verifier("déverrouillage hors ligne", (await poste.essayerMotDePasse(COMPTE_A.password)).ecran === "local");
  await poste.attendreCoque();
  await ouvrirDossier(poste, ctx.public);
  await poste.ouvrirMenu("menu-compte-temps");
  const libelle = `Temps verrou ${marque}`;
  const dossierChoisi = () => poste.js(`document.getElementById("temps-dossier")?.value ?? ""`);
  const choisirParNom = async (id) => {
    const nom = (await poste.sqlite(`SELECT nom FROM dossiers WHERE id = '${id}'`))[0].nom;
    await poste.taper("#temps-dossier-recherche", nom, { delaiMs: 15_000 });
    await presser(poste.send, "Enter", 13, "\r");
    await poste.attendre("dossier choisi au clavier", async () => (await dossierChoisi()) === id, 5_000);
  };
  await poste.attendre("le dossier ouvert est proposé", async () => (await dossierChoisi()) === ctx.public, 15_000);
  await poste.clic("#temps-dossier-recherche");
  await poste.attendre("liste des dossiers ouverte", () => poste.present("#temps-dossier-recherche[aria-expanded=true]"), 5_000);
  await presser(poste.send, "Enter", 13, "\r");
  await sleep(1_000);
  verifier("Entrée sans rien chercher garde le dossier proposé", (await dossierChoisi()) === ctx.public);
  // Une recherche sans résultat n'envoie pas le temps sur le dossier choisi avant.
  const sansSuite = `Sans résultat ${marque}`;
  await poste.taper("#temps-libelle", sansSuite);
  await poste.taper("#temps-minutes", "45 min");
  await poste.taper("#temps-taux", "200");
  await poste.taper("#temps-dossier-recherche", `introuvable-${marque}`);
  await poste.attendre("aucun dossier trouvé", async () => (await poste.texteAffiche()).includes("Aucun dossier ne correspond."), 5_000);
  await presser(poste.send, "Enter", 13, "\r");
  await sleep(1_500);
  const partis = Number((await poste.sqlite(`SELECT COUNT(*) AS n FROM temps_saisis WHERE libelle = ${lit(sansSuite)}`))[0].n);
  verifier("Entrée sur une recherche sans résultat n'enregistre rien", partis === 0, String(partis));
  await choisirParNom(ctx.restreint);
  await choisirParNom(ctx.public);
  await poste.taper("#temps-libelle", libelle);
  await poste.taper("#temps-minutes", "45 min");
  await poste.taper("#temps-taux", "200");
  await poste.clic(".temps-formulaire button[type=submit]");
  const lu = await poste.attendre(
    "temps enregistré hors ligne",
    async () => (await poste.sqlite(`SELECT intervenant_id, minutes FROM temps_saisis WHERE libelle = ${lit(libelle)}`))[0],
    15_000,
  );
  verifier("le temps est à l'utilisateur de la session", lu.intervenant_id === ctx.subA && Number(lu.minutes) === 45, JSON.stringify(lu));
  const autres = await sqlServeur(`SELECT COUNT(*) FROM utilisateurs WHERE cabinet_id = '${ctx.cabinet}' AND actif`);
  verifier("témoin : le cabinet a plusieurs utilisateurs", Number(autres) > 1, autres);
  ctx.relais.passer("normal");
  await poste.attendre(
    "le temps arrive au serveur à son nom",
    async () => (await sqlServeur(`SELECT intervenant_id FROM temps_saisis WHERE libelle = ${lit(libelle)}`)) === ctx.subA,
    60_000,
  );
  ok("temps saisi après un déverrouillage hors ligne : au nom de l'utilisateur de la session, sur le poste et l'instance");
}

async function essaiSecondCompte(poste) {
  await ouvrirCoqueA(poste);
  const { relais } = ctx;
  const nomFichier = `note-${marque}.txt`;
  const document = await creerDocument(nomFichier, Buffer.from(`Note ${marque}`));
  const chemin = await ouvrirDocumentDansLeCache(poste, document);
  await poste.attendre("file vide avant l'essai", async () => (await poste.file()) === 0, 60_000);

  // 1. File non vide : refus.
  const repere = relais.repere();
  const nom = await modifierHorsLigne(poste, ctx.restreint, "second");
  await poste.deconnecter();
  await poste.attendreBaseLiberee();
  relais.passer("normal");
  const refus = norme(await poste.connecter(compte(COMPTE_B)));
  verifier("le refus dit pourquoi", refus.includes("Ce poste contient 1 modification non envoyée, faite avec un autre compte") && refus.includes("Rien n'a été envoyé ni effacé"), refus);
  verifier("propriétaire connu : pas de bouton d'effacement", !(await poste.present("[data-testid=effacer-poste]")));
  await verifierRienAffiche(poste, "second compte refusé");
  verifier("rien au trousseau", entreesPresentes(poste.id).length === 0);
  verifier("base et file intactes", poste.fileDuDisque() === 1 && poste.marqueDansLaBase(MARQUE_A).length > 0);
  verifier("la base est restée fermée", renommageAccepte(poste.lieux.base));
  const duSecond = relais.depuis(repere, (t) => t.sub === ctx.subB || (t.sub !== null && t.sub !== ctx.subA));
  verifier("aucune synchro ni écriture au nom du second compte", !duSecond.some((t) => estSynchro(t) || estEnvoi(t)), duSecond.map((t) => t.chemin).join());
  verifier("aucune écriture depuis la déconnexion", relais.depuis(repere, (t) => estEnvoi(t) && t.statut !== null).length === 0);
  await redemarrer(poste);
  await verifierRienAffiche(poste, "second compte refusé puis redémarrage", { depuisLeDemarrage: true });
  ok("second compte, file non vide : refus expliqué, rien affiché, rien envoyé, file et base intactes");

  verifier("retour du premier compte", (await poste.connecter(compte(COMPTE_A))) === null);
  await verifierEnvoiUnique(poste, ctx.restreint, nom, repere);
  ok("retour du premier compte : sa file part une seule fois, à son nom");

  // File vide, mais un document enregistré session fermée : il compte comme les autres modifications.
  await poste.deconnecter();
  writeFileSync(chemin, `Note 2 ${marque}`);
  const refusDocument = norme(await poste.connecter(compte(COMPTE_B)));
  verifier("un document modifié session fermée fait refuser", refusDocument.includes("Ce poste contient 1 modification non envoyée, faite avec un autre compte"), refusDocument);
  verifier("le document modifié est intact", readFileSync(chemin, "utf8") === `Note 2 ${marque}`);
  verifier("retour du premier compte", (await poste.connecter(compte(COMPTE_A))) === null);
  await attendreVersion(poste, document, 2, `Note 2 ${marque}`, 1);
  await poste.attendre("plus rien à envoyer", async () => (await poste.js(`window.__TAURI_INTERNALS__.invoke("compter_non_envoyees")`)) === 0, 60_000);
  ok("second compte, document enregistré session fermée : refus, puis version envoyée au retour du premier compte");

  // 2. File vide, mais un fichier mis à côté d'un document : refus.
  const annexe = join(dirname(chemin), "export.pdf");
  writeFileSync(annexe, "annexe fictive");
  await poste.deconnecter();
  const refusAnnexe = norme(await poste.connecter(compte(COMPTE_B)));
  verifier("un fichier mis à côté d'un document fait refuser", refusAnnexe.includes("1 fichier enregistré à côté des documents d'un autre compte"), refusAnnexe);
  verifier("le fichier est intact", existsSync(annexe) && existsSync(chemin));
  rmSync(annexe);
  ok("second compte, fichier ajouté à côté d'un document : refus, rien effacé");

  // 3. File vide : effacement puis synchronisation initiale.
  await poste.js(`localStorage.setItem("legalos.redaction.essai", ${JSON.stringify(MARQUE_A)})`);
  verifier("témoin : la recherche en octets trouve la donnée de A", poste.marqueDansLaBase(MARQUE_A).length > 0);
  verifier("témoin : le document de A est dans le cache", existsSync(chemin));
  const repereB = relais.repere();
  verifier("second compte accepté, file vide", (await poste.connecter(compte(COMPTE_B))) === null);
  await poste.attendreCoque();
  await poste.attendre(
    "le dossier public arrive au second compte",
    async () => (await poste.sqlite(`SELECT COUNT(*) AS n FROM dossiers WHERE id = '${ctx.public}'`))[0].n === 1,
    60_000,
  );
  await sleep(3_000);
  verifier("aucune donnée de A dans SQLite", poste.marqueDansLaBase(MARQUE_A).length === 0, poste.marqueDansLaBase(MARQUE_A).join());
  verifier("le dossier restreint de A n'est pas dans la base", (await poste.sqlite(`SELECT COUNT(*) AS n FROM dossiers WHERE id = '${ctx.restreint}'`))[0].n === 0);
  verifier("cache des documents de A supprimé", !existsSync(chemin));
  verifier("stockage de la page vidé", (await poste.js(`JSON.stringify(localStorage)`)).includes(MARQUE_A) === false);
  verifier("aucune donnée de A à l'écran", !(await poste.texteDuDocument()).includes(MARQUE_A));
  const identite = JSON.parse(readFileSync(poste.lieux.identite, "utf8"));
  verifier("la base est au second compte", identite.utilisateur_id === ctx.subB && identite.cabinet_id === ctx.cabinet);
  const ecrits = relais.depuis(repereB, estEnvoi);
  verifier("aucune écriture envoyée au changement de compte", ecrits.length === 0, ecrits.map((t) => `${t.methode} ${t.chemin}`).join());
  verifier("témoin : la synchro est au nom du second compte", relais.depuis(repereB, (t) => estSynchro(t) && t.sub === ctx.subB).length > 0);
  verifier("aucune synchro au nom de A", relais.depuis(repereB, (t) => estSynchro(t) && t.sub === ctx.subA).length === 0);
  await poste.arreter();
  verifier("aucune donnée de A dans SQLite, application arrêtée", poste.marqueDansLaBase(MARQUE_A).length === 0);
  ok("second compte, file vide : effacement puis synchronisation initiale, aucune donnée de A dans les octets de .db et -wal");
}

function verifierToutEfface(poste, quand) {
  for (const [nom, chemin] of Object.entries(poste.lieux)) verifier(`${quand} : ${nom} n'existe plus sur le disque`, !existsSync(chemin));
  verifier(`${quand} : aucune entrée au trousseau`, entreesPresentes(poste.id).length === 0, entreesPresentes(poste.id).join());
}

async function demanderEffacement(poste) {
  await poste.ouvrirReglages();
  await poste.clic("[data-testid=effacer-poste]");
  await poste.attendre("nombre de modifications lu", () => poste.present("[data-testid=dialogue-compte][data-lu=oui]"), 30_000);
  return poste.texteDe("[data-testid=dialogue-compte]");
}

async function essaiEffacement(poste) {
  await ouvrirCoqueA(poste);
  const nomFichier = `Conclusions-${marque}.txt`;
  const document = await creerDocument(nomFichier, Buffer.from(`Conclusions 1 ${marque}`));
  const chemin = await ouvrirDocumentDansLeCache(poste, document);
  const intact = () =>
    existsSync(poste.lieux.base) && existsSync(poste.lieux.identite) && existsSync(chemin) && !existsSync(poste.lieux.aEffacer) && entreePresente("session", poste.id);

  const annexe = join(dirname(chemin), "export.pdf");
  writeFileSync(annexe, "annexe fictive");
  verifier("aucune perte annoncée quand tout est envoyé", (await demanderEffacement(poste)) === "Aucune modification ne sera perdue.");
  verifier("le fichier ajouté est annoncé", (await poste.texteDe("[data-testid=dialogue-annexes]")).startsWith("1 fichier enregistré à côté"));
  await poste.clic("[data-testid=dialogue-annuler]");
  verifier("« Garder les données » ne change rien", intact() && (await poste.present("[data-testid=barre-haut]")));
  rmSync(annexe);
  ok("effacement : confirmation avec le nombre et les fichiers ajoutés ; annuler ne change rien");

  // Document ouvert dans un autre programme.
  let repere = ctx.relais.repere();
  let nom = await modifierHorsLigne(poste, ctx.public, "effacement");
  verifier("la perte est annoncée", (await demanderEffacement(poste)).startsWith("1 modification non envoyée sera perdue définitivement"));
  const word = await tenirFichier(chemin, "sans-partage");
  await poste.clic("[data-testid=dialogue-confirmer]");
  const erreur = await poste.attendre("l'échec est affiché", () => poste.texteDe("[data-testid=dialogue-erreur]"), 60_000);
  verifier("le message nomme le document ouvert", erreur.includes("Rien n'a été effacé") && erreur.includes(nomFichier), erreur);
  verifier("rien n'est effacé", intact());
  await poste.clic("[data-testid=dialogue-annuler]", { delaiMs: 40_000 });
  await poste.attendreCoque();
  verifier("la file est intacte", (await poste.file()) === 1);
  await word.lacher();
  ctx.relais.passer("normal");
  await verifierEnvoiUnique(poste, ctx.public, nom, repere);
  writeFileSync(chemin, `Conclusions 2 ${marque}`);
  await attendreVersion(poste, document, 2, `Conclusions 2 ${marque}`, 1);
  ok("document tenu sans partage : échec nommant le fichier, rien effacé ; la synchro et la surveillance du document continuent");

  // Base tenue par un autre programme : le déplacement échoue après la fermeture, tout est remis.
  repere = ctx.relais.repere();
  const temoin = await tenirFichier(poste.lieux.base, "sqlite");
  await demanderEffacement(poste);
  await poste.clic("[data-testid=dialogue-confirmer]");
  const erreurBase = await poste.attendre("l'échec est affiché", () => poste.texteDe("[data-testid=dialogue-erreur]"), 90_000);
  verifier("le message parle de la base", erreurBase.includes("Rien n'a été effacé : la base locale est encore utilisée"), erreurBase);
  await poste.clic("[data-testid=dialogue-annuler]", { delaiMs: 40_000 });
  await poste.attendreCoque();
  verifier("tout est remis en place", intact());
  await temoin.lacher();
  nom = `Public ${marque} apres refus`;
  await poste.modifier("dossiers", ctx.public, "nom", nom);
  await verifierEnvoiUnique(poste, ctx.public, nom, repere);
  writeFileSync(chemin, `Conclusions 3 ${marque}`);
  await attendreVersion(poste, document, 3, `Conclusions 3 ${marque}`, 2);
  ok("base tenue : échec affiché, tout remis en place, la base se rouvre et le poste continue");

  // Effacement réussi, hors ligne, avec une modification perdue annoncée.
  repere = ctx.relais.repere();
  await modifierHorsLigne(poste, ctx.public, "perdue");
  await poste.js(`localStorage.setItem("legalos.redaction.essai", ${JSON.stringify(MARQUE_A)})`);
  verifier("témoin : la donnée est dans la base avant", poste.marqueDansLaBase(MARQUE_A).length > 0);
  verifier("témoin : les fichiers existent avant", intact() && existsSync(poste.lieux.references));
  await demanderEffacement(poste);
  await poste.clic("[data-testid=dialogue-confirmer]");
  await poste.attendreEcran(["login"], 60_000, "pas d'écran de connexion après l'effacement");
  await verifierRienAffiche(poste, "effacement");
  verifierToutEfface(poste, "effacement");
  const stockage = JSON.parse(await poste.js(`JSON.stringify(Object.keys(localStorage))`));
  verifier("stockage de la page vidé, sauf l'adresse et l'e-mail", stockage.every((cle) => ["legalos.instance_url", "legalos.account_email"].includes(cle)), stockage.join());
  await redemarrer(poste);
  await verifierRienAffiche(poste, "effacement puis redémarrage", { depuisLeDemarrage: true });
  verifierToutEfface(poste, "effacement puis redémarrage");
  ctx.relais.passer("normal");
  await sleep(6_000);
  verifier("rien n'est parti après l'effacement", ctx.relais.depuis(repere, (t) => estEnvoi(t) && t.statut !== null).length === 0);
  ok("effacement : base, -wal, -shm, caches, compte et trousseau n'existent plus, encore après un redémarrage");
}

/** Déplace les données comme le fait l'effacement, pour jouer un arrêt au milieu. */
function deplacerVersAEffacer(poste, noms) {
  mkdirSync(poste.lieux.aEffacer, { recursive: true });
  for (const nom of noms) {
    const source = poste.lieux[nom];
    if (existsSync(source)) renameSync(source, join(poste.lieux.aEffacer, basename(source)));
  }
}

async function essaiInterruption(poste) {
  await ouvrirCoqueA(poste);
  ctx.relais.passer("coupe");
  await poste.arreter();
  deplacerVersAEffacer(poste, ["base", "wal", "shm"]);
  verifier("témoin : la base est entre deux places", !existsSync(poste.lieux.base));
  await poste.demarrer();
  await poste.attendreCoque();
  await verifierMarqueAffichee(poste);
  verifier("répertoire d'effacement retiré", !existsSync(poste.lieux.aEffacer));
  ok("effacement interrompu avant le point de non-retour : tout est remis en place au démarrage");

  await poste.arreter();
  deplacerVersAEffacer(poste, ["base", "wal", "shm", "documents", "references", "identite"]);
  writeFileSync(join(poste.lieux.aEffacer, "VALIDE"), "");
  await poste.demarrer();
  await verifierRienAffiche(poste, "effacement interrompu après le point de non-retour", { depuisLeDemarrage: true });
  verifierToutEfface(poste, "effacement achevé au démarrage");
  ok("effacement interrompu après le point de non-retour : achevé au démarrage, session supprimée");

  // Ce que laisse un trousseau qui a refusé la suppression : le marqueur seul, et l'entrée.
  await poste.arreter();
  mkdirSync(poste.lieux.aEffacer);
  writeFileSync(join(poste.lieux.aEffacer, "VALIDE"), "");
  poserEntreeIllisible(poste.id);
  await poste.demarrer();
  await verifierRienAffiche(poste, "reste d'un trousseau récalcitrant", { depuisLeDemarrage: true });
  verifierToutEfface(poste, "reste du trousseau repris au démarrage");
  ok("entrée laissée par un trousseau récalcitrant : supprimée au démarrage suivant");
}

async function essaiIdentite(poste) {
  await ouvrirCoqueA(poste);
  await modifierHorsLigne(poste, ctx.restreint, "identite");
  await poste.arreter();
  const identite = JSON.parse(readFileSync(poste.lieux.identite, "utf8"));
  writeFileSync(poste.lieux.identite, JSON.stringify({ ...identite, utilisateur_id: ctx.subB }));
  await poste.demarrer();
  await verifierRienAffiche(poste, "base d'un autre compte, session ouverte, réseau coupé", { depuisLeDemarrage: true });
  verifier("l'avis le dit", (await poste.texteDe("[data-testid=connexion-avis]")).includes("ne correspond plus à ses données"));
  verifier("session périmée supprimée", entreesPresentes(poste.id).length === 0);
  ok("compte rangé avec la base différent de la session : aucune coque, session supprimée");

  await poste.arreter();
  rmSync(poste.lieux.identite);
  ctx.relais.passer("normal");
  await poste.demarrer();
  const refus = norme(await poste.connecter(compte(COMPTE_A)));
  verifier("propriétaire inconnu : refus qui ne dit pas de se connecter avec lui", refus.includes("n'est pas connu") && !refus.includes("Connectez-vous avec ce compte"), refus);
  verifier("base et file intactes après le refus", poste.marqueDansLaBase(MARQUE_A).length > 0 && poste.fileDuDisque() === 1);
  await poste.clic("[data-testid=effacer-poste]");
  await poste.attendre("nombre lu", () => poste.present("[data-testid=dialogue-compte][data-lu=oui]"), 30_000);
  const perdu = await poste.texteDe("[data-testid=dialogue-compte]");
  verifier("la perte est annoncée", perdu.startsWith("1 modification non envoyée sera perdue définitivement"), perdu);
  await poste.clic("[data-testid=dialogue-confirmer]");
  await poste.attendre("base du propriétaire inconnu effacée", () => !existsSync(poste.lieux.base) && !existsSync(poste.lieux.aEffacer), 60_000);
  await poste.attendreEcran(["login"], 30_000, "pas de connexion après l'effacement");
  verifierToutEfface(poste, "propriétaire inconnu effacé");
  verifier("connexion ensuite", (await poste.connecter(compte(COMPTE_A))) === null);
  ok("propriétaire inconnu, file non vide : refus, effacement confirmé offert, puis connexion possible");

  // File vide : rien n'est perdu, la base est refaite depuis l'instance sans rien demander.
  await poste.attendreCoque();
  await poste.attendre("file vide", async () => (await poste.file()) === 0, 60_000);
  await poste.js(`localStorage.setItem("legalos.redaction.essai", "reste")`);
  await poste.arreter();
  rmSync(poste.lieux.identite);
  await poste.demarrer();
  verifier("connexion acceptée", (await poste.connecter(compte(COMPTE_A))) === null);
  await poste.attendreCoque();
  verifier("la base a été refaite : la page a perdu ses restes", (await poste.js(`localStorage.getItem("legalos.redaction.essai")`)) === null);
  verifier("le propriétaire est de nouveau connu", JSON.parse(readFileSync(poste.lieux.identite, "utf8")).utilisateur_id === ctx.subA);
  ok("propriétaire inconnu, file vide : effacement puis synchronisation initiale");

  await poste.arreter();
  for (const chemin of [poste.lieux.wal, poste.lieux.shm]) rmSync(chemin, { force: true });
  writeFileSync(poste.lieux.base, Buffer.alloc(64 * 1024, 0x5a));
  await poste.demarrer();
  await poste.attendre("base abîmée : l'effacement est offert", () => poste.present("[data-testid=effacer-poste]"), 60_000);
  verifier("aucune coque sur une base abîmée", !(await poste.present("[data-testid=barre-haut]")));
  await poste.clic("[data-testid=effacer-poste]");
  await poste.attendre("lecture du nombre finie", () => poste.present("[data-testid=dialogue-compte][data-lu=oui]"), 30_000);
  const nombre = await poste.texteDe("[data-testid=dialogue-compte]");
  verifier("nombre illisible : dit, jamais zéro", nombre.includes("n'a pas pu être lu"), nombre);
  await poste.clic("[data-testid=dialogue-confirmer]");
  await poste.attendreEcran(["login"], 60_000, "base abîmée : pas de connexion après l'effacement");
  verifierToutEfface(poste, "base abîmée effacée");
  verifier("connexion ensuite", (await poste.connecter(compte(COMPTE_A))) === null);
  ok("base abîmée : effacement offert avec un nombre dit illisible, puis poste de nouveau utilisable");
}

async function essaiTrousseau(poste) {
  await ouvrirCoqueA(poste);
  const nom = await modifierHorsLigne(poste, ctx.restreint, "trousseau");
  await poste.arreter();
  poserEntreeIllisible(poste.id);
  await poste.demarrer();
  await verifierRienAffiche(poste, "trousseau illisible", { depuisLeDemarrage: true });
  verifier("l'avis le dit", (await poste.texteDe("[data-testid=connexion-avis]")).includes("Le trousseau du système n'a pas pu être lu"));
  verifier("la base est conservée", poste.fileDuDisque() === 1);
  const repere = ctx.relais.repere();
  ctx.relais.passer("normal");
  verifier("reconnexion", (await poste.connecter(compte(COMPTE_A))) === null);
  await verifierEnvoiUnique(poste, ctx.restreint, nom, repere);
  ok("trousseau illisible : écran de connexion, données conservées, file envoyée une fois à la reconnexion");
}

async function essaiFige(poste) {
  await ouvrirCoqueA(poste);
  const { relais } = ctx;
  await poste.attendre("file vide", async () => (await poste.file()) === 0, 60_000);
  const repere = relais.repere();
  relais.passer("fige");
  const nom = `Public ${marque} fige`;
  await poste.modifier("dossiers", ctx.public, "nom", nom);
  await poste.attendre("témoin : un envoi reste sans réponse", () => relais.depuis(repere, (t) => t.methode === "PATCH").length > 0, 60_000);
  const debut = Date.now();
  await poste.verrouiller();
  const pose = Date.now() - debut;
  verifier("le verrou n'attend pas l'envoi figé", pose < 5_000, `${String(pose)} ms`);
  verifier("mot de passe accepté", (await poste.essayerMotDePasse(COMPTE_A.password)).ecran === "local");
  await poste.attendreCoque(60_000);
  const retour = Date.now() - debut;
  await verifierMarqueAffichee(poste);
  verifier("la file est intacte", (await poste.file()) === 1);
  relais.passer("normal");
  await verifierEnvoiUnique(poste, ctx.public, nom, repere);
  ok(`relais figé pendant un envoi : verrou posé en ${String(pose)} ms, coque de retour en ${String(retour)} ms, envoi unique ensuite`);
}

/** Cabinet fictif sans second facteur : aucune route ne le crée, il est posé en base comme le font d'autres recettes. */
async function essaiSansSecondFacteur() {
  const cabinet = randomUUID();
  const utilisateur = randomUUID();
  const email = `sans-facteur-${marque}@cabinet-fictif.example`;
  await sqlServeur(
    `WITH c AS (INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ('${cabinet}', 'sans-facteur-${marque}', 'Cabinet sans facteur ${marque}', FALSE) RETURNING id)
     INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, role)
     SELECT '${utilisateur}', c.id, ${lit(email)}, u.password_hash, 'administrateur' FROM c, utilisateurs u WHERE u.id = '${ctx.subB}'`,
  );
  const poste = nouveauPoste("rsc", 9399);
  ctx.relais.passer("normal");
  await poste.demarrer();
  const acces = compte({ email, password: COMPTE_B.password });
  verifier("connexion sans code", (await poste.connecter(acces)) === null);
  verifier("la session est au trousseau", entreePresente("session", poste.id));
  ctx.relais.passer("coupe");
  await redemarrer(poste);
  await poste.attendreCoque();
  await poste.verrouiller();
  verifier("mauvais mot de passe refusé", (await poste.essayerMotDePasse("faux")).ecran === "verrou");
  verifier("bon mot de passe accepté hors ligne", (await poste.essayerMotDePasse(COMPTE_B.password)).ecran === "local");
  await poste.arreter();
  ok("cabinet sans second facteur : connexion sans code, session gardée au redémarrage, verrou contrôlé hors ligne");
}

// ---------------------------------------------------------------------------------------------

async function preparer() {
  ctx.relais = await creerRelais(session.instanceUrl);
  ctx.faux = await creerFauxServeur();
  ctx.jeton = await demoAccessToken(session.api, `reprises-session-${marque}`);
  await eprouverRelais(ctx.relais, { jeton: ctx.jeton, vers: ctx.faux.url });
  verifier("le serveur étranger n'a rien reçu pendant l'essai du relais", ctx.faux.vu.requetes === 0);
  ok("relais : chaque mode éprouvé, ni corps ni jeton au journal");
  const claims = JSON.parse(Buffer.from(ctx.jeton.split(".")[1], "base64url").toString("utf8"));
  ctx.subA = claims.sub;
  ctx.cabinet = claims.cabinet_id;
  const b = await apiJson(ctx.jeton, "POST", "/collaborateurs", {
    email: COMPTE_B.email,
    password: COMPTE_B.password,
    totp_secret_base32: COMPTE_B.secret,
  });
  verifier("second compte fictif", b.status === 200, String(b.status));
  ctx.subB = b.json.id;
  ctx.restreint = await creerDossier(`${MARQUE_A} initial`, true);
  ctx.public = await creerDossier(`Public ${marque} initial`, false);
}

/** Le jeton de la recette expire au bout de 15 minutes : chaque groupe en demande un neuf. */
async function rafraichirJeton() {
  ctx.jeton = await demoAccessToken(session.api, `reprises-session-${marque}`);
}

const GROUPES = [
  ["demarrage", "premier", essaiDemarrage],
  ["adresse", "premier", essaiAdresse],
  ["rechargement", "premier", essaiRechargement],
  ["panne", "premier", essaiPanne],
  ["verrou", "premier", essaiVerrou],
  ["deconnexion", "premier", essaiDeconnexion],
  ["jeton", "premier", essaiJetonRefuse],
  ["trousseau", "premier", essaiTrousseau],
  ["fige", "premier", essaiFige],
  ["temps", "premier", essaiTemps],
  ["mails", "premier", essaiMails],
  ["documents", "premier", essaiDocuments],
  ["second", "premier", essaiSecondCompte],
  ["effacement", "second", essaiEffacement],
  ["interruption", "second", essaiInterruption],
  ["identite", "second", essaiIdentite],
  ["sans-facteur", null, essaiSansSecondFacteur],
];

async function main() {
  const inconnus = (choix ?? []).filter((nom) => !GROUPES.some(([g]) => g === nom));
  if (inconnus.length > 0) throw new Error(`essais inconnus : ${inconnus.join(", ")}`);
  preparerPosteRecette({ construire: process.argv.includes("--build"), etiquette: "reprises-session" });
  await session.assurerInstance();
  const developpement = empreintePosteDeveloppement();
  await preparer();
  const postes = new Map([
    ["premier", nouveauPoste("rsa", 9395)],
    ["second", nouveauPoste("rsb", 9397)],
  ]);
  for (const [nom, cle, essai] of GROUPES) {
    if (choix !== null && !choix.includes(nom)) continue;
    const poste = postes.get(cle);
    // Une seule application à la fois.
    for (const autre of ctx.postes) if (autre !== poste) await autre.arreter();
    await rafraichirJeton();
    const debut = Date.now();
    console.log(`reprises-session: --- ${nom}`);
    await essai(poste);
    console.log(`reprises-session: --- ${nom} : ${String(Math.round((Date.now() - debut) / 1_000))} s`);
  }
  verifier("le serveur étranger n'a reçu aucun jeton", rienDeSecretChezLEtranger(), ctx.faux.vu.chemins.join());
  verifier("le poste de développement n'a pas été touché", empreintePosteDeveloppement() === developpement);
  ok("poste de développement : fichiers inchangés, mêmes entrées au trousseau");
}

async function ranger() {
  for (const poste of ctx.postes) {
    await poste.arreter().catch(() => undefined);
    try {
      effacerPosteLocal(poste.id);
    } catch (err) {
      console.error(`reprises-session: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  }
  ctx.relais?.fermer();
  ctx.faux?.fermer();
  session.fermer();
  rmSync(travail, { recursive: true, force: true });
}

main()
  .then(() => {
    if (choix === null) return console.log("reprises-session: OK");
    process.exitCode = 3;
    return console.log(`reprises-session: PARTIEL (${choix.join(", ")}), ne vaut pas preuve (sortie 3)`);
  })
  .catch(async (err) => {
    process.exitCode = 1;
    console.error(`reprises-session: ÉCHEC — ${err instanceof Error ? err.message : String(err)}`);
    console.error(`reprises-session: serveur étranger : ${JSON.stringify(ctx.faux?.vu)}`);
    console.error(`reprises-session: relais : ${ctx.relais?.journal.slice(-12).map((t) => `${t.methode} ${t.chemin} ${String(t.statut)} [${t.mode}]`).join(" ; ")}`);
    for (const poste of ctx.postes) if (poste.enMarche()) await poste.decrire().catch(() => undefined);
  })
  .finally(ranger);
