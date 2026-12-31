#!/usr/bin/env node
/**
 * S5 — Sync Streams : contrôle statique des flux (dossiers, parties, documents, versions, temps, brouillons, taux, intercalaires).
 * Invariant : un dossier restreint et ses enfants ne descendent que via dossier_acces + auth.user_id().
 * Usage : node tests/recette/s5-sync-streams.mjs
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { blocFlux as blocDe, requetesRestreintes } from "./lib/sync-config.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function fail(message) {
  console.error(`s5-sync-streams: FAIL — ${message}`);
  process.exit(1);
}

const yaml = readFileSync(join(root, "instance/powersync/sync-config.yaml"), "utf8");
const service = readFileSync(join(root, "instance/powersync/service.yaml"), "utf8");
const compose = readFileSync(join(root, "instance/docker-compose.yml"), "utf8");

if (!/edition:\s*3/.test(yaml)) fail("config.edition: 3 absent");
if (!/sync_config:\s*\n\s*path:\s*\/config\/sync-config\.yaml/.test(service)) {
  fail("service.yaml : sync_config.path attendu");
}
if (/sync_rules:/.test(service)) fail("service.yaml : sync_rules legacy encore présent");
if (!compose.includes("sync-config.yaml")) fail("docker-compose : montage sync-config.yaml absent");
if (compose.includes("sync-rules.yaml")) fail("docker-compose : sync-rules.yaml encore monté");

const fluxAttendus = [
  "cabinet_global",
  "journal_cabinet",
  "journal_publics",
  "dossiers_publics",
  "dossiers_restreints",
  "parties_publics",
  "repertoires_publics",
  "documents_publics",
  "document_versions_publics",
  "temps_publics",
  "types_diligence_cabinet",
  "diligences_publics",
  "conventions_publics",
  "brouillons_publics",
  "taux_cabinet",
  "taux_publics",
  "intercalaires_publics",
  "intercalaire_elements_publics",
  "contacts_cabinet",
  "contact_coordonnees_cabinet",
  "contact_liens_cabinet",
  "contact_chambres_cabinet",
  "contact_services_cabinet",
  "contact_noms_historiques_cabinet",
  "cabinet_referentiel_prefs",
  "dossier_instances_publics",
  "qualites_cabinet",
  "modeles_arborescence_cabinet",
  "modele_sous_chemises_cabinet",
  "factures_publics",
  "encaissements_publics",
  "contact_notes_cabinet",
  "utilisateurs_cabinet",
  "identite_cabinet_cabinet",
  "intervenants_publics",
  "dossier_liens_publics",
  "agenda_publics",
  "messages_publics",
  "messages_a_classer",
  "messages_nominatifs",
  "messages_boites_partagees",
  "comptes_nominatifs",
  "comptes_partages",
  "invitations_titulaire",
  "brouillons_titulaire",
];

/** Tables d'un dossier que ses seuls membres reçoivent quand il est restreint. */
const TABLES_RESTREINTES = [
  "journal_modifications",
  "dossiers",
  "parties",
  "repertoires",
  "documents",
  "document_versions",
  "temps_saisis",
  "diligences",
  "conventions_honoraires",
  "brouillons_facture",
  "taux_horaires",
  "intercalaires_personnalises",
  "intercalaire_elements",
  "dossier_instances",
  "factures",
  "facture_encaissements",
  "envois_plateforme",
  "dossier_intervenants",
  "dossier_liens",
  "agenda_elements",
  "messages",
  "suggestions_restreintes",
];

/** Bloc d'un flux, ou, pour `restreint:<table>`, sa requête dans le flux `dossiers_restreints`. */
function blocFlux(nom, config = yaml) {
  const [genre, table] = nom.split(":");
  const bloc = genre === "restreint" ? requetesRestreintes(config).get(table) : blocDe(config, nom);
  if (bloc === undefined) fail(`flux ${nom} absent`);
  return bloc;
}

for (const nom of fluxAttendus) {
  if (!new RegExp(`^  ${nom}:`, "m").test(yaml)) fail(`flux ${nom} absent`);
  const bloc = blocFlux(nom);
  if (!/auto_subscribe:\s*true/.test(bloc)) fail(`${nom} : auto_subscribe: true requis`);
}

/**
 * Le nombre de seaux d'un membre ne dépend que du nombre de ses groupes : toutes les requêtes par groupe sont dans un seul
 * flux, avec la même clé. Une requête à part, ou une autre clé, ajouterait un seau par groupe.
 */
function manquementsSeaux(config) {
  const manques = [];
  const requetes = requetesRestreintes(config);
  const tables = [...requetes.keys()].sort();
  if (JSON.stringify(tables) !== JSON.stringify([...TABLES_RESTREINTES].sort())) manques.push(`tables : ${tables.join(", ")}`);
  const total = config.match(/\bJOIN groupe_acces_membres\b/g)?.length ?? 0;
  if (total !== requetes.size) manques.push(`${total - requetes.size} jointure(s) groupe_acces_membres hors de dossiers_restreints`);
  for (const [table, sql] of requetes) {
    if (!/\bON \w+\.\w*groupe\w* = groupe_acces_membres\.groupe_id\n\s+WHERE groupe_acces_membres\.utilisateur_texte = auth\.user_id\(\)/.test(sql)) {
      manques.push(`${table} : clé différente du groupe d'accès`);
    }
    if ((sql.match(/\bauth\./g) ?? []).length !== 1) manques.push(`${table} : autre paramètre que l'utilisateur`);
  }
  return manques;
}
{
  const reel = manquementsSeaux(yaml);
  if (reel.length > 0) fail(`dossiers_restreints : ${reel.join(" ; ")}`);
  const requete = blocFlux("restreint:parties");
  const derives = {
    "requête dans son propre flux": `${yaml.replace(`      - |\n${requete}`, "")}\n  parties_restreints:\n    auto_subscribe: true\n    query: |\n${requete}`,
    "table oubliée": yaml.replace(`      - |\n${requete}`, ""),
    "clé par dossier": yaml.replace("ON parties.groupe_acces = groupe_acces_membres.groupe_id", "ON parties.dossier_id = groupe_acces_membres.groupe_id"),
    "clé de plus": yaml.replace(requete, `${requete.trimEnd()} AND parties.cabinet_id::text = auth.parameter('cabinet_id')\n`),
  };
  for (const [nom, config] of Object.entries(derives)) {
    if (config === yaml) fail(`essai négatif seaux (${nom}) : dérive non appliquée`);
    if (manquementsSeaux(config).length === 0) fail(`essai négatif seaux (${nom}) : le contrôle n'a pas refusé la dérive`);
  }
}

const global = blocFlux("cabinet_global");
if (!/\bFROM cabinets\b/i.test(global)) {
  fail("cabinet_global : cabinets requis");
}
if (/\bFROM journal_modifications\b/i.test(global)) {
  fail("cabinet_global : journal_modifications interdit (trois flux dédiés)");
}
if (!/auth\.parameter\('cabinet_id'\)/.test(global)) {
  fail("cabinet_global : auth.parameter('cabinet_id') requis");
}

const journalCabinet = blocFlux("journal_cabinet");
if (!/\bFROM journal_modifications\b/i.test(journalCabinet)) {
  fail("journal_cabinet : journal_modifications requis");
}
if (!/dossier_id\s+IS\s+NULL/i.test(journalCabinet)) {
  fail("journal_cabinet : dossier_id IS NULL requis");
}
if (!/auth\.parameter\('cabinet_id'\)/.test(journalCabinet)) {
  fail("journal_cabinet : auth.parameter('cabinet_id') requis");
}

const journalPublics = blocFlux("journal_publics");
if (/JOIN\s+dossiers/i.test(journalPublics)) {
  fail("journal_publics : JOIN dossiers interdit (un bucket par dossier)");
}
if (!/journal_modifications\.visibilite\s*=\s*'public'/.test(journalPublics)) {
  fail("journal_publics : visibilite copiee sur la fille requise");
}
if (!/dossier_id\s+IS\s+NOT\s+NULL/i.test(journalPublics)) {
  fail("journal_publics : dossier_id IS NOT NULL requis");
}
if (!/auth\.parameter\('cabinet_id'\)/.test(journalPublics)) {
  fail("journal_publics : auth.parameter('cabinet_id') requis");
}

const journalRestreints = blocFlux("restreint:journal_modifications");
if (!/INNER JOIN groupe_acces_membres/i.test(journalRestreints)) {
  fail("restreint:journal_modifications : JOIN groupe_acces_membres requis");
}
if (/JOIN\s+dossier_acces/i.test(journalRestreints)) {
  fail("restreint:journal_modifications : JOIN dossier_acces interdit (un bucket par dossier)");
}
if (!/auth\.user_id\(\)/.test(journalRestreints)) {
  fail("restreint:journal_modifications : auth.user_id() requis");
}

const dossiersPublics = blocFlux("dossiers_publics");
if (!/visibilite\s*=\s*'public'/.test(dossiersPublics)) fail("dossiers_publics : filtre visibilite public");
if (!/auth\.parameter\('cabinet_id'\)/.test(dossiersPublics)) {
  fail("dossiers_publics : auth.parameter('cabinet_id') requis");
}
if (!/\breference\b/.test(dossiersPublics)) {
  fail("dossiers_publics : colonne reference requise (§ 3.4)");
}

const dossiersRestreints = blocFlux("restreint:dossiers");
if (!/INNER JOIN groupe_acces_membres/i.test(dossiersRestreints)) {
  fail("restreint:dossiers : JOIN groupe_acces_membres requis");
}
if (/JOIN\s+dossier_acces/i.test(dossiersRestreints)) {
  fail("restreint:dossiers : JOIN dossier_acces interdit (un bucket par dossier)");
}
if (!/auth\.user_id\(\)/.test(dossiersRestreints)) {
  fail("restreint:dossiers : auth.user_id() requis");
}
if (!/\breference\b/.test(dossiersRestreints)) {
  fail("restreint:dossiers : colonne reference requise (§ 3.4)");
}

// Un JOIN dossiers crée un bucket PowerSync par dossier (PSYNC_S2305, limite 1000).
// La visibilité copiée sur la fille, tenue par le déclencheur, suffit : un seul bucket par cabinet.
for (const nom of [
  "parties_publics",
  "repertoires_publics",
  "documents_publics",
  "document_versions_publics",
  "temps_publics",
  "diligences_publics",
  "conventions_publics",
  "brouillons_publics",
  "taux_publics",
  "intercalaires_publics",
  "intercalaire_elements_publics",
  "dossier_liens_publics",
  "agenda_publics",
  "messages_publics",
  "intervenants_publics",
  "factures_publics",
  "encaissements_publics",
]) {
  const bloc = blocFlux(nom);
  if (/JOIN\s+dossiers/i.test(bloc)) fail(`${nom} : JOIN dossiers interdit (un bucket par dossier)`);
  if (!/visibilite\s*=\s*'public'/.test(bloc)) fail(`${nom} : visibilite publique requise`);
  if (!/auth\.parameter\('cabinet_id'\)/.test(bloc)) fail(`${nom} : auth.parameter('cabinet_id') requis`);
}

const elementsPublics = blocFlux("intercalaire_elements_publics");
if (/JOIN\s+dossiers/i.test(elementsPublics)) {
  fail("intercalaire_elements_publics : JOIN dossiers interdit (un bucket par dossier)");
}
if (!/intercalaire_elements\.visibilite\s*=\s*'public'/.test(elementsPublics)) {
  fail("intercalaire_elements_publics : visibilite copiee requise");
}
if (!/intercalaire_elements\.cabinet_id/.test(elementsPublics)) {
  fail("intercalaire_elements_publics : cabinet_id de la fille requis");
}

for (const nom of [
  "restreint:parties",
  "restreint:repertoires",
  "restreint:documents",
  "restreint:document_versions",
  "restreint:temps_saisis",
  "restreint:conventions_honoraires",
  "restreint:brouillons_facture",
  "restreint:taux_horaires",
  "restreint:intercalaires_personnalises",
  "restreint:intercalaire_elements",
  "restreint:dossier_liens",
  "restreint:agenda_elements",
  "restreint:messages",
  "restreint:dossier_intervenants",
  "restreint:factures",
  "restreint:facture_encaissements",
]) {
  const bloc = blocFlux(nom);
  if (!/INNER JOIN groupe_acces_membres/i.test(bloc)) {
    fail(`${nom} : JOIN groupe_acces_membres requis (un bucket par groupe)`);
  }
  if (/JOIN\s+dossier_acces/i.test(bloc) || /JOIN\s+dossiers/i.test(bloc)) {
    fail(`${nom} : jointure par dossier interdite`);
  }
  if (!/auth\.user_id\(\)/.test(bloc)) fail(`${nom} : auth.user_id() requis`);
  if (
    /WHERE[\s\S]*\b(documents|document_versions|repertoires|parties|temps_saisis|brouillons_facture|taux_horaires|intercalaires_personnalises|intercalaire_elements|dossier_liens|agenda_elements|factures|facture_encaissements|dossier_intervenants|messages)\.visibilite\s*=/.test(
      bloc,
    )
  ) {
    fail(`${nom} : filtre visibilite fille interdit (auth via dossier_acces)`);
  }
}

const tauxCabinet = blocFlux("taux_cabinet");
if (!/dossier_id\s+IS\s+NULL/i.test(tauxCabinet)) fail("taux_cabinet : dossier_id IS NULL requis");
if (!/auth\.parameter\('cabinet_id'\)/.test(tauxCabinet)) {
  fail("taux_cabinet : auth.parameter('cabinet_id') requis");
}

const contactsCabinet = blocFlux("contacts_cabinet");
if (/JOIN\s+dossiers/i.test(contactsCabinet)) {
  fail("contacts_cabinet : JOIN dossiers interdit (un seul seau cabinet)");
}
if (!/auth\.parameter\('cabinet_id'\)/.test(contactsCabinet)) {
  fail("contacts_cabinet : auth.parameter('cabinet_id') requis");
}
if (!/\bFROM contacts\b/i.test(contactsCabinet)) {
  fail("contacts_cabinet : contacts requis");
}
if (/\bdossier_id\b/.test(contactsCabinet)) {
  fail("contacts_cabinet : l'annuaire ne porte pas le dossier");
}
const liensCabinet = blocFlux("contact_liens_cabinet");
if (/JOIN\s+dossiers/i.test(liensCabinet)) {
  fail("contact_liens_cabinet : JOIN dossiers interdit (un seul seau cabinet)");
}
if (!/auth\.parameter\('cabinet_id'\)/.test(liensCabinet)) {
  fail("contact_liens_cabinet : auth.parameter('cabinet_id') requis");
}
if (/\bdossier_id\b/.test(liensCabinet)) {
  fail("contact_liens_cabinet : un lien de l'annuaire ne porte pas le dossier");
}
if (!/\bnom\b/.test(contactsCabinet) || !/\bsiren\b/.test(contactsCabinet)) {
  fail("contacts_cabinet : nom et SIREN requis (annuaire commun)");
}
if (!/\bnature_annuaire\b/.test(contactsCabinet) || !/\breferentiel_id\b/.test(contactsCabinet)) {
  fail("contacts_cabinet : nature_annuaire et referentiel_id requis (organismes)");
}
const instancesPublics = blocFlux("dossier_instances_publics");
if (/JOIN\s+dossiers/i.test(instancesPublics)) {
  fail("dossier_instances_publics : JOIN dossiers interdit");
}
if (!/visibilite\s*=\s*'public'/.test(instancesPublics)) {
  fail("dossier_instances_publics : filtre public requis");
}
const instancesRestreints = blocFlux("restreint:dossier_instances");
if (/JOIN\s+dossiers/i.test(instancesRestreints)) {
  fail("restreint:dossier_instances : JOIN dossiers interdit");
}
if (!/groupe_acces_membres/.test(instancesRestreints)) {
  fail("restreint:dossier_instances : JOIN groupe_acces_membres requis");
}
if (!/auth\.user_id\(\)/.test(instancesRestreints)) {
  fail("restreint:dossier_instances : auth.user_id() requis");
}
if (/secret_ref|mot_de_passe|imap_password/i.test(yaml)) {
  fail("sync-config : identifiant de messagerie exposé");
}
const comptes = blocFlux("comptes_nominatifs");
if (!/type_compte\s*=\s*'nominatif'/.test(comptes)) {
  fail("comptes_nominatifs : type nominatif requis");
}
if (!/titulaire_id::text\s*=\s*auth\.user_id\(\)/.test(comptes)) {
  fail("comptes_nominatifs : titulaire = auth.user_id() requis");
}
if (/secret_ref/.test(comptes)) fail("comptes_nominatifs : secret_ref interdit");
if (/etat_connexion|derniere_releve|serveur_indisponible|corps_indexes|empreinte_refus/.test(comptes)) {
  fail("comptes_nominatifs : état technique interdit dans le flux (GET /messagerie/sante)");
}

for (const nom of ["messages_publics", "restreint:messages", "messages_a_classer", "messages_nominatifs", "messages_boites_partagees"]) {
  if (!/texte_brut/.test(blocFlux(nom))) fail(`${nom} : texte_brut requis`);
}
const messagesPublics = blocFlux("messages_publics");
if (!/dossier_id IS NOT NULL/.test(messagesPublics)) {
  fail("messages_publics : dossier classé seulement (le nominatif a son flux)");
}
const aClasser = blocFlux("messages_a_classer");
if (/JOIN/i.test(aClasser)) fail("messages_a_classer : jointure interdite");
if (!/dossier_id IS NULL/.test(aClasser) || !/titulaire_id IS NULL/.test(aClasser)) {
  fail("messages_a_classer : boîte de classement sans titulaire");
}
if (!/boite_partagee\s*=\s*false/.test(aClasser)) {
  fail("messages_a_classer : une boîte partagée ne passe pas par « À classer » du cabinet");
}
const partages = blocFlux("messages_boites_partagees");
if (!/JOIN membres_boite_partagee ON messages\.compte_id = membres_boite_partagee\.compte_id/.test(partages)) {
  fail("messages_boites_partagees : jointure sur les membres de la boîte requise");
}
if (!/membres_boite_partagee\.utilisateur_texte\s*=\s*auth\.user_id\(\)/.test(partages)) {
  fail("messages_boites_partagees : membre = auth.user_id() requis");
}
if (!/messages\.visibilite\s*=\s*'public'/.test(partages)) {
  fail("messages_boites_partagees : un mail classé en dossier restreint suit les droits du dossier");
}
const comptesPartages = blocFlux("comptes_partages");
if (!/membres_boite_partagee\.utilisateur_texte\s*=\s*auth\.user_id\(\)/.test(comptesPartages)) {
  fail("comptes_partages : membre = auth.user_id() requis");
}
if (/secret|hote|empreinte_refus/.test(comptesPartages)) fail("comptes_partages : identifiant de serveur interdit");
if (/etat_connexion|derniere_releve|serveur_indisponible|corps_indexes/.test(comptesPartages)) {
  fail("comptes_partages : état technique interdit dans le flux (GET /messagerie/sante)");
}
for (const nom of ["messages_publics", "restreint:messages", "messages_a_classer", "messages_nominatifs", "messages_boites_partagees"]) {
  if (!/messages\.arrivee_seq, messages\.arrivee_notifiable/.test(blocFlux(nom))) {
    fail(`${nom} : colonnes d'arrivée (notification de bureau) requises`);
  }
}
for (const nom of ["messages_publics", "restreint:messages", "messages_a_classer", "messages_nominatifs", "messages_boites_partagees"]) {
  if (!/messages\.date_entete::text AS date_entete/.test(blocFlux(nom))) {
    fail(`${nom} : date d'en-tête (messages.date_entete) requise, distincte de cree_le (arrivée)`);
  }
  if (!/messages\.cree_le::text AS cree_le/.test(blocFlux(nom))) {
    fail(`${nom} : date d'arrivée (cree_le) requise`);
  }
}
const nominatifs = blocFlux("messages_nominatifs");
if (/JOIN/i.test(nominatifs)) fail("messages_nominatifs : jointure interdite (un seau par titulaire)");
if (!/titulaire_id::text\s*=\s*auth\.user_id\(\)/.test(nominatifs)) {
  fail("messages_nominatifs : titulaire = auth.user_id() requis");
}

const schema = readFileSync(join(root, "apps/poste/src/sync/AppSchema.ts"), "utf8");
for (const table of [
  "dossiers",
  "parties",
  "repertoires",
  "documents",
  "document_versions",
  "temps_saisis",
  "brouillons_facture",
  "taux_horaires",
  "intercalaires_personnalises",
  "intercalaire_elements",
  "contacts",
  "contact_coordonnees",
  "contact_liens",
  "qualites",
  "modeles_arborescence",
  "modele_sous_chemises",
  "factures",
  "facture_encaissements",
  "contact_notes",
  "dossier_intervenants",
  "dossier_liens",
  "agenda_elements",
  "messages",
  "comptes_mail",
]) {
  if (!new RegExp(`\\b${table}\\b`).test(schema)) fail(`AppSchema : table ${table} absente`);
}
if (!/texte_brut/.test(schema)) fail("AppSchema : texte_brut absent");

// Les deux flux de l'agenda portent exactement les colonnes de la table locale.
const colonnesLocales = [
  ...(schema.match(/const agendaElements = new Table\(\s*\{([\s\S]*?)\n  \}/)?.[1] ?? "").matchAll(
    /^    (\w+): column\./gm,
  ),
].map((m) => m[1]);
if (colonnesLocales.length === 0) fail("AppSchema : colonnes d'agenda_elements illisibles");
for (const flux of ["agenda_publics", "restreint:agenda_elements"]) {
  const selection = (blocFlux(flux).match(/SELECT([\s\S]*?)\bFROM\b/i) ?? ["", ""])[1];
  const colonnes = selection.split(",").map((c) => c.trim().match(/(\w+)$/)?.[1]);
  const attendues = ["id", ...colonnesLocales];
  const ecarts = [
    ...attendues.filter((c) => !colonnes.includes(c)),
    ...colonnes.filter((c) => !attendues.includes(c)),
  ];
  if (ecarts.length > 0) fail(`${flux} et AppSchema diffèrent : ${ecarts.join(", ")}`);
}

const doc = readFileSync(join(root, "docs/sync-streams.md"), "utf8");
if (!/edition:\s*3|édition 3/i.test(doc)) fail("docs/sync-streams.md : édition 3 absente");

/** Compte les tables d'un FROM…JOIN (contrat ≤ 2 tables par requête). */
function compterTables(sql) {
  const from = [...sql.matchAll(/\bFROM\s+([a-z_][a-z0-9_]*)/gi)].map((m) => m[1].toLowerCase());
  const joins = [...sql.matchAll(/\bJOIN\s+([a-z_][a-z0-9_]*)/gi)].map((m) => m[1].toLowerCase());
  return new Set([...from, ...joins]).size;
}

/**
 * Flux propre à son titulaire (J11, invitations reçues par mail) : un collaborateur ne reçoit
 * jamais l'invitation d'un autre (invariant S5). Renvoie les manquements du bloc ; vide s'il est
 * conforme.
 */
function manquementsInvitations(bloc) {
  const manques = [];
  if (!/\bFROM invitations_agenda\b/.test(bloc)) manques.push("table invitations_agenda requise");
  if (!/titulaire_id::text\s*=\s*auth\.user_id\(\)/.test(bloc)) {
    manques.push("filtre titulaire_id = auth.user_id() requis (un seul titulaire par invitation)");
  }
  if (!/cabinet_id::text\s*=\s*auth\.parameter\('cabinet_id'\)/.test(bloc)) {
    manques.push("cabinet du jeton requis");
  }
  if (/\bJOIN\b/i.test(bloc)) manques.push("jointure interdite (un bucket par titulaire)");
  const colonnes = (bloc.match(/SELECT([\s\S]*?)\bFROM\b/i) ?? ["", ""])[1];
  if (/\bcompte_id\b|\breponse_envoi_id\b/.test(colonnes)) {
    manques.push("colonne interne exposée au poste (boîte de réception, envoi de la file)");
  }
  for (const colonne of ["debut_utc", "fin_utc", "message_id", "reponse"]) {
    if (!new RegExp(`\\b${colonne}\\b`).test(colonnes)) manques.push(`colonne ${colonne} requise`);
  }
  return manques;
}

const invitations = blocFlux("invitations_titulaire");
{
  const reel = manquementsInvitations(invitations);
  if (reel.length > 0) fail(`invitations_titulaire : ${reel.join(" ; ")}`);
  // Essais négatifs : le même contrôle refuse chaque dérive du flux.
  const filtreTitulaire = /titulaire_id::text = auth\.user_id\(\)/;
  const derives = {
    "sans filtre de titulaire": invitations.replace(filtreTitulaire, "TRUE"),
    "filtre sur un autre champ que le titulaire": invitations.replace(
      filtreTitulaire,
      "titulaire_id IS NOT NULL",
    ),
    "avec jointure": invitations.replace(
      "FROM invitations_agenda",
      "FROM invitations_agenda INNER JOIN utilisateurs ON utilisateurs.id = invitations_agenda.titulaire_id",
    ),
    "boîte de réception exposée": invitations.replace("revision,", "revision, compte_id,"),
    "envoi de la file exposé": invitations.replace("revision,", "revision, reponse_envoi_id,"),
    "instant UTC retiré": invitations.replace("debut_utc, ", ""),
    "sans cabinet": invitations.replace(/AND cabinet_id::text = auth\.parameter\('cabinet_id'\)/, ""),
  };
  for (const [nom, bloc] of Object.entries(derives)) {
    if (bloc === invitations) fail(`essai négatif invitations_titulaire (${nom}) : dérive non appliquée`);
    if (manquementsInvitations(bloc).length === 0) {
      fail(`essai négatif invitations_titulaire (${nom}) : le contrôle n'a pas refusé la dérive`);
    }
  }
}

/**
 * Flux propre à son auteur (J11, brouillons de message) : un collaborateur ne reçoit jamais le
 * brouillon d'un autre (invariant S5). Renvoie les manquements du bloc ; vide s'il est conforme.
 */
function manquementsBrouillons(bloc) {
  const manques = [];
  if (!/\bFROM brouillons_message\b/.test(bloc)) manques.push("table brouillons_message requise");
  if (!/auteur_id::text\s*=\s*auth\.user_id\(\)/.test(bloc)) {
    manques.push("filtre auteur_id = auth.user_id() requis (un seul auteur par brouillon)");
  }
  if (!/cabinet_id::text\s*=\s*auth\.parameter\('cabinet_id'\)/.test(bloc)) {
    manques.push("cabinet du jeton requis");
  }
  if (/\bJOIN\b/i.test(bloc)) manques.push("jointure interdite (un seau par auteur)");
  if (!/imap_etat\s*<>\s*'a_retirer'/.test(bloc)) {
    manques.push("un brouillon supprimé ou envoyé (a_retirer) doit quitter le flux");
  }
  const colonnes = (bloc.match(/SELECT([\s\S]*?)\bFROM\b/i) ?? ["", ""])[1];
  if (/\bimap_etat\b|\bimap_maj_le\b|\bexpediteur\b|\bcontenu\b/.test(colonnes)) {
    manques.push("colonne interne ou binaire exposée au poste");
  }
  if (!/\bpieces_texte\b/.test(colonnes)) manques.push("résumé des pièces (pieces_texte) requis");
  return manques;
}

const brouillons = blocFlux("brouillons_titulaire");
{
  const reel = manquementsBrouillons(brouillons);
  if (reel.length > 0) fail(`brouillons_titulaire : ${reel.join(" ; ")}`);
  // Essais négatifs : le même contrôle refuse chaque dérive du flux.
  const filtreAuteur = /auteur_id::text = auth\.user_id\(\)/;
  const derives = {
    "sans filtre d'auteur": brouillons.replace(filtreAuteur, "TRUE"),
    "filtre sur un autre champ que l'auteur": brouillons.replace(filtreAuteur, "auteur_id IS NOT NULL"),
    "avec jointure": brouillons.replace(
      "FROM brouillons_message",
      "FROM brouillons_message INNER JOIN utilisateurs ON utilisateurs.id = brouillons_message.auteur_id",
    ),
    "état IMAP exposé": brouillons.replace("revision,", "revision, imap_etat,"),
    "contenu binaire exposé": brouillons.replace("revision,", "revision, contenu,"),
    "brouillon retiré encore synchronisé": brouillons.replace("AND imap_etat <> 'a_retirer'", ""),
    "sans cabinet": brouillons.replace(/AND cabinet_id::text = auth\.parameter\('cabinet_id'\)/, ""),
  };
  for (const [nom, bloc] of Object.entries(derives)) {
    if (bloc === brouillons) fail(`essai négatif brouillons_titulaire (${nom}) : dérive non appliquée`);
    if (manquementsBrouillons(bloc).length === 0) {
      fail(`essai négatif brouillons_titulaire (${nom}) : le contrôle n'a pas refusé la dérive`);
    }
  }
}
if (/FROM brouillons_message_pieces/.test(yaml)) {
  fail("brouillons_message_pieces ne se synchronise jamais (contenu binaire)");
}

/**
 * Notes de la fiche d'annuaire (lot « Annuaire », écriture depuis le poste) : communes au cabinet, un seau
 * par cabinet, sans jointure ; elles portent l'auteur (id posé par le serveur) et la date de modification.
 * Le libellé de l'auteur se compose côté poste depuis l'identité du membre : pas de libellé calculé ici.
 * Un poste d'un autre cabinet n'en reçoit aucune ligne. Renvoie les manquements du bloc.
 */
function manquementsNotes(bloc) {
  const manques = [];
  if (!/\bFROM contact_notes\b/.test(bloc)) manques.push("table contact_notes requise");
  if (!/WHERE\s+cabinet_id::text\s*=\s*auth\.parameter\('cabinet_id'\)/.test(bloc)) {
    manques.push("cabinet du jeton requis (un seau par cabinet)");
  }
  if (/\bJOIN\b/i.test(bloc)) manques.push("jointure interdite (un seau par cabinet)");
  if (/\bdossier_id\b/.test(bloc)) manques.push("une note de fiche ne porte pas le dossier");
  const colonnes = (bloc.match(/SELECT([\s\S]*?)\bFROM\b/i) ?? ["", ""])[1];
  for (const colonne of ["texte", "auteur_id", "modifie_le", "revision"]) {
    if (!new RegExp(`\\b${colonne}\\b`).test(colonnes)) manques.push(`colonne ${colonne} requise`);
  }
  return manques;
}

const notes = blocFlux("contact_notes_cabinet");
{
  const reel = manquementsNotes(notes);
  if (reel.length > 0) fail(`contact_notes_cabinet : ${reel.join(" ; ")}`);
  const filtreCabinet = /WHERE cabinet_id::text = auth\.parameter\('cabinet_id'\)/;
  const derives = {
    "sans cabinet": notes.replace(filtreCabinet, "WHERE TRUE"),
    "avec jointure": notes.replace(
      "FROM contact_notes",
      "FROM contact_notes INNER JOIN contacts ON contacts.id = contact_notes.contact_id",
    ),
    "auteur retiré": notes.replace("auteur_id, ", ""),
    "date de modification retirée": notes.replace(/, modifie_le::text AS modifie_le/, ""),
  };
  for (const [nom, bloc] of Object.entries(derives)) {
    if (bloc === notes) fail(`essai négatif contact_notes_cabinet (${nom}) : dérive non appliquée`);
    if (manquementsNotes(bloc).length === 0) {
      fail(`essai négatif contact_notes_cabinet (${nom}) : le contrôle n'a pas refusé la dérive`);
    }
  }
}

const requetes = [...yaml.matchAll(/(?:^|\n)\s{4,}-\s*(SELECT[\s\S]*?)(?=\n\s{4}-\s*SELECT|\n\s{2}[a-z_]+:|\n*$)/gi)]
  .map((m) => m[1])
  .concat(
    [...yaml.matchAll(/\bquery:\s*(?:\|\s*\n([\s\S]*?)(?=\n\s{2}[a-z_]+:|\n*$)|([^\n]+))/gi)].map(
      (m) => (m[1] ?? m[2] ?? "").trim(),
    ),
  )
  .filter((q) => /\bSELECT\b/i.test(q))
  .concat([...requetesRestreintes(yaml).values()]);

if (requetes.length < 25) fail(`requêtes Sync Streams insuffisantes (${requetes.length})`);
for (const sql of requetes) {
  const n = compterTables(sql);
  if (n > 2) fail(`requête > 2 tables (${n}) : ${sql.slice(0, 80).replace(/\s+/g, " ")}…`);
}

const versions = readFileSync(join(root, "docs/versions.md"), "utf8");
if (!/powersync-service:1\.26\.1/.test(versions) && !/1\.26\.1/.test(compose)) {
  fail("service PowerSync ≥ 1.26.1 absent (compose / versions.md)");
}
if (!/GHSA-q6wc-xx4m-92fj/.test(versions)) {
  fail("docs/versions.md : avis GHSA-q6wc-xx4m-92fj requis (PLAN Migration Sync Streams)");
}
if (!/1\.23\.3/.test(versions)) {
  fail("docs/versions.md : correctif 1.23.3 requis");
}

if (existsSync(join(root, "instance/powersync/sync-rules.yaml"))) {
  fail("instance/powersync/sync-rules.yaml encore présent (legacy)");
}
if (existsSync(join(root, "docs/sync-rules.md"))) {
  fail("docs/sync-rules.md encore présent (remplacé par sync-streams.md)");
}

/**
 * Identité des membres du cabinet : un seau par cabinet, sans jointure, colonnes d'identité seulement. Aucun
 * secret (mot de passe haché, secret TOTP, codes de secours, jeton) ne descend jamais vers un poste.
 * Renvoie les manquements du bloc ; vide s'il est conforme.
 */
function manquementsUtilisateurs(bloc) {
  const manques = [];
  if (!/\bFROM utilisateurs\b/.test(bloc)) manques.push("table utilisateurs requise");
  if (!/WHERE\s+cabinet_id::text\s*=\s*auth\.parameter\('cabinet_id'\)/.test(bloc)) {
    manques.push("cabinet du jeton requis (un seau par cabinet)");
  }
  if (/\bJOIN\b/i.test(bloc)) manques.push("jointure interdite (un seau par cabinet)");
  const colonnes = (bloc.match(/SELECT([\s\S]*?)\bFROM\b/i) ?? ["", ""])[1];
  if (colonnes.includes("*")) manques.push("SELECT * interdit : colonnes d'identité explicites");
  if (/password|hash|totp|secret|secours|token|jeton|\brole\b/i.test(colonnes)) {
    manques.push("colonne secrète (ou de droits) exposée au poste");
  }
  for (const colonne of ["id", "cabinet_id", "email", "civilite", "prenom", "nom", "qualite", "barreau", "toque", "initiales", "actif"]) {
    if (!new RegExp(`\\b${colonne}\\b`).test(colonnes)) manques.push(`colonne ${colonne} requise`);
  }
  return manques;
}

const utilisateurs = blocFlux("utilisateurs_cabinet");
{
  const reel = manquementsUtilisateurs(utilisateurs);
  if (reel.length > 0) fail(`utilisateurs_cabinet : ${reel.join(" ; ")}`);
  const filtreCabinet = /WHERE cabinet_id::text = auth\.parameter\('cabinet_id'\)/;
  const derives = {
    "sans cabinet": utilisateurs.replace(filtreCabinet, "WHERE TRUE"),
    "avec jointure": utilisateurs.replace(
      "FROM utilisateurs",
      "FROM utilisateurs INNER JOIN cabinets ON cabinets.id = utilisateurs.cabinet_id",
    ),
    "mot de passe haché exposé": utilisateurs.replace("email,", "email, password_hash,"),
    "secret TOTP exposé": utilisateurs.replace("email,", "email, totp_secret_chiffre,"),
    "tous les champs": utilisateurs.replace(/SELECT id, [^F]*FROM/, "SELECT * FROM"),
    "rôle exposé": utilisateurs.replace("email,", "email, role,"),
    "identité retirée": utilisateurs.replace("prenom, nom, ", ""),
  };
  for (const [nom, bloc] of Object.entries(derives)) {
    if (bloc === utilisateurs) fail(`essai négatif utilisateurs_cabinet (${nom}) : dérive non appliquée`);
    if (manquementsUtilisateurs(bloc).length === 0) {
      fail(`essai négatif utilisateurs_cabinet (${nom}) : le contrôle n'a pas refusé la dérive`);
    }
  }
}
if (/password_hash|totp_secret|codes_secours/.test(yaml)) {
  fail("sync-config : un secret d'authentification ne se synchronise jamais");
}

/**
 * Identité du cabinet pour la facturation : un seau par cabinet, sans jointure, et seulement la dénomination et
 * l'indicateur « complète ». L'IBAN, le BIC, le SIREN, le n° de TVA, l'adresse et les conditions de paiement restent
 * sur le serveur (lus en ligne par `GET /cabinet/identite`). Renvoie les manquements du bloc.
 */
function manquementsIdentiteCabinet(bloc) {
  const manques = [];
  if (!/\bFROM identite_cabinet\b/.test(bloc)) manques.push("table identite_cabinet requise");
  if (!/WHERE\s+cabinet_id::text\s*=\s*auth\.parameter\('cabinet_id'\)/.test(bloc)) {
    manques.push("cabinet du jeton requis (un seau par cabinet)");
  }
  if (/\bJOIN\b/i.test(bloc)) manques.push("jointure interdite (un seau par cabinet)");
  const colonnes = (bloc.match(/SELECT([\s\S]*?)\bFROM\b/i) ?? ["", ""])[1];
  if (colonnes.includes("*")) manques.push("SELECT * interdit : colonnes explicites");
  if (/iban|bic|siren|tva|adresse|code_postal|ville|pays|mentions|delai|forme/i.test(colonnes)) {
    manques.push("détail de l'identité (IBAN, BIC, SIREN, TVA, adresse, conditions) exposé au poste");
  }
  for (const colonne of ["id", "cabinet_id", "denomination", "complete"]) {
    if (!new RegExp(`\\b${colonne}\\b`).test(colonnes)) manques.push(`colonne ${colonne} requise`);
  }
  return manques;
}

const identiteCabinet = blocFlux("identite_cabinet_cabinet");
{
  const reel = manquementsIdentiteCabinet(identiteCabinet);
  if (reel.length > 0) fail(`identite_cabinet_cabinet : ${reel.join(" ; ")}`);
  const derives = {
    "sans cabinet": identiteCabinet.replace(/WHERE cabinet_id::text = auth\.parameter\('cabinet_id'\)/, "WHERE TRUE"),
    "avec jointure": identiteCabinet.replace(
      "FROM identite_cabinet",
      "FROM identite_cabinet INNER JOIN cabinets ON cabinets.id = identite_cabinet.cabinet_id",
    ),
    "IBAN exposé": identiteCabinet.replace("denomination,", "denomination, iban,"),
    "BIC exposé": identiteCabinet.replace("denomination,", "denomination, bic,"),
    "SIREN exposé": identiteCabinet.replace("denomination,", "denomination, siren,"),
    "adresse exposée": identiteCabinet.replace("denomination,", "denomination, adresse_ligne,"),
    "tous les champs": identiteCabinet.replace(/SELECT [^F]*FROM/, "SELECT * FROM"),
    "indicateur retiré": identiteCabinet.replace(/CAST\(complete AS INTEGER\) AS complete, /, ""),
  };
  for (const [nom, bloc] of Object.entries(derives)) {
    if (bloc === identiteCabinet) fail(`essai négatif identite_cabinet_cabinet (${nom}) : dérive non appliquée`);
    if (manquementsIdentiteCabinet(bloc).length === 0) {
      fail(`essai négatif identite_cabinet_cabinet (${nom}) : le contrôle n'a pas refusé la dérive`);
    }
  }
}
if (/\bFROM facture_mentions\b/.test(yaml)) {
  fail("sync-config : les copies figées des identités d'une facture (facture_mentions) ne se synchronisent pas");
}
for (const nom of ["factures_publics", "restreint:factures"]) {
  const bloc = blocFlux(nom);
  for (const colonne of ["objet", "date_emission", "date_echeance"]) {
    if (!new RegExp(`\\b${colonne}\\b`).test(bloc)) fail(`${nom} : colonne ${colonne} requise (date et objet vers le poste)`);
  }
}

/** Boîte à classer, lue par tout le cabinet : l'identifiant d'un dossier restreint ne va qu'à ses membres. */
const SUGGESTION_TUE =
  "CASE WHEN messages.suggestion_restreinte THEN NULL ELSE messages.suggestion_dossier_id END AS suggestion_dossier_id";
/** L'état « suggestion » sans dossier dirait encore qu'il y en a un de fermé. */
const ETAT_TU = "CASE WHEN messages.suggestion_restreinte THEN 'a_classer' ELSE messages.etat_classement END AS etat_classement";
function manquementsSuggestion(config) {
  const manques = [];
  for (const nom of ["messages_publics", "restreint:messages", "messages_a_classer", "messages_nominatifs", "messages_boites_partagees"]) {
    const bloc = blocFlux(nom, config);
    const reste = bloc.replace(SUGGESTION_TUE, "").replace(ETAT_TU, "");
    if (!bloc.includes(SUGGESTION_TUE) || !bloc.includes(ETAT_TU) || /suggestion|etat_classement/.test(reste)) {
      manques.push(`${nom} : dossier restreint suggéré envoyé en clair, ou son existence`);
    }
  }
  const suggestions = blocFlux("restreint:suggestions_restreintes", config);
  for (const [requis, cause] of [
    [/INNER JOIN groupe_acces_membres ON suggestions_restreintes\.suggestion_groupe = groupe_acces_membres\.groupe_id/, "groupe du dossier suggéré"],
    [/groupe_acces_membres\.utilisateur_texte = auth\.user_id\(\)/, "membre du groupe"],
    [/titulaire_id IS NULL/, "boîte de classement seulement, jamais une boîte nominative"],
    [/boite_partagee = false/, "boîte de classement seulement, jamais une boîte partagée"],
  ]) {
    if (!requis.test(suggestions)) manques.push(`suggestions_restreintes : ${cause}`);
  }
  return manques;
}
{
  const reel = manquementsSuggestion(yaml);
  if (reel.length > 0) fail(reel.join(" ; "));
  const derives = {
    "suggestion en clair": yaml.replace(SUGGESTION_TUE, "messages.suggestion_dossier_id"),
    "état de suggestion en clair": yaml.replace(ETAT_TU, "messages.etat_classement"),
    "sans membre": yaml.replace(/(AS "suggestions_restreintes"[\s\S]*?)WHERE groupe_acces_membres\.utilisateur_texte = auth\.user_id\(\)/, "$1WHERE TRUE"),
    "boîte nominative": yaml.replace(/\n\s+AND suggestions_restreintes\.titulaire_id IS NULL/, ""),
  };
  for (const [nom, config] of Object.entries(derives)) {
    if (config === yaml) fail(`essai négatif suggestion (${nom}) : dérive non appliquée`);
    if (manquementsSuggestion(config).length === 0) fail(`essai négatif suggestion (${nom}) : le contrôle n'a pas refusé la dérive`);
  }
}

/** Les membres d'un dossier se tiennent par l'API : une recette qui les insère en base n'éprouve pas les droits. */
const INSERTION_DIRECTE = /INSERT\s+INTO\s+dossier_acces/iu;
if (!INSERTION_DIRECTE.test("INSERT\n  INTO dossier_acces (dossier_id)")) fail("contrôle des insertions directes : motif sans effet");
for (const nom of readdirSync(join(root, "tests/recette"), { recursive: true })) {
  if (/\.(?:mjs|js|ts|sql|py)$/u.test(nom) && INSERTION_DIRECTE.test(readFileSync(join(root, "tests/recette", nom), "utf8"))) {
    fail(`tests/recette/${nom} insère dans dossier_acces : passer par PUT /dossiers/{id}/membres/{utilisateur_id}`);
  }
}

console.log(
  "s5-sync-streams: OK — flux Sync Streams (cabinet, journal ×3, dossiers, parties, repertoires, documents, versions, temps, brouillons de facture, taux, intercalaires, éléments, brouillons de message propres à leur auteur)",
);
