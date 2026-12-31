import { COLONNES_MONTANTS_DUS, type LigneMontantsDus, type MontantsDus } from "@/facturation/resteDu";
import { getPowerSyncDatabase } from "@/sync/database";

export type { LibelleStatutFacture } from "@/facturation/factureAffichage";
export { libelleStatutFacture } from "@/facturation/factureAffichage";

/** Facture lue depuis la base locale (sync PowerSync). */
export type FactureCabinet = MontantsDus & {
  id: string;
  dossierId: string | null;
  contactId: string | null;
  numero: string | null;
  objet: string | null;
  montantHtCentimes: number;
  dateEmission: string | null;
  dateEcheance: string | null;
  irrecouvrableMotif: string | null;
  irrecouvrableLe: string | null;
  statutPa: string | null;
  statutPaMotif: string | null;
  statutPaLe: string | null;
  /** Motif du refus d'un règlement par la plateforme agréée ; nul si aucun n'est refusé. */
  reglementRefuse: string | null;
  dossierNom: string | null;
  dossierReference: string | null;
  dossierChemise: string | null;
  clientNom: string | null;
};

type FactureLue = LigneMontantsDus & {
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
  statut_pa_motif: string | null;
  statut_pa_le: string | null;
  reglement_refuse: string | null;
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
            f.statut_pa_motif AS statut_pa_motif,
            f.statut_pa_le AS statut_pa_le,
            (SELECT MAX(r.transmission_motif) FROM facture_encaissements r
             WHERE r.facture_id = f.id AND r.transmission = 'refuse') AS reglement_refuse,
            ${COLONNES_MONTANTS_DUS},
            d.nom AS dossier_nom,
            d.reference AS dossier_reference,
            d.chemise AS dossier_chemise,
            c.nom AS client_nom
     FROM factures f
     LEFT JOIN dossiers d ON d.id = f.dossier_id
     LEFT JOIN contacts c ON c.id = f.contact_id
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
    encaisseCentimes: ligne.encaisse_centimes,
    imputeCentimes: ligne.impute_centimes,
    annuleCentimes: ligne.annule_centimes,
    statut: ligne.statut ?? "brouillon",
    dateEmission: ligne.date_emission,
    irrecouvrable: (ligne.irrecouvrable ?? 0) !== 0,
    irrecouvrableMotif: ligne.irrecouvrable_motif,
    irrecouvrableLe: ligne.irrecouvrable_le,
    statutPa: ligne.statut_pa,
    statutPaMotif: ligne.statut_pa_motif,
    statutPaLe: ligne.statut_pa_le,
    reglementRefuse: ligne.reglement_refuse,
    dateEcheance: ligne.date_echeance,
    dossierNom: ligne.dossier_nom,
    dossierReference: ligne.dossier_reference,
    dossierChemise: ligne.dossier_chemise,
    clientNom: ligne.client_nom,
  }));
}
