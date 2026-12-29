import {
  avancerChrono,
  chronoArrete,
  lireEtatChrono,
  mettreEnPause,
  retirerEnregistre,
  secondesChrono,
  type EtatChrono,
  type TransitionChrono,
} from "@/facturation/chronoTemps";
import { PREFIXE_TEMPS_GARDE } from "@/facturation/tempsGardes";
import type { CompteSession } from "@/lib/session/utilisateurCourant";

/**
 * Chronomètre du poste. Il vit hors de la coque : il continue pendant le verrou, qui la démonte. Il est gardé dans le
 * stockage de la page, une clé par compte : la fermeture de la session le met en pause et l'oublie en mémoire, et seul
 * le même compte le retrouve.
 */
export type Chronometre = {
  lire: () => EtatChrono;
  abonner: (rappel: () => void) => () => void;
  /** Passe à l'état suivant, à l'heure de l'horloge. */
  agir: (transition: TransitionChrono) => void;
  /** Reprend le temps gardé de ce compte. Sans effet s'il est déjà chargé. */
  charger: (compte: CompteSession) => void;
  /** Écrit l'état. Faux si le stockage l'a refusé : le temps ne survivrait pas à la fermeture. */
  garder: () => boolean;
  /** Fin de la session : en pause à cette heure, gardé, oublié en mémoire. */
  fermer: () => TempsFerme;
  /** Enregistre le temps par `ecrire`, puis le retire du chronomètre. Un second appel attend le premier. */
  enregistrer: (ecrire: (etat: EtatChrono) => Promise<ResultatEnregistrement>) => Promise<ResultatEnregistrement>;
  /** Les données du poste viennent d'être effacées : le temps aussi. */
  oublier: () => void;
};

export type TempsFerme = { secondes: number; garde: boolean };
export type ResultatEnregistrement = { ok: true } | { ok: false; message: string };
type Stockage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const SECONDE_MS = 1_000;
/** Heure de dernière activité, écrite de loin en loin : elle ne sert qu'à dater une interruption, pas à la durée. */
const ECRITURE_MS = 120_000;

const cleDuCompte = ({ instance, utilisateurId }: CompteSession): string => `${PREFIXE_TEMPS_GARDE}${instance}|${utilisateurId}`;

export function creerChronometre(
  stockage: () => Stockage,
  horloge: () => number = () => Date.now(),
): Chronometre {
  let etat = chronoArrete();
  let cle: string | null = null;
  let ecritLe = 0;
  let minuterie: ReturnType<typeof setInterval> | null = null;
  let enregistrement: Promise<ResultatEnregistrement> | null = null;
  const abonnes = new Set<() => void>();

  const garder = (): boolean => {
    if (cle === null) return etat.phase === "arrete";
    try {
      if (etat.phase === "arrete") stockage().removeItem(cle);
      else stockage().setItem(cle, JSON.stringify(etat));
    } catch {
      return false;
    }
    ecritLe = etat.battementLe;
    return true;
  };

  const publier = (suivant: EtatChrono): void => {
    etat = suivant;
    if (etat.phase === "en-cours" && minuterie === null) minuterie = setInterval(battre, SECONDE_MS);
    else if (etat.phase !== "en-cours" && minuterie !== null) {
      clearInterval(minuterie);
      minuterie = null;
    }
    for (const rappel of abonnes) rappel();
  };

  const battre = (): void => {
    const { interruptions } = etat;
    publier(avancerChrono(etat, horloge()));
    if (etat.interruptions !== interruptions || Math.abs(etat.battementLe - ecritLe) >= ECRITURE_MS) garder();
  };

  const agir = (transition: TransitionChrono): void => {
    publier(transition(etat, horloge()));
    garder();
  };

  const oublierEnMemoire = (): void => {
    cle = null;
    publier(chronoArrete());
  };

  return {
    lire: () => etat,
    abonner(rappel) {
      abonnes.add(rappel);
      return () => {
        abonnes.delete(rappel);
      };
    },
    agir,
    charger(compte) {
      const suivante = cleDuCompte(compte);
      if (cle === suivante) return;
      cle = suivante;
      const garde = stockage().getItem(suivante);
      publier((garde === null ? null : lireEtatChrono(garde)) ?? chronoArrete());
      // En marche à la fermeture de l'application : le temps d'arrêt est compté, puis demandé.
      if (etat.phase === "en-cours") agir(avancerChrono);
    },
    garder,
    fermer() {
      publier(mettreEnPause(etat, horloge()));
      const ferme = { secondes: secondesChrono(etat), garde: garder() };
      oublierEnMemoire();
      return ferme;
    },
    enregistrer(ecrire) {
      // Déjà enregistré, et la déconnexion qui suivait a échoué : rien à refaire.
      if (etat.phase === "arrete") return Promise.resolve({ ok: true });
      enregistrement ??= (async () => {
        const de = cle;
        agir(avancerChrono);
        const ecrit = etat;
        try {
          const resultat = await ecrire(ecrit);
          if (!resultat.ok) return resultat;
          // Session fermée pendant l'écriture : le temps, enregistré, n'est plus à garder.
          if (cle === de) agir(retirerEnregistre(ecrit));
          else if (de !== null) stockage().removeItem(de);
          return resultat;
        } finally {
          enregistrement = null;
        }
      })();
      return enregistrement;
    },
    oublier() {
      if (cle !== null) stockage().removeItem(cle);
      oublierEnMemoire();
    },
  };
}

export const chronometreDuPoste = creerChronometre(() => localStorage);
