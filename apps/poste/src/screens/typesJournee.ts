import type { CalculRange } from "@/delais/echeanceCalculee";
import type { ChemiseId } from "@/lib/chemise";

export type LigneJournee = {
  id: string;
  titre: string;
  meta: string;
  dossier?: { nom: string; chemise: ChemiseId; reference?: string | null };
  urgent?: boolean;
  calcule?: boolean;
  /** Élément d'agenda dont vient la ligne, pour dire si sa date suit son calcul. */
  calcul?: CalculRange;
  classer?: { messageId: string; dossierId: string };
  extrait?: string;
  saisir?: { minutes: number };
  heure?: string;
  /** Jours civils restants : 0 aujourd'hui, négatif si la date est dépassée. */
  jours?: number;
  tache?: boolean;
  faite?: boolean;
  /** Jour de l'élément d'agenda que la ligne ouvre. */
  jour?: string;
};

/** Jeu figé de l'écran. */
export type DonneesJournee = {
  jourPage: string;
  audiences: LigneJournee[];
  delais: LigneJournee[];
  /** Délais à surveiller qui ne sont pas affichés. */
  autresDelais: number;
  mails: LigneJournee[];
  temps: LigneJournee[];
  nonFacture: { minutes: number; htCentimes: number };
};
