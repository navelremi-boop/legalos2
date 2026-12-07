import { getPowerSyncDatabase } from "@/sync/database";

export type { LibelleStatutFacture } from "@/facturation/factureAffichage";
export { libelleStatutFacture, resteDuCentimes } from "@/facturation/factureAffichage";

/** Facture lue depuis la base locale (sync PowerSync). */
export type FactureCabinet = {
  id: string;
  dossierId: string | null;
  contactId: string | null;
  numero: string | null;
  objet: string | null;
  montantHtCentimes: number;
  montantTtcCentimes: number;
  type: string;
  encaisseCentimes: number;
  statut: string;
  dateEmission: string | null;
  dateEcheance: string | null;
  irrecouvrable: boolean;
  irrecouvrableMotif: string | null;
  irrecouvrableLe: string | null;
  statutPa: string | null;
  dossierNom: string | null;
  dossierReference: string | null;
  dossierChemise: string | null;
  clientNom: string | null;
};

type FactureLue = {
  id: string;
  dossier_id: string | null;
  contact_id: string | null;
  numero: string | number | null;
  objet: string | null;
  montant_ht_centimes: number | null;
  montant_ttc_centimes: number | null;
  type: string | null;
  statut: string | null;
  date_emission: string | null;
  date_echeance: string | null;
  irrecouvrable: number | null;
  irrecouvrable_motif: string | null;
  irrecouvrable_le: string | null;
  statut_pa: string | null;
  encaisse_centimes: number | null;
  dossier_nom: string | null;
  dossier_reference: string | null;
  dossier_chemise: string | null;
  client_nom: string | null;
};

/**
 * Toutes les factures du cabinet présentes en local, avec encaissements et libellés de dossier / client.
 */
export async function lireFacturesCabinet(): Promise<FactureCabinet[]> {
  const database = await getPowerSyncDatabase();
  const lignes = await database.getAll<FactureLue>(
    `SELECT f.id AS id,
            f.dossier_id AS dossier_id,
            f.contact_id AS contact_id,
            f.numero AS numero,
            f.objet AS objet,
            f.montant_ht_centimes AS montant_ht_centimes,
            f.montant_ttc_centimes AS montant_ttc_centimes,
            f.type AS type,
            f.statut AS statut,
            f.date_emission AS date_emission,
            f.date_echeance AS date_echeance,
            f.irrecouvrable AS irrecouvrable,
            f.irrecouvrable_motif AS irrecouvrable_motif,
            f.irrecouvrable_le AS irrecouvrable_le,
            f.statut_pa AS statut_pa,
            COALESCE(SUM(e.montant_centimes), 0) AS encaisse_centimes,
            d.nom AS dossier_nom,
            d.reference AS dossier_reference,
            d.chemise AS dossier_chemise,
            c.nom AS client_nom
     FROM factures f
     LEFT JOIN facture_encaissements e ON e.facture_id = f.id
     LEFT JOIN dossiers d ON d.id = f.dossier_id
     LEFT JOIN contacts c ON c.id = f.contact_id
     GROUP BY f.id, f.dossier_id, f.contact_id, f.numero, f.objet, f.montant_ht_centimes, f.montant_ttc_centimes,
              f.type, f.statut, f.date_emission, f.date_echeance, f.irrecouvrable, f.irrecouvrable_motif,
              f.irrecouvrable_le, f.statut_pa, d.nom, d.reference, d.chemise, c.nom
     ORDER BY COALESCE(f.date_emission, '') DESC, f.id DESC`,
  );

  return lignes.map((ligne) => ({
    id: ligne.id,
    dossierId: ligne.dossier_id,
    contactId: ligne.contact_id,
    numero:
      ligne.numero === null || ligne.numero === "" ? null : String(ligne.numero),
    objet: ligne.objet,
    montantHtCentimes: ligne.montant_ht_centimes ?? 0,
    montantTtcCentimes: ligne.montant_ttc_centimes ?? 0,
    type: ligne.type ?? "facture",
    encaisseCentimes: ligne.encaisse_centimes ?? 0,
    statut: ligne.statut ?? "brouillon",
    dateEmission: ligne.date_emission,
    irrecouvrable: (ligne.irrecouvrable ?? 0) !== 0,
    irrecouvrableMotif: ligne.irrecouvrable_motif,
    irrecouvrableLe: ligne.irrecouvrable_le,
    statutPa: ligne.statut_pa,
    dateEcheance: ligne.date_echeance,
    dossierNom: ligne.dossier_nom,
    dossierReference: ligne.dossier_reference,
    dossierChemise: ligne.dossier_chemise,
    clientNom: ligne.client_nom,
  }));
}
