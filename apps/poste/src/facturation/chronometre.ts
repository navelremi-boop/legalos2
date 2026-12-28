import { chronoArrete, ticChrono, type EtatChrono } from "@/facturation/chronoTemps";

/**
 * Chronomètre du poste. Il vit hors de la coque : il continue pendant le verrou, qui la démonte. La fermeture de la
 * session le remet à zéro, car il porte un dossier de son utilisateur.
 */
export type Chronometre = {
  lire: () => EtatChrono;
  abonner: (rappel: () => void) => () => void;
  modifier: (etat: EtatChrono) => void;
  /** Rend les secondes perdues. */
  remettreAZero: () => number;
};

const SECONDE_MS = 1_000;

export function creerChronometre(): Chronometre {
  let etat = chronoArrete();
  let minuterie: ReturnType<typeof setInterval> | null = null;
  const abonnes = new Set<() => void>();

  const modifier = (suivant: EtatChrono): void => {
    etat = suivant;
    if (etat.phase === "en-cours" && minuterie === null) {
      minuterie = setInterval(() => {
        modifier(ticChrono(etat));
      }, SECONDE_MS);
    } else if (etat.phase !== "en-cours" && minuterie !== null) {
      clearInterval(minuterie);
      minuterie = null;
    }
    for (const rappel of abonnes) rappel();
  };

  return {
    lire: () => etat,
    abonner(rappel) {
      abonnes.add(rappel);
      return () => {
        abonnes.delete(rappel);
      };
    },
    modifier,
    remettreAZero() {
      const { phase, secondes } = etat;
      if (phase !== "arrete" || secondes !== 0) modifier(chronoArrete());
      return secondes;
    },
  };
}

export const chronometreDuPoste = creerChronometre();
