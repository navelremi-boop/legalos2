/**
 * Accès à la base locale : refusé tant que la session ne l'autorise pas. Une ouverture et une fermeture ne se croisent
 * jamais, et une ouverture ratée n'est pas gardée : l'appel suivant recommence.
 */

export class BaseFermee extends Error {
  constructor() {
    super("base locale fermée : aucune session ouverte sur ce poste");
    this.name = "BaseFermee";
  }
}

export type PorteBase<B> = {
  autoriser: () => void;
  obtenir: () => Promise<B>;
  /** Retire l'autorisation, puis ferme la base. Rejette si la base n'a pas pu être fermée. */
  fermer: () => Promise<void>;
};

export function creerPorteBase<B>(acces: {
  ouvrir: () => Promise<B>;
  fermer: (base: B) => Promise<void>;
}): PorteBase<B> {
  let autorisee = false;
  let courante: Promise<B> | null = null;
  let file: Promise<unknown> = Promise.resolve();

  const enfiler = <T>(travail: () => Promise<T>): Promise<T> => {
    const resultat = file.then(travail);
    file = resultat.catch(() => undefined);
    return resultat;
  };

  return {
    autoriser() {
      autorisee = true;
    },
    obtenir() {
      if (!autorisee) return Promise.reject(new BaseFermee());
      if (courante !== null) return courante;
      const ouverture = enfiler(acces.ouvrir);
      courante = ouverture;
      ouverture.catch(() => {
        if (courante === ouverture) courante = null;
      });
      return ouverture;
    },
    fermer() {
      autorisee = false;
      const ouverture = courante;
      courante = null;
      return enfiler(async () => {
        if (ouverture === null) return;
        let base: B;
        try {
          base = await ouverture;
        } catch {
          return;
        }
        await acces.fermer(base);
      });
    },
  };
}
