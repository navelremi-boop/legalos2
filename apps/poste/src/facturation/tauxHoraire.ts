/**
 * Taux horaire applicable à une saisie de temps : jamais de valeur inventée.
 *
 * Précédence, du plus précis au plus général (décision PROVISOIRE du commandement du 10/10/2026) :
 *   1. le taux indiqué sur la saisie elle-même (champ « Taux, euros par heure » du formulaire) ;
 *   2. intervenant sur le dossier (`taux_horaires` : dossier_id + intervenant_id) ;
 *   3. dossier (`dossier_id`, sans intervenant ni client) ;
 *   4. client (`client_partie_id`, sans dossier ni intervenant) ;
 *   5. taux général de l'intervenant (`intervenant_id`, sans dossier ni client) ;
 *   6. cabinet (aucune portée) .
 * Aucun des six : la saisie est refusée, avec un message qui dit où renseigner un taux. Le poste ne propose aucun taux
 * de repli et n'en suppose aucun.
 *
 * Le taux retenu est figé sur la ligne de temps / diligence / brouillon à l'enregistrement : modifier un taux
 * paramétré ne change ni les temps déjà saisis ni les brouillons existants.
 */

export type OrigineTauxHoraire =
  | "saisie"
  | "intervenant_dossier"
  | "dossier"
  | "client"
  | "intervenant"
  | "cabinet";

/**
 * Où la saisie se fait, donc où l'utilisateur peut renseigner le taux :
 * `formulaire` : le formulaire « Saisir du temps », qui porte un champ de taux ;
 * `automatique` : le chronomètre ou le temps tiré d'un mail, qui n'ont pas de champ de taux.
 */
export type ContexteSaisieTemps = "formulaire" | "automatique";

export type ResultatTauxHoraire =
  | { ok: true; centimes: number; origine: OrigineTauxHoraire }
  | { ok: false; message: string };

export type EntreeTauxHoraire = {
  /** Taux indiqué sur la saisie, en centimes par heure ; absent ou nul quand rien d'exploitable n'a été saisi. */
  saisiCentimes?: number | null;
  /** Taux de l'intervenant sur le dossier. */
  intervenantDossierCentimes?: number | null;
  /** Taux du dossier (sans intervenant ni client). */
  dossierCentimes?: number | null;
  /** Taux du client (sans dossier ni intervenant). */
  clientCentimes?: number | null;
  /** Taux général de l'intervenant (sans dossier ni client). */
  intervenantCentimes?: number | null;
  /** Taux du cabinet (aucune portée). */
  cabinetCentimes?: number | null;
  contexte: ContexteSaisieTemps;
};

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
export function resoudreTauxHoraire(entree: EntreeTauxHoraire): ResultatTauxHoraire {
  if (estTauxValide(entree.saisiCentimes)) {
    return { ok: true, centimes: entree.saisiCentimes, origine: "saisie" };
  }
  if (estTauxValide(entree.intervenantDossierCentimes)) {
    return { ok: true, centimes: entree.intervenantDossierCentimes, origine: "intervenant_dossier" };
  }
  if (estTauxValide(entree.dossierCentimes)) {
    return { ok: true, centimes: entree.dossierCentimes, origine: "dossier" };
  }
  if (estTauxValide(entree.clientCentimes)) {
    return { ok: true, centimes: entree.clientCentimes, origine: "client" };
  }
  if (estTauxValide(entree.intervenantCentimes)) {
    return { ok: true, centimes: entree.intervenantCentimes, origine: "intervenant" };
  }
  if (estTauxValide(entree.cabinetCentimes)) {
    return { ok: true, centimes: entree.cabinetCentimes, origine: "cabinet" };
  }
  return { ok: false, message: messageSansTauxHoraire(entree.contexte) };
}
