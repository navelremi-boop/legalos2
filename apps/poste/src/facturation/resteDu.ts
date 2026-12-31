/**
 * Reste dû d'une facture : l'unique calcul du poste, pour le Tableau de bord, la liste, le dossier et la fiche contact.
 * Mêmes règles que l'instance (`crates/api/src/reglements.rs`).
 */

export type MontantsDus = {
  /** `facture` ou `avoir`. */
  type: string;
  statut: string;
  montantTtcCentimes: number;
  encaisseCentimes: number;
  /** Provisions déjà réglées, imputées sur la facture. */
  imputeCentimes: number;
  /** Avoirs validés qui corrigent la facture. */
  annuleCentimes: number;
  irrecouvrable: boolean;
};

/** Colonnes des trois montants, pour une requête sur `factures f`. */
export const COLONNES_MONTANTS_DUS = `
  COALESCE(f.provisions_imputees_centimes, 0) AS impute_centimes,
  (SELECT COALESCE(SUM(e.montant_centimes), 0) FROM facture_encaissements e WHERE e.facture_id = f.id) AS encaisse_centimes,
  (SELECT COALESCE(SUM(a.montant_ttc_centimes), 0) FROM factures a
   WHERE a.facture_origine_id = f.id AND a.type = 'avoir' AND a.statut = 'validee') AS annule_centimes`;

export type LigneMontantsDus = { impute_centimes: number; encaisse_centimes: number; annule_centimes: number };

/** Entièrement annulée par avoir. */
export function estAnnulee(facture: Pick<MontantsDus, "annuleCentimes" | "montantTtcCentimes">): boolean {
  return facture.annuleCentimes > 0 && facture.annuleCentimes >= facture.montantTtcCentimes;
}

/** Jamais négatif ; zéro pour un avoir, un brouillon ou une créance irrécouvrable. */
export function resteDuCentimes(facture: MontantsDus): number {
  if (facture.type === "avoir" || facture.statut !== "validee" || facture.irrecouvrable) return 0;
  const { montantTtcCentimes, imputeCentimes, encaisseCentimes, annuleCentimes } = facture;
  return Math.max(0, montantTtcCentimes - imputeCentimes - encaisseCentimes - annuleCentimes);
}
