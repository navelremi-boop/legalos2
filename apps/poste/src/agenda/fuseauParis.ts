/**
 * Heure murale Europe/Paris, y compris le changement d'heure.
 * Un rendez-vous est un instant absolu dont l'heure affichée à Paris est celle choisie.
 */

import { dateCivile } from "@/lib/format";
import { muralParis, muralParisDeTexte } from "@/lib/jourParis";

function partsParis(instant: Date): { jour: string; heure: number; minute: number } {
  return muralParis(instant);
}

/** Instant ISO dont le mur à Paris est ce jour et cette heure. */
export function instantPourHeureParis(jour: string, heure: number, minute: number): string {
  const [annee, mois, quantieme] = jour.split("-").map(Number);
  let utc = Date.UTC(annee ?? 0, (mois ?? 1) - 1, quantieme ?? 1, heure, minute);
  for (let essai = 0; essai < 4; essai += 1) {
    const mur = partsParis(new Date(utc));
    const [aa, mm, jj] = mur.jour.split("-").map(Number);
    const deltaJour =
      Date.UTC(annee ?? 0, (mois ?? 1) - 1, quantieme ?? 1) -
      Date.UTC(aa ?? 0, (mm ?? 1) - 1, jj ?? 1);
    const deltaMinute = heure * 60 + minute - (mur.heure * 60 + mur.minute);
    const delta = deltaJour + deltaMinute * 60 * 1000;
    if (delta === 0) break;
    utc += delta;
  }
  return new Date(utc).toISOString();
}

/** Date civile seule, heure murale sans fuseau, ou instant avec son décalage. */
const LISIBLE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ]([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(z|[+-]\d{2}(?::?\d{2})?)?)?$/iu;

/**
 * Jour civil et heure à afficher ; `null` : valeur illisible (date qui n'existe pas comprise).
 * Une chaîne sans fuseau est déjà une heure murale. Une chaîne avec fuseau
 * est convertie en mur Europe/Paris.
 */
export function composantesAffichees(
  valeur: string,
): { jour: string; heure: number | null; minute: number | null } | null {
  const lu = LISIBLE.exec(valeur.trim());
  const jour = lu?.[1];
  if (lu === null || jour === undefined || dateCivile(jour) === null) return null;
  if (lu[4] !== undefined) return muralParisDeTexte(valeur);
  return {
    jour,
    heure: lu[2] === undefined ? null : Number(lu[2]),
    minute: lu[3] === undefined ? null : Number(lu[3]),
  };
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/u;

/** La forme que l'instance accepte pour une date de l'agenda, et la seule que le poste écrit. */
export function estInstant(valeur: string): boolean {
  return INSTANT.test(valeur) && dateCivile(valeur) !== null;
}

/** Instant à enregistrer : une heure sans fuseau est celle de Paris. Lève si la valeur est illisible. */
export function instantAgenda(valeur: string): string {
  const texte = valeur.trim();
  if (estInstant(texte)) return texte;
  const mur = composantesAffichees(texte);
  if (mur === null || mur.heure === null || mur.minute === null) {
    throw new Error("Date illisible : choisissez un jour et une heure qui existent.");
  }
  return instantPourHeureParis(mur.jour, mur.heure, mur.minute);
}

/** Instant d'un jour et d'une heure choisis dans un formulaire (« 14:00 »), à l'heure de Paris. */
export function instantDeParis(jour: string, heure: string): string {
  if (jour < "1900") throw new Error("Date illisible : vérifiez l'année.");
  const instant = instantAgenda(`${jour}T${heure}`);
  const mur = murParis(instant);
  if (mur.jour !== jour || `${mur.heure}:${mur.minute}` !== heure) {
    throw new Error("Cette heure n'existe pas ce jour-là : on passe à l'heure d'été.");
  }
  return instant;
}

/** Mur Europe/Paris d'un instant ISO. */
export function murParis(instantIso: string): { jour: string; heure: string; minute: string } {
  const mur = partsParis(new Date(instantIso));
  return {
    jour: mur.jour,
    heure: String(mur.heure).padStart(2, "0"),
    minute: String(mur.minute).padStart(2, "0"),
  };
}
