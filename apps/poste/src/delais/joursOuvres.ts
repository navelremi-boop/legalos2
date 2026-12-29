import { decalerJour, joursEntre } from "@/agenda/navigationAgenda";
import { estOuvrable, lireDate } from "@/delais/moteur";

const SEUIL_URGENCE = 2;

function ouvresApres(debut: string, fin: string): number {
  let nombre = 0;
  for (let jour = decalerJour(debut, 1); jour <= fin; jour = decalerJour(jour, 1)) {
    if (estOuvrable(lireDate(jour))) nombre += 1;
  }
  return nombre;
}

/** Jours ouvrés après aujourd'hui, jour de l'échéance compris ; 0 le jour même, négatif si elle est dépassée. */
export function joursOuvresRestants(aujourdhui: string, echeance: string): number {
  return echeance < aujourdhui
    ? Math.min(-1, -ouvresApres(echeance, aujourdhui))
    : ouvresApres(aujourdhui, echeance);
}

/** Rouge à deux jours ouvrés ou moins (cahier des charges § 7.4) : la seule règle d'urgence de l'application. */
export function estUrgent(aujourdhui: string, echeance: string): boolean {
  // Un mois compte toujours plus de deux jours ouvrés, et une année saisie de travers en compterait des milliers.
  if (joursEntre(aujourdhui, echeance) > 31) return false;
  return echeance < aujourdhui || joursOuvresRestants(aujourdhui, echeance) <= SEUIL_URGENCE;
}
