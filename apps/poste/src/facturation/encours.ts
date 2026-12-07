/** Encours et impayés par ancienneté (PLAN Facturation, suite). */

export type TrancheAnciennete = "0-30" | "31-60" | "61-90" | "90+";

export type FactureEncours = {
  id: string;
  /** Date d'échéance AAAA-MM-JJ ; absente → hors tranches d'âge (reste dans le total). */
  dateEcheance: string | null;
  montantTtcCentimes: number;
  encaisseCentimes: number;
  /** Sortie de l'encours sans avoir. */
  irrecouvrable?: boolean;
};

export type BucketEncours = {
  tranche: TrancheAnciennete;
  montantCentimes: number;
  nombre: number;
};

export type SyntheseEncours = {
  totalCentimes: number;
  buckets: BucketEncours[];
};

function joursDepuisEcheance(echeance: string, aujourdhui: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(echeance) || !/^\d{4}-\d{2}-\d{2}$/.test(aujourdhui)) {
    return null;
  }
  const e = Date.parse(`${echeance}T12:00:00Z`);
  const a = Date.parse(`${aujourdhui}T12:00:00Z`);
  if (Number.isNaN(e) || Number.isNaN(a)) return null;
  return Math.floor((a - e) / 86_400_000);
}

function tranchePour(jours: number): TrancheAnciennete {
  if (jours <= 30) return "0-30";
  if (jours <= 60) return "31-60";
  if (jours <= 90) return "61-90";
  return "90+";
}

/**
 * Total = somme des restes dus (factures − encaissements), hors irrécouvrables.
 * Tranches d'âge sur les factures échues (jours depuis l'échéance, positif).
 * Une facture non échue ou sans échéance compte dans le total mais pas dans les buckets.
 */
export function encoursParAnciennete(
  factures: readonly FactureEncours[],
  aujourdhui: string,
): SyntheseEncours {
  const buckets: Record<TrancheAnciennete, BucketEncours> = {
    "0-30": { tranche: "0-30", montantCentimes: 0, nombre: 0 },
    "31-60": { tranche: "31-60", montantCentimes: 0, nombre: 0 },
    "61-90": { tranche: "61-90", montantCentimes: 0, nombre: 0 },
    "90+": { tranche: "90+", montantCentimes: 0, nombre: 0 },
  };
  let total = 0;
  for (const facture of factures) {
    if (facture.irrecouvrable) continue;
    const reste = Math.max(0, facture.montantTtcCentimes - facture.encaisseCentimes);
    if (reste <= 0) continue;
    total += reste;
    if (!facture.dateEcheance) continue;
    const jours = joursDepuisEcheance(facture.dateEcheance, aujourdhui);
    if (jours === null || jours < 0) continue;
    const tranche = tranchePour(jours);
    buckets[tranche].montantCentimes += reste;
    buckets[tranche].nombre += 1;
  }
  return {
    totalCentimes: total,
    buckets: [buckets["0-30"], buckets["31-60"], buckets["61-90"], buckets["90+"]],
  };
}
