#!/usr/bin/env node
/**
 * Serveur, corrections, point G : types de diligence du cabinet, sur l'instance locale réelle (API et Postgres), puis dans
 * l'application pour ce qu'elle en montre déjà.
 *
 * 1. API : créer, modifier, archiver, désarchiver, réservés aux administrateurs ; un type utilisé garde son unité et sa
 *    catégorie, même si sa diligence est supprimée ; le temps passé ne s'archive pas ; un prix ne change ni diligence ni
 *    brouillon ; un type archivé reçoit encore la diligence d'un poste qui l'ignorait.
 * 2. Application : un type archivé n'est plus proposé, ses diligences gardent leur libellé et leur nature dans les totaux ;
 *    une diligence écrite hors ligne avant l'archivage arrive.
 *
 * Usage : node tests/recette/serveur-types-diligence.mjs [--build] [--api]
 * `--api` : première partie seule (sortie 3 : ne vaut pas preuve). Données fictives ; n'écrit aucun secret.
 */
import { randomUUID } from "node:crypto";
import { presser } from "./lib/cliquer.mjs";
import { demoEmail, demoPassword } from "./lib/demo-auth.mjs";
import { empreintePosteDeveloppement } from "./lib/effacer-poste.mjs";
import { creerPosteEssai } from "./lib/poste-essai.mjs";
import { creerSession, sleep, sqlServeur } from "./lib/poste-session.mjs";
import { creerRelais } from "./lib/relais-instance.mjs";

const ETIQUETTE = "serveur-types-diligence";
const session = creerSession(ETIQUETTE);
const { ok, marque, apiJson } = session;
const SAISIE = "[data-testid=diligences-saisie]";
const ctx = { cabinet: randomUUID(), admin: "", collab: "", dossier: "" };
const email = (role) => `${role}-${marque}@cabinet-fictif.example`;

function verifier(description, condition, detail) {
  if (!condition) session.fail(detail === undefined ? description : `${description} — ${detail}`);
}

async function attendu(description, statut, jeton, methode, chemin, corps) {
  const r = await apiJson(jeton, methode, chemin, corps);
  verifier(description, r.status === statut, `${String(r.status)} au lieu de ${String(statut)} : ${r.texte.slice(0, 200)}`);
  return r.json;
}

const parisAujourdhui = (decalage = 0) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris" }).format(new Date(Date.now() + decalage * 86_400_000));
const typeServeur = async (id) => JSON.parse(await sqlServeur(`SELECT to_jsonb(t) FROM types_diligence t WHERE id = '${id}'`));
const typeLivre = (code) => sqlServeur(`SELECT id FROM types_diligence WHERE cabinet_id = '${ctx.cabinet}' AND code = '${code}'`);

async function connecter(role) {
  const r = await attendu(`connexion, ${role}`, 200, "", "POST", "/auth/connexion", { email: email(role), password: demoPassword, nom_appareil: `Recette types ${marque}` });
  return r.access_token;
}

async function monterCabinet() {
  await sqlServeur(
    `WITH c AS (INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ('${ctx.cabinet}', 'types-${marque}', 'Cabinet Marchal', FALSE) RETURNING id)
     INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, role)
     SELECT v.id::uuid, c.id, v.email, u.password_hash, v.role
     FROM c, utilisateurs u,
          (VALUES ('${randomUUID()}', '${email("administrateur")}', 'administrateur'), ('${randomUUID()}', '${email("collaborateur")}', 'collaborateur')) AS v (id, email, role)
     WHERE u.email = '${demoEmail}'`,
  );
  await sqlServeur(`INSERT INTO cabinet_referentiel_prefs (cabinet_id, maj_le) VALUES ('${ctx.cabinet}', '2999-01-01')`);
  ctx.admin = await connecter("administrateur");
  ctx.collab = await connecter("collaborateur");
  ctx.dossier = randomUUID();
  await attendu("création du dossier", 200, ctx.admin, "POST", "/dossiers", {
    id: ctx.dossier,
    idempotence_cle: `types-dossier-${ctx.dossier}`,
    nom: `Vignal ${marque}`,
    chemise: "kraft",
    juridiction: "Tribunal judiciaire de Lyon",
    numero_rg: `26/${marque.slice(-5)}`,
    restreint: false,
  });
}

const corpsType = (id, libelle, reste = {}) => ({ id, idempotence_cle: `type-${id}`, libelle, categorie: "debours", unite: "acte", prix_defaut_centimes: 1_500, ...reste });
async function creerType(libelle, reste) {
  const id = randomUUID();
  await attendu(`création de « ${libelle} »`, 200, ctx.admin, "POST", "/types-diligence", corpsType(id, libelle, reste));
  return id;
}
async function modifierType(description, statut, id, champs, jeton = ctx.admin) {
  const { revision } = await typeServeur(id);
  return attendu(description, statut, jeton, "PATCH", `/types-diligence/${id}`, { base_revision: revision, idempotence_cle: randomUUID(), ...champs });
}
async function inscrire(description, statut, typeId, date, id = randomUUID()) {
  await attendu(description, statut, ctx.collab, "POST", "/diligences", {
    id,
    dossier_id: ctx.dossier,
    date_diligence: date,
    type_id: typeId,
    quantite_milli: 2_000,
    prix_unitaire_centimes: 1_500,
    description,
    idempotence_cle: `dil-${id}`,
  });
  return id;
}

async function droits() {
  const id = randomUUID();
  await attendu("un collaborateur ne crée pas", 403, ctx.collab, "POST", "/types-diligence", corpsType(id, "Refusé"));
  const type = await creerType("Extrait du registre");
  for (const champs of [{ prix_defaut_centimes: 1 }, { actif: false }, { libelle: "Refusé" }]) await modifierType(`un collaborateur ne modifie pas : ${JSON.stringify(champs)}`, 403, type, champs, ctx.collab);
  const autre = await sqlServeur(`SELECT id FROM types_diligence WHERE cabinet_id <> '${ctx.cabinet}' LIMIT 1`);
  await modifierType("type d'un autre cabinet", 404, autre, { libelle: "Pris" });
  const lu = await typeServeur(type);
  verifier("type créé au cabinet, actif, jamais utilisé", lu.cabinet_id === ctx.cabinet && lu.actif && !lu.utilise && lu.revision === 1, JSON.stringify(lu));
  ok("créer, modifier et archiver : administrateur seulement, dans son cabinet");
}

async function typeUtilise() {
  const type = await creerType("Traduction jurée", { unite: "page" });
  await modifierType("jamais utilisé : l'unité et la catégorie changent", 200, type, { unite: "acte", categorie: "frais" });
  const id = await inscrire("Diligence d'essai", 200, type, parisAujourdhui());
  await modifierType("utilisé : unité refusée", 409, type, { unite: "page" });
  await modifierType("utilisé : catégorie refusée", 409, type, { categorie: "debours" });
  await attendu("suppression de la diligence", 200, ctx.collab, "DELETE", `/diligences/${id}`);
  await modifierType("sa seule diligence supprimée : unité encore refusée", 409, type, { unite: "page" });
  const suppression = await sqlServeur(`DO $$ BEGIN DELETE FROM types_diligence WHERE id = '${type}'; EXCEPTION WHEN raise_exception THEN RAISE NOTICE 'refusé'; END $$; SELECT COUNT(*) FROM types_diligence WHERE id = '${type}'`);
  verifier("la base refuse sa suppression", suppression.endsWith("1"), suppression);
  verifier("aucune route ne supprime un type", (await apiJson(ctx.admin, "DELETE", `/types-diligence/${type}`)).status === 405);

  const temps = await typeLivre("temps_passe");
  await modifierType("le temps passé ne s'archive pas", 409, temps, { actif: false });
  await modifierType("le temps passé garde son unité", 409, temps, { unite: "forfait" });
  verifier("le temps passé est intact", (await typeServeur(temps)).revision === 1);
  ok("un type utilisé, même par une diligence supprimée, garde unité et catégorie et ne se supprime pas ; le temps passé ne s'archive pas");
}

async function prix() {
  const type = await creerType("Frais d'huissier");
  const libre = await inscrire("Libre", 200, type, parisAujourdhui());
  const reservee = await inscrire("Réservée", 200, type, parisAujourdhui());
  await sqlServeur(`UPDATE identite_cabinet SET taux_tva_bp = 2000 WHERE cabinet_id = '${ctx.cabinet}'`);
  const facture = randomUUID();
  await attendu("brouillon préparé", 200, ctx.admin, "POST", "/diligences/preparer-facture", { id: facture, dossier_id: ctx.dossier, idempotence_cle: `prep-${facture}`, diligence_ids: [reservee] });
  const etat = () =>
    sqlServeur(`SELECT (SELECT jsonb_agg(d ORDER BY id) FROM diligences d WHERE id IN ('${libre}', '${reservee}'))::text || (SELECT to_jsonb(f) FROM factures f WHERE id = '${facture}')::text ||
                       (SELECT jsonb_agg(l ORDER BY rang) FROM facture_lignes l WHERE facture_id = '${facture}')::text`);
  const avant = await etat();
  verifier("témoin : la ligne du brouillon porte l'ancien prix", avant.includes("Frais d'huissier, 2 actes à 15,00"), avant.slice(-300));
  await modifierType("prix et libellé changés", 200, type, { prix_defaut_centimes: 9_900, libelle: "Commissaire de justice, acte" });
  verifier("ni diligence ni brouillon ne changent", (await etat()) === avant);
  ok("changer un prix ou un libellé ne modifie aucune diligence ni aucun brouillon");
}

async function archivage() {
  const type = await creerType("Certificat");
  const present = await inscrire("Avant l'archivage", 200, type, parisAujourdhui());
  await modifierType("archivé", 200, type, { actif: false });
  await sqlServeur(`UPDATE types_diligence SET archive_le = NOW() - INTERVAL '3 days' WHERE id = '${type}'`);
  await inscrire("Datée d'avant l'archivage", 200, type, parisAujourdhui(-4));
  await inscrire("Datée du jour de l'archivage", 200, type, parisAujourdhui(-3));
  await inscrire("Datée d'après, par un poste qui ignorait l'archivage", 200, type, parisAujourdhui());
  await inscrire("Rejeu d'une diligence déjà reçue", 200, type, parisAujourdhui(), present);
  const facture = randomUUID();
  const prepare = await attendu("facturée malgré l'archivage", 200, ctx.admin, "POST", "/diligences/preparer-facture", { id: facture, dossier_id: ctx.dossier, idempotence_cle: `prep-${facture}`, diligence_ids: [present] });
  verifier("montant facturé", prepare.montant_ht_centimes === 3_000, String(prepare.montant_ht_centimes));
  await modifierType("désarchivé", 200, type, { actif: true });
  await inscrire("De nouveau proposé", 200, type, parisAujourdhui());
  ok("un type archivé garde ses diligences, facturables ; une saisie en retard n'est jamais perdue ; désarchivé, il ressert");
}

// ——— 2. Application ———

async function eprouverPoste(poste, relais) {
  const debours = `Débours d'essai ${marque}`;
  const type = await creerType(debours);
  const dossier = randomUUID();
  await attendu("dossier du poste", 200, ctx.admin, "POST", "/dossiers", { id: dossier, idempotence_cle: `types-${dossier}`, nom: `Lenoir ${marque}`, chemise: "kraft", juridiction: "TJ fictif", numero_rg: "26/00001", restreint: false });
  ctx.dossier = dossier;
  const presente = await inscrire("Timbre", 200, type, parisAujourdhui());
  await poste.demarrer();
  await poste.attendreEcran(["login", "creds"], 60_000, "aucun écran de connexion");
  const refus = await poste.connecter({ email: email("collaborateur"), password: demoPassword, nomAppareil: `Types ${marque}` });
  verifier("connexion au cabinet d'essai", refus === null, refus);
  await poste.attendreCoque();
  const ouvrirDiligences = async () => {
    await poste.clic("[data-testid=nav-dossiers]");
    await poste.clic(`[data-testid=liste-dossier][data-dossier-id="${dossier}"]`, { delaiMs: 60_000 });
    await poste.clic("button[data-testid=intercalaire-diligences]", { delaiMs: 20_000 });
    await poste.attendre("diligence affichée", () => poste.present(`[data-diligence-id="${presente}"]`), 60_000);
  };
  await ouvrirDiligences();
  const propose = () => poste.js(`[...document.querySelectorAll("${SAISIE} option")].some((o) => o.value === "${type}")`);
  const recapitulatif = () => poste.texteDe("[data-testid=diligences-recap]");
  await poste.attendre("témoin : type proposé", propose, 30_000);
  const avant = await recapitulatif();

  // Écrite hors ligne, puis le type est archivé, puis le réseau revient.
  relais.passer("coupe");
  await sleep(1_000);
  const rang = await poste.js(`(() => { const s = document.querySelector("${SAISIE} select"); s.focus(); return [...s.options].findIndex((o) => o.value === "${type}"); })()`);
  await presser(poste.send, "Home", 36);
  for (let i = 0; i < rang; i += 1) await presser(poste.send, "ArrowDown", 40);
  await poste.taper(`${SAISIE} label:nth-of-type(3) input`, "3");
  await poste.taper(`${SAISIE} label:nth-of-type(4) input`, "15");
  await poste.clic(`${SAISIE} button[type=submit]`);
  const horsLigne = await poste.attendre("diligence écrite hors ligne", async () => (await poste.sqlite(`SELECT id FROM diligences WHERE type_id = '${type}' AND id <> '${presente}'`))[0]?.id, 10_000);
  await modifierType("archivé pendant la coupure", 200, type, { actif: false });
  // La diligence, datée du jour, est postérieure à l'archivage : elle doit arriver quand même.
  await sqlServeur(`UPDATE types_diligence SET archive_le = NOW() - INTERVAL '3 days' WHERE id = '${type}'`);
  relais.passer("normal");
  await poste.attendre("diligence d'avant l'archivage reçue par le serveur", async () => (await sqlServeur(`SELECT COUNT(*) FROM diligences WHERE id = '${horsLigne}'`)) === "1", 90_000);
  await poste.attendre("type archivé sur le poste", async () => (await poste.sqlite(`SELECT actif FROM types_diligence WHERE id = '${type}'`))[0]?.actif === 0, 60_000);
  verifier("aucun refus", (await poste.sqlite("SELECT COUNT(*) AS n FROM refus_sync"))[0].n === 0);

  await ouvrirDiligences();
  await poste.attendre("plus proposé", async () => !(await propose()), 10_000);
  const ligne = await poste.texteDe(`[data-diligence-id="${presente}"]`);
  verifier("la diligence garde le libellé de son type", ligne.includes(debours), ligne);
  const apres = await recapitulatif();
  verifier("le récapitulatif la compte toujours en débours", /D[ée]bours[^0-9]*75,00/u.test(apres) && avant !== apres, apres);
  ok("poste : un type archivé n'est plus proposé ; ses diligences gardent libellé et nature, une diligence écrite hors ligne sans savoir l'archivage arrive");
}

// ——— Déroulé ———

let code = 0;
const seule = process.argv.includes("--api");
const developpement = empreintePosteDeveloppement();
let poste = null;
let relais = null;
try {
  await session.assurerInstance();
  await monterCabinet();
  await droits();
  await typeUtilise();
  await prix();
  await archivage();
  if (!seule) {
    relais = await creerRelais(session.instanceUrl);
    poste = creerPosteEssai(session, { id: `tdl${marque}`, port: 9415, instance: relais.url });
    poste.remettreAZero();
    await eprouverPoste(poste, relais);
  }
  if (seule) code = 3;
  console.log(seule ? `${ETIQUETTE}: PARTIEL (--api), ne vaut pas preuve (sortie 3)` : `${ETIQUETTE}: OK`);
} catch (err) {
  code = 1;
  console.error(`${ETIQUETTE}: ÉCHEC — ${err instanceof Error ? err.message : String(err)}`);
  if (poste?.enMarche()) await poste.decrire().catch(() => undefined);
} finally {
  if (poste !== null) {
    await poste.arreter().catch(() => undefined);
    try {
      poste.remettreAZero();
    } catch (err) {
      code = 1;
      console.error(`${ETIQUETTE}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  relais?.fermer();
  if (empreintePosteDeveloppement() !== developpement) {
    code = 1;
    console.error(`${ETIQUETTE}: le poste de développement a été touché`);
  }
  session.fermer();
}
process.exitCode = code;
