/**
 * Compte de la session ouverte sur ce poste, tel que le Rust le rend (`etat_session`) : seule source de l'utilisateur
 * courant, en ligne comme hors ligne. Gardé en mémoire seulement ; vide quand aucune session n'est ouverte.
 */
export type CompteSession = {
  /** Adresse rangée au trousseau avec le jeton. */
  instance: string;
  cabinetId: string;
  utilisateurId: string;
};

let compte: CompteSession | null = null;

export function definirCompte(suivant: CompteSession | null): void {
  compte = suivant;
}

export function compteDeLaSession(): CompteSession | null {
  return compte;
}

/** Identifiant de l'utilisateur de la session ; `null` sans session : aucune écriture ne doit alors être attribuée. */
export function utilisateurCourant(): string | null {
  return compte?.utilisateurId ?? null;
}
