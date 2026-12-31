import {
  mailsDuContact,
  regrouperDossiers,
  type DossierFiche,
  type FactureFiche,
  type MailBrut,
  type MailFiche,
} from "@/contacts/historiqueFiche";
import type { NoteLue } from "@/contacts/signatureNote";
import { COLONNES_MONTANTS_DUS, type LigneMontantsDus } from "@/facturation/resteDu";
import { getPowerSyncDatabase } from "@/sync/database";

type DossierLu = {
  id: string;
  nom: string;
  qualite: string;
  reference: string | null;
  chemise: string | null;
};

/**
 * Dossiers où intervient le contact, une ligne par dossier. Les droits sont ceux de la synchronisation :
 * un dossier restreint ne descend pas sur le poste de qui n'y a pas accès.
 */
export async function lireDossiersContact(contactId: string): Promise<DossierFiche[]> {
  const database = await getPowerSyncDatabase();
  const lignes = await database.getAll<DossierLu>(
    `SELECT d.id AS id, d.nom AS nom, q.libelle AS qualite, d.reference AS reference, d.chemise AS chemise
     FROM dossier_intervenants i
     JOIN dossiers d ON d.id = i.dossier_id
     JOIN qualites q ON q.id = i.qualite_id
     WHERE i.contact_id = ?`,
    [contactId],
  );
  return regrouperDossiers(lignes);
}

/** Nombre de dossiers distincts par contact, pour le compteur de la liste. */
export async function compterDossiersParContact(): Promise<Map<string, number>> {
  const database = await getPowerSyncDatabase();
  const lignes = await database.getAll<{ contact_id: string; n: number }>(
    `SELECT contact_id AS contact_id, COUNT(DISTINCT dossier_id) AS n
     FROM dossier_intervenants
     GROUP BY contact_id`,
  );
  const map = new Map<string, number>();
  for (const ligne of lignes) map.set(ligne.contact_id, ligne.n);
  return map;
}

type FactureLue = LigneMontantsDus & {
  id: string;
  type: string | null;
  numero: number | string | null;
  montant_ttc_centimes: number | null;
  statut: string | null;
  objet: string | null;
  date_emission: string | null;
  irrecouvrable: number | null;
};

/** Factures et avoirs du client, avec leurs règlements déjà synchronisés. */
export async function lireFacturesContact(contactId: string): Promise<FactureFiche[]> {
  const database = await getPowerSyncDatabase();
  const lignes = await database.getAll<FactureLue>(
    `SELECT f.id AS id, f.type AS type, f.numero AS numero, f.montant_ttc_centimes AS montant_ttc_centimes, f.statut AS statut,
            f.irrecouvrable AS irrecouvrable, f.objet AS objet, f.date_emission AS date_emission,
            ${COLONNES_MONTANTS_DUS}
     FROM factures f
     WHERE f.contact_id = ?`,
    [contactId],
  );
  return lignes.map((ligne) => ({
    id: ligne.id,
    reference: ligne.numero === null || ligne.numero === "" ? null : String(ligne.numero),
    dateIso: ligne.date_emission,
    objet: ligne.objet?.trim() || null,
    ttcCentimes: ligne.montant_ttc_centimes ?? 0,
    avoir: ligne.type === "avoir",
    encaisseCentimes: ligne.encaisse_centimes,
    imputeCentimes: ligne.impute_centimes,
    annuleCentimes: ligne.annule_centimes,
    brouillon: ligne.statut !== "validee",
    irrecouvrable: (ligne.irrecouvrable ?? 0) !== 0,
  }));
}

type MailLu = {
  id: string;
  objet: string;
  expediteur: string;
  destinataires: string;
  etat: string;
  date_entete: string | null;
};

/**
 * Mails classés de la fiche. La base locale porte l'expéditeur (une adresse) et les destinataires À et Cc (adresses,
 * sans nom affiché ni copie cachée) : `noms` donne le nom des adresses de l'annuaire, les autres restent des adresses.
 */
export async function lireMailsClasses(
  emails: readonly string[],
  noms: ReadonlyMap<string, string> = new Map(),
): Promise<MailFiche[]> {
  const database = await getPowerSyncDatabase();
  const lignes = await database.getAll<MailLu>(
    `SELECT id, objet, expediteur, destinataires_texte AS destinataires, etat_classement AS etat, date_entete
     FROM messages
     WHERE etat_classement = 'classe'`,
  );
  const comptes = await database.getAll<{ adresse: string | null }>(`SELECT adresse FROM comptes_mail`);
  const bruts: MailBrut[] = lignes.map((ligne) => ({
    id: ligne.id,
    objet: ligne.objet,
    expediteur: ligne.expediteur,
    destinataires: ligne.destinataires,
    etat: ligne.etat,
    dateIso: ligne.date_entete === null || ligne.date_entete.trim() === "" ? null : ligne.date_entete,
  }));
  return mailsDuContact(
    bruts,
    emails,
    comptes.map((compte) => compte.adresse ?? "").filter((adresse) => adresse !== ""),
    noms,
  );
}

export async function lireNotesContact(contactId: string): Promise<NoteLue[]> {
  const database = await getPowerSyncDatabase();
  return database.getAll<NoteLue>(
    `SELECT id, texte, auteur_id, modifie_le, cree_le FROM contact_notes WHERE contact_id = ? ORDER BY cree_le`,
    [contactId],
  );
}
