/**
 * Calculs des diligences (hors composants). Hypothèses F0, F2 et F11.
 * Montants en centimes entiers ; quantité hors temps en millièmes (1,5 → 1500).
 */

/** HT temps passé : (minutes × taux) / 60, troncature. F0. */
export function htTempsCentimes(minutes: number, tauxCentimesHeure: number): number {
  return Math.trunc((minutes * tauxCentimesHeure) / 60);
}

/**
 * HT hors temps : quantité × prix unitaire, arrondi au centime le plus proche,
 * demi-centime vers le haut (+∞). F11.
 * `quantiteMilli` = quantité × 1000 (trois décimales au plus).
 */
export function htHorsTempsCentimes(quantiteMilli: number, prixUnitaireCentimes: number): number {
  const produit = quantiteMilli * prixUnitaireCentimes;
  // Demi-centime vers le haut (+∞) : floor((produit + 500) / 1000).
  return Math.floor((produit + 500) / 1000);
}

/** Remise : montant toujours négatif (valeur absolue du HT hors temps, signée −). */
export function htRemiseCentimes(quantiteMilli: number, prixUnitaireCentimes: number): number {
  const brut = htHorsTempsCentimes(Math.abs(quantiteMilli), Math.abs(prixUnitaireCentimes));
  return brut === 0 ? 0 : -Math.abs(brut);
}

/** TVA F2 : (base × taux_bp + 5 000) / 10 000. */
export function tvaCentimes(baseHtCentimes: i64Like, tauxBp: number): number {
  return Math.trunc((asInt(baseHtCentimes) * tauxBp + 5_000) / 10_000);
}

type i64Like = number;

function asInt(n: number): number {
  return Math.trunc(n);
}

export type LigneRegroupement = {
  nature: "honoraires" | "frais" | "debours";
  libelle: string;
  montantHtCentimes: number;
};

/**
 * Totaux d'une sélection : honoraires et frais soumis à TVA ; débours hors TVA.
 * Les lignes non facturables sont écartées du total HT taxable / TTC (comptées à part).
 */
export function totauxSelection(
  lignes: readonly LigneRegroupement[],
  tauxTvaBp: number,
): {
  honorairesHt: number;
  fraisHt: number;
  debours: number;
  totalHt: number;
  tva: number;
  totalTtc: number;
} {
  let honorairesHt = 0;
  let fraisHt = 0;
  let debours = 0;
  for (const l of lignes) {
    if (l.nature === "honoraires") honorairesHt += l.montantHtCentimes;
    else if (l.nature === "frais") fraisHt += l.montantHtCentimes;
    else debours += l.montantHtCentimes;
  }
  const taxable = honorairesHt + fraisHt;
  const tva = tvaCentimes(taxable, tauxTvaBp);
  const totalHt = taxable + debours;
  return {
    honorairesHt,
    fraisHt,
    debours,
    totalHt,
    tva,
    totalTtc: taxable + tva + debours,
  };
}

/** Quantité affichée / saisie → millièmes (au plus trois décimales). */
export function quantiteVersMilli(quantite: number): number | null {
  if (!Number.isFinite(quantite) || quantite === 0) return null;
  const milli = Math.round(quantite * 1000);
  if (Math.abs(quantite * 1000 - milli) > 1e-9) return null;
  return milli;
}

export function milliVersQuantite(milli: number): number {
  return milli / 1000;
}
