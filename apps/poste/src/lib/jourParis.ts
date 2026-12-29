/**
 * Le jour et l'heure à Paris : l'unique endroit du poste qui répond à « quel jour sommes-nous ? ».
 *
 * Un cabinet français raisonne en date civile d'Europe/Paris, quel que soit le fuseau de la machine et quel que soit le
 * jour UTC (entre minuit à Paris et 1 h ou 2 h du matin, UTC est encore la veille). Aucun autre fichier de production
 * ne lit `getFullYear`, `getMonth`, `getDate`, `getHours`, `getMinutes` ni ne coupe `toISOString()` : le contrôle
 * garde-fou de production du dépôt (`tests/recette/`, voir son en-tête) l'exige, avec un essai négatif.
 *
 * L'horloge est injectable : les tests figent l'instant, l'application passe l'horloge du système.
 */

/** Fournit l'instant présent ; les tests en passent une qui rend un instant fixe. */
export type Horloge = () => Date;

/** Horloge du système, valeur par défaut de l'application. */
export const horlogeSysteme: Horloge = () => new Date();

const FORMAT_PARIS = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Heure murale à Paris d'un instant : jour civil (AAAA-MM-JJ), heure (0 à 23) et minute (0 à 59). */
export function muralParis(instant: Date): { jour: string; heure: number; minute: number } {
  const parties = FORMAT_PARIS.formatToParts(instant);
  const lire = (type: Intl.DateTimeFormatPartTypes) => parties.find((partie) => partie.type === type)?.value ?? "";
  return {
    jour: `${lire("year")}-${lire("month")}-${lire("day")}`,
    heure: Number(lire("hour")),
    minute: Number(lire("minute")),
  };
}

/** Date civile (AAAA-MM-JJ) à Paris d'un instant. */
export function jourParis(instant: Date): string {
  return muralParis(instant).jour;
}

/** Heure murale à Paris d'un instant stocké en texte (« 2026-10-02 09:12:00+00 », « 2026-10-02T07:12:00Z »). */
export function muralParisDeTexte(instant: string): ReturnType<typeof muralParis> | null {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(instant.trim());
  if (m === null) return null;
  let decalage = m[3] ?? "Z";
  if (/^[+-]\d{2}$/.test(decalage)) decalage = `${decalage}:00`;
  else if (/^[+-]\d{4}$/.test(decalage)) decalage = `${decalage.slice(0, 3)}:${decalage.slice(3)}`;
  const date = new Date(`${m[1] ?? ""}T${m[2] ?? ""}${decalage}`);
  return Number.isNaN(date.getTime()) ? null : muralParis(date);
}

/** Jour civil à Paris d'un instant stocké en texte, ou d'une simple date, rendue telle quelle. Null si le texte n'est pas une date. */
export function jourParisDeTexte(instant: string | null | undefined): string | null {
  const texte = instant?.trim() ?? "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(texte)) return texte;
  return muralParisDeTexte(texte)?.jour ?? null;
}

/** Date civile du jour (AAAA-MM-JJ) à Paris. */
export function aujourdhuiParis(horloge: Horloge = horlogeSysteme): string {
  return jourParis(horloge());
}

/** Année civile à Paris d'un instant. */
export function anneeParis(instant: Date): number {
  return Number(muralParis(instant).jour.slice(0, 4));
}

/** Année civile en cours à Paris. */
export function anneeCouranteParis(horloge: Horloge = horlogeSysteme): number {
  return anneeParis(horloge());
}

/** Minutes écoulées depuis minuit à Paris (0 à 1439), selon l'heure murale : 23 h 30 vaut 1410, même le jour du changement d'heure. */
export function minutesDepuisMinuitParis(instant: Date): number {
  const mur = muralParis(instant);
  return mur.heure * 60 + mur.minute;
}

/** Minutes écoulées depuis minuit à Paris, à l'instant présent. */
export function minutesMaintenantParis(horloge: Horloge = horlogeSysteme): number {
  return minutesDepuisMinuitParis(horloge());
}

/** Heure murale à Paris d'un instant, « 9 h 05 » : le premier nombre n'a pas de zéro initial. */
export function heureMinuteParis(instant: Date): { heure: string; minute: string } {
  const mur = muralParis(instant);
  return { heure: String(mur.heure), minute: String(mur.minute).padStart(2, "0") };
}
