/**
 * Taux horaire applicable à une saisie de temps : jamais de valeur inventée.
 *
 * Précédence, du plus précis au plus général :
 *   1. le taux indiqué sur la saisie elle-même (champ « Taux, euros par heure » du formulaire) ;
 *   2. le dernier taux enregistré pour le cabinet (table `taux_horaires`, sans dossier).
 * Aucun des deux : la saisie est refusée, avec un message qui dit où renseigner un taux. Le poste ne propose aucun taux
 * de repli et n'en suppose aucun.
 *
 * Les taux propres à un dossier, à un client ou à un intervenant existent dans la table `taux_horaires` mais ne sont
 * pas lus par le poste aujourd'hui : ils ne figurent pas dans cette précédence.
 */

export type OrigineTauxHoraire = "saisie" | "cabinet";

/**
 * Où la saisie se fait, donc où l'utilisateur peut renseigner le taux :
 * `formulaire` : le formulaire « Saisir du temps », qui porte un champ de taux ;
 * `automatique` : le chronomètre ou le temps tiré d'un mail, qui n'ont pas de champ de taux.
 */
export type ContexteSaisieTemps = "formulaire" | "automatique";

export type ResultatTauxHoraire =
  | { ok: true; centimes: number; origine: OrigineTauxHoraire }
  | { ok: false; message: string };

function estTauxValide(valeur: number | null | undefined): valeur is number {
  return typeof valeur === "number" && Number.isInteger(valeur) && valeur > 0;
}

/**
 * Message de refus quand aucun taux n'est applicable. Il ne nomme que des endroits qui existent à l'écran : le champ de
 * taux du formulaire « Saisir du temps ». La section « Taux et facturation » des Réglages n'est pas ouverte
 * (`sectionsReglages.ts`) : elle n'est pas citée, un test le vérifie. Quand elle s'ouvrira, ce message la nommera.
 */
export function messageSansTauxHoraire(contexte: ContexteSaisieTemps): string {
  if (contexte === "formulaire") {
    return "Aucun taux horaire n'est renseigné. Indiquez-le en euros par heure dans le champ « Taux, euros par heure » de cette saisie.";
  }
  return (
    "Aucun taux horaire n'est enregistré pour le cabinet. " +
    "Saisissez ce temps depuis l'écran Temps, « Saisir du temps », en indiquant le taux dans le champ « Taux, euros par heure »."
  );
}

/** Résout le taux d'une saisie selon la précédence ; refuse, avec un message en français, quand aucun taux ne s'applique. */
export function resoudreTauxHoraire(entree: {
  /** Taux indiqué sur la saisie, en centimes par heure ; absent ou nul quand rien d'exploitable n'a été saisi. */
  saisiCentimes?: number | null;
  /** Dernier taux enregistré pour le cabinet, en centimes par heure ; absent ou nul quand il n'y en a pas. */
  cabinetCentimes?: number | null;
  contexte: ContexteSaisieTemps;
}): ResultatTauxHoraire {
  if (estTauxValide(entree.saisiCentimes)) return { ok: true, centimes: entree.saisiCentimes, origine: "saisie" };
  if (estTauxValide(entree.cabinetCentimes)) return { ok: true, centimes: entree.cabinetCentimes, origine: "cabinet" };
  return { ok: false, message: messageSansTauxHoraire(entree.contexte) };
}
