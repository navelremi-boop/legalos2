/**
 * Taux de TVA du cabinet : points de base (2 000 = 20,00 %), jamais inventé sur le poste.
 *
 * Il se saisit dans Réglages → Identité du cabinet (`identite_cabinet.taux_tva_bp`). La section
 * « Taux et facturation » n'est pas ouverte. Le serveur refuse la création et la validation d'une facture
 * tant qu'il manque ; le poste n'envoie plus de littéral.
 */

/** Points de base : 0 = 0 %, 10 000 = 100,00 %. */
export const TAUX_TVA_BP_MAX = 10_000;

/**
 * Pourcentage saisi (ex. « 20 », « 20,00 », « 5,5 ») → points de base, ou `null` si illisible ou hors borne.
 * Deux décimales au plus ; arrondi au point de base le plus proche.
 */
export function tauxTvaBpDepuisPourcent(saisie: string): number | null {
  const brut = saisie.trim().replace(/\s*%\s*$/u, "").trim().replace(",", ".");
  if (brut === "" || !/^\d+(?:\.\d{1,2})?$/u.test(brut)) return null;
  const bp = Math.round(Number(brut) * 100);
  if (!Number.isInteger(bp) || bp < 0 || bp > TAUX_TVA_BP_MAX) return null;
  return bp;
}

/** Points de base → pourcentage affiché (virgule française, sans zéro superflu après la virgule). */
export function pourcentDepuisTauxTvaBp(bp: number): string {
  if (!Number.isInteger(bp) || bp < 0 || bp > TAUX_TVA_BP_MAX) return "";
  const entier = Math.trunc(bp / 100);
  const cents = Math.abs(bp % 100);
  if (cents === 0) return String(entier);
  if (cents % 10 === 0) return `${String(entier)},${String(cents / 10)}`;
  return `${String(entier)},${String(cents).padStart(2, "0")}`;
}

/** Message de refus quand le taux du cabinet manque (aligné sur l'API). */
export function messageSansTauxTvaCabinet(): string {
  return "Le taux de TVA du cabinet n'est pas renseigné. Renseignez-le dans Réglages, Identité du cabinet.";
}
