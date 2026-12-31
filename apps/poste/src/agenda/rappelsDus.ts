import { estInstant } from "@/agenda/fuseauParis";
import { libelleQuand, libelleType } from "@/agenda/libellesAgenda";
import { DATE_A_VERIFIER, estPerimee, type CalculRange } from "@/delais/echeanceCalculee";
import { jourParis } from "@/lib/jourParis";

/** Un rappel est suivi par élément et par instant : déplacé, il sonne de nouveau. */
export function cleRappel(id: string, rappelLe: string): string {
  return `${id} ${new Date(rappelLe).toISOString()}`;
}

/** Second texte de la notification : « Audience, mercredi 30 décembre, 14 h 00 ». */
export function corpsRappel(
  ligne: { type_element: string } & CalculRange,
  maintenant: Date,
): string {
  const corps = `${libelleType(ligne)}, ${libelleQuand(ligne.debut, jourParis(maintenant))}`;
  return estPerimee(ligne) ? `${corps}. ${DATE_A_VERIFIER}` : corps;
}

const UN_JOUR_MS = 86_400_000;

/**
 * Un rappel sert tant que l'élément est à venir, ou dans les vingt-quatre heures. Au-delà, il ne sonne plus : un poste
 * neuf, ou resté longtemps éteint, signalerait d'un coup tous les éléments passés.
 */
function utile(debut: string, rappel: number, maintenant: number): boolean {
  return maintenant - rappel <= UN_JOUR_MS || (estInstant(debut) && Date.parse(debut) > maintenant);
}

/**
 * Rappels échus et pas encore signalés sur ce poste. `emis` : clé vers instant de l'émission. Les émissions d'avant ce
 * suivi ont pour clé l'identifiant seul : elles valent pour les rappels échus à ce moment-là, qui ne sonnent pas deux fois.
 */
export function rappelsDus<T extends { id: string; debut: string; rappel_le: string }>(
  candidats: readonly T[],
  emis: ReadonlyMap<string, string>,
  maintenant: Date,
): T[] {
  return candidats.filter(({ id, debut, rappel_le }) => {
    if (!estInstant(rappel_le)) return false;
    const instant = Date.parse(rappel_le);
    if (instant > maintenant.getTime() || emis.has(cleRappel(id, rappel_le))) return false;
    if (!utile(debut, instant, maintenant.getTime())) return false;
    const ancienne = emis.get(id);
    return ancienne === undefined || instant > Date.parse(ancienne);
  });
}
