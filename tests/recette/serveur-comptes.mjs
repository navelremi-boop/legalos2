#!/usr/bin/env node
/**
 * Serveur, corrections, point D : les comptes du cabinet, sur l'instance locale réelle (API, Postgres, mandataire).
 * Invitation, activation, mot de passe, réinitialisation, désactivation, rôle, limites d'essais, journaux sans secret.
 * Les courses et les instants sont éprouvés dans `crates/api/tests/comptes.rs`.
 *
 * Usage : node tests/recette/serveur-comptes.mjs
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { activer, creerCollaborateur } from "./lib/compte-invite.mjs";
import { demoEmail, demoPassword, totpNow, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sqlServeur } from "./lib/poste-session.mjs";

const session = creerSession("serveur-comptes");
const { api, fail, ok, marque, apiJson } = session;
const NOUVEAU = "Un autre mot de passe 2027";
const debut = new Date();
/** Rien de ceci ne doit paraître dans les journaux de l'API. */
const secrets = [demoPassword, NOUVEAU];
const contenu = (jeton) => JSON.parse(Buffer.from(jeton.split(".")[1], "base64url").toString("utf8"));

function verifier(description, condition, detail) {
  if (!condition) fail(detail === undefined ? description : `${description} — ${detail}`);
}

async function attendu(description, statut, methode, chemin, corps, jeton = "") {
  const r = await apiJson(jeton, methode, chemin, corps);
  verifier(description, r.status === statut, `${String(r.status)}, ${String(statut)} attendu (${String(r.json?.message ?? "")})`);
  return r.json;
}

const premiereEtape = (compte, statut = 200) =>
  attendu(`connexion : ${String(statut)}`, statut, "POST", "/auth/connexion", { email: compte.email, password: compte.password, nom_appareil: `Recette ${marque}` });

async function ouvrir(compte) {
  const { session_token } = await premiereEtape(compte);
  return attendu("second facteur", 200, "POST", "/auth/totp/verifier", { session_token, code_totp: totpNow(compte.secret) });
}

const renouveler = (jetons, statut) => attendu(`renouvellement : ${String(statut)}`, statut, "POST", "/auth/rafraichir", { refresh_token: jetons.refresh_token });

async function monterCabinet() {
  const cabinet = randomUUID();
  const compte = { id: randomUUID(), email: `comptes-${marque}@cabinet-fictif.example`, password: demoPassword, secret: totpSecretB32 };
  await sqlServeur(
    `WITH c AS (INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ('${cabinet}', 'comptes-${marque}', 'Cabinet Marchal', TRUE) RETURNING id)
     INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, role)
     SELECT '${compte.id}', c.id, '${compte.email}', u.password_hash, u.totp_secret_chiffre, 'administrateur' FROM c, utilisateurs u WHERE u.email = '${demoEmail}'`,
  );
  await sqlServeur(`INSERT INTO cabinet_referentiel_prefs (cabinet_id, maj_le) VALUES ('${cabinet}', '2999-01-01')`);
  secrets.push(compte.email);
  return { cabinet, admin: compte, jeton: (await ouvrir(compte)).access_token };
}

async function invitation({ jeton }) {
  const email = `invitee-${marque}@cabinet-fictif.example`;
  const corps = { email: `  ${email.toUpperCase()} `, role: "collaborateur", prenom: "Camille", nom: "Exemple" };
  const invite = await attendu("invitation", 200, "POST", "/collaborateurs", corps, jeton);
  secrets.push(email, invite.code);
  verifier("e-mail normalisé", invite.email === email);
  verifier("code en groupes, 125 bits", /^(?:[A-Z2-9]{5}-){4}[A-Z2-9]{5}$/u.test(invite.code));
  const heures = (Date.parse(invite.expire_le) - Date.now()) / 3_600_000;
  verifier("valable 72 heures", heures > 71.9 && heures <= 72, String(heures));
  const range = await sqlServeur(`SELECT c::text FROM codes_activation c WHERE utilisateur_id = '${invite.utilisateur_id}'`);
  verifier("seule l'empreinte est rangée", range !== "" && !range.includes(invite.code) && !range.includes(invite.code.replaceAll("-", "")));
  const etat = async () => (await attendu("liste complète", 200, "GET", "/utilisateurs", undefined, jeton)).find((u) => u.id === invite.utilisateur_id).etat;
  verifier("invité, pas encore actif", (await etat()) === "invite");
  const actifs = await attendu("liste des actifs", 200, "GET", "/collaborateurs", undefined, jeton);
  verifier("absent des collaborateurs actifs", actifs.every((c) => c.id !== invite.utilisateur_id));
  await attendu("e-mail accentué", 400, "POST", "/collaborateurs", { ...corps, email: `élise-${email}` }, jeton);
  await attendu("e-mail connu", 409, "POST", "/collaborateurs", { ...corps, email }, jeton);
  await attendu("e-mail connu dans un autre cabinet", 409, "POST", "/collaborateurs", { ...corps, email: demoEmail }, jeton);

  const compte = { id: invite.utilisateur_id, ...(await activer(api, invite.code, NOUVEAU)) };
  secrets.push(compte.secret, ...compte.codesSecours);
  verifier("dix codes de secours", compte.codesSecours.length === 10);
  verifier("actif", (await etat()) === "actif");
  await attendu("code rejoué", 401, "POST", "/auth/activation", { code: invite.code, mot_de_passe: NOUVEAU });
  await ouvrir(compte);
  ok("invitation : e-mail normalisé, code unique de 72 heures, activation en deux temps, e-mail connu refusé");
  return compte;
}

async function motDePasse(compte) {
  const ancienne = await ouvrir(compte);
  const jetons = await ouvrir(compte);
  const nouveau = `${NOUVEAU} bis`;
  const demande = { ancien_mot_de_passe: compte.password, nouveau_mot_de_passe: nouveau, code_totp: totpNow(compte.secret) };
  await attendu("ancien mot de passe faux", 403, "POST", "/auth/mot-de-passe", { ...demande, ancien_mot_de_passe: "mauvais" }, jetons.access_token);
  await attendu("second facteur exigé", 400, "POST", "/auth/mot-de-passe", { ...demande, code_totp: undefined }, jetons.access_token);
  const neufs = await attendu("changement", 200, "POST", "/auth/mot-de-passe", demande, jetons.access_token);
  await renouveler(ancienne, 401);
  await renouveler(jetons, 401);
  await renouveler(neufs, 200);
  await premiereEtape(compte, 401);
  compte.password = nouveau;
  secrets.push(nouveau);
  await ouvrir(compte);
  ok("mot de passe : ancien et second facteur exigés, les autres sessions tombent, celle du poste continue");
}

async function codesDeSecours(compte) {
  const { access_token: acces } = await ouvrir(compte);
  const regenerer = (quoi, statut, corps) => attendu(`codes de secours : ${quoi}`, statut, "POST", "/auth/codes-secours", corps, acces);
  const seul = await apiJson(acces, "POST", "/auth/codes-secours", {});
  verifier("codes de secours : le jeton d'accès seul ne suffit pas", seul.status >= 400 && seul.status < 500, String(seul.status));
  const preuve = { mot_de_passe: compte.password, code_totp: totpNow(compte.secret) };
  await regenerer("mot de passe faux", 403, { ...preuve, mot_de_passe: "mauvais" });
  await regenerer("un code de secours n'en donne pas d'autres", 403, { ...preuve, code_totp: compte.codesSecours[0] });
  const { codes } = await regenerer("mot de passe et code", 200, preuve);
  secrets.push(...codes);
  verifier("dix codes neufs", codes.length === 10 && codes.every((code) => !compte.codesSecours.includes(code)));
  compte.codesSecours = codes;
  ok("codes de secours : régénérés contre le mot de passe et un code du second facteur seulement");
}

/** Un accès pris avant la réinitialisation ne donne ni ne retire plus d'accès à personne, même s'il n'est pas échu. */
async function accesVole(jeton, complice) {
  const id = randomUUID();
  const dossier = { id, idempotence_cle: `vole-${id}`, nom: "Affaire fictive", chemise: "kraft", juridiction: "TJ fictif", numero_rg: "26/00001", restreint: true };
  await attendu("dossier restreint par un accès volé", 401, "POST", "/dossiers", dossier, jeton);
  const boite = { id: randomUUID(), adresse: `volee-${marque}@cabinet-fictif.example`, hote: "127.0.0.1", port: 1, utilisateur: "volee", mot_de_passe: "Fictif", membres: [complice] };
  await attendu("boîte partagée par un accès volé", 401, "POST", "/messagerie/boites-partagees", boite, jeton);
}

async function reinitialisation({ admin, jeton }, compte) {
  const jetons = await ouvrir(compte);
  const operer = (verbe) => attendu(verbe, 200, "POST", `/utilisateurs/${compte.id}/${verbe}`, undefined, jeton);
  secrets.push((await operer("reinitialiser")).code);
  await accesVole(jetons.access_token, admin.id);
  await operer("desactiver");
  verifier("réactivé sans mot de passe : en réinitialisation, pas actif", (await operer("reactiver")).etat === "reinitialisation");
  const emis = await operer("reinitialiser");
  secrets.push(emis.code);
  verifier("un code, ni mot de passe ni secret", Object.keys(emis).sort().join() === "code,email,expire_le,role,utilisateur_id");
  await renouveler(jetons, 401);
  await premiereEtape(compte, 401);
  Object.assign(compte, await activer(api, emis.code, NOUVEAU));
  secrets.push(compte.secret, ...compte.codesSecours);
  await ouvrir(compte);
  ok("réinitialisation : effet immédiat, l'intéressé choisit de nouveau par un code");
}

async function desactivation({ admin, jeton }, compte) {
  const jetons = await ouvrir(compte);
  const { iat, exp } = contenu(jetons.access_token);
  verifier("accès court de 15 minutes", exp - iat === 900, String(exp - iat));
  const route = (id, verbe) => `/utilisateurs/${id}/${verbe}`;
  await attendu("réservé aux administrateurs", 403, "POST", route(admin.id, "desactiver"), undefined, jetons.access_token);
  await attendu("désactivation", 200, "POST", route(compte.id, "desactiver"), undefined, jeton);
  await renouveler(jetons, 401);
  const ferme = await premiereEtape(compte, 401);
  const faux = await premiereEtape({ ...compte, password: "mauvais" }, 401);
  const inconnu = await premiereEtape({ ...compte, email: `absent-${marque}@cabinet-fictif.example` }, 401);
  verifier("même refus, compte fermé, mot de passe faux ou compte inconnu", JSON.stringify([ferme, ferme]) === JSON.stringify([faux, inconnu]));
  await attendu("réactivation", 200, "POST", route(compte.id, "reactiver"), undefined, jeton);
  await renouveler(jetons, 401);
  await ouvrir(compte);

  const role = (id, valeur, statut) => attendu(`rôle ${valeur}`, statut, "PATCH", route(id, "role"), { role: valeur }, jeton);
  await role(admin.id, "collaborateur", 409);
  await attendu("dernier administrateur désactivé", 409, "POST", route(admin.id, "desactiver"), undefined, jeton);
  await role(compte.id, "administrateur", 200);
  await role(admin.id, "collaborateur", 200);
  await role(admin.id, "administrateur", 403);
  ok("désactivation et rôle : sessions fermées, refus uniformes, un administrateur actif demeure");
}

async function limites({ cabinet }, compte) {
  // Les refus des essais précédents comptent déjà pour l'adresse de la machine.
  await sqlServeur("DELETE FROM essais_secrets");
  const jetons = await ouvrir(compte);
  const corps = (ancien) => ({ ancien_mot_de_passe: ancien, nouveau_mot_de_passe: NOUVEAU, code_totp: totpNow(compte.secret) });
  for (let essai = 0; essai < 5; essai += 1) await attendu("mauvais mot de passe", 403, "POST", "/auth/mot-de-passe", corps("mauvais"), jetons.access_token);
  await attendu("cinq échecs", 429, "POST", "/auth/mot-de-passe", corps(compte.password), jetons.access_token);
  await sqlServeur("DELETE FROM essais_secrets");
  const faux = { code: "AAAAA-AAAAA-AAAAA-AAAAA-AAAAA", mot_de_passe: NOUVEAU };
  for (let essai = 0; essai < 5; essai += 1) await attendu("code d'activation faux", 401, "POST", "/auth/activation", faux);
  await attendu("cinq codes faux depuis cette adresse", 429, "POST", "/auth/activation", faux);
  const administrateurs = await sqlServeur(`SELECT COUNT(*) FROM utilisateurs WHERE cabinet_id = '${cabinet}' AND actif AND role = 'administrateur'`);
  verifier("un administrateur actif", administrateurs === "1", administrateurs);
  ok("limites : cinq échecs par compte et par adresse, puis 429, derrière le mandataire réel");
}

async function journaux({ cabinet }) {
  const operations = await sqlServeur(`SELECT string_agg(operation, ',' ORDER BY cree_le, id) FROM journal_comptes WHERE cabinet_id = '${cabinet}'`);
  verifier(
    "journal des opérations",
    operations === "invitation,activation,mot_de_passe,reinitialisation,desactivation,reactivation,reinitialisation,activation,desactivation,reactivation,role_administrateur,role_collaborateur,invitation,activation",
    operations,
  );
  const lignes = await sqlServeur(`SELECT string_agg(j::text, ' ') FROM journal_comptes j WHERE cabinet_id = '${cabinet}'`);
  const sortie = spawnSync("docker", ["logs", "--since", debut.toISOString(), process.env.LEGALOS_API_CONTENEUR ?? "legalos-instance-api-1"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const journal = `${sortie.stdout}${sortie.stderr}`;
  verifier("journal de l'API lu", sortie.status === 0 && journal.includes("opération sur un compte") && journal.includes("trop d'essais"));
  const fuites = secrets.filter((secret) => journal.includes(secret) || lignes.includes(secret)).length;
  verifier("ni code, ni secret, ni mot de passe, ni e-mail aux journaux", fuites === 0, `${String(fuites)} valeur(s)`);
  ok("journaux : chaque opération, sans secret");
}

try {
  await session.assurerInstance();
  const cabinet = await monterCabinet();
  const compte = await invitation(cabinet);
  await motDePasse(compte);
  await codesDeSecours(compte);
  await reinitialisation(cabinet, compte);
  await desactivation(cabinet, compte);
  // L'aide des recettes, par le compte devenu administrateur.
  const releve = await creerCollaborateur(api, (await ouvrir(compte)).access_token);
  secrets.push(releve.email, releve.secret);
  await limites(cabinet, compte);
  await journaux(cabinet);
  console.log("serveur-comptes: OK");
} finally {
  // Les attentes posées par la recette tiennent à l'adresse de la machine : elles gêneraient les suivantes.
  await sqlServeur("DELETE FROM essais_secrets");
  session.fermer();
}
