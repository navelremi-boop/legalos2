/**
 * Comptes rendus que leur écran n'a pas pu montrer : l'utilisateur l'a quitté, ou la session s'est fermée entre-temps.
 * La coque les affiche dès qu'elle est à l'écran, jusqu'à ce que l'utilisateur les ferme. En mémoire seulement.
 */

export type Annonce = { cle: number; texte: string };

export type Annonces = {
  lire: () => readonly Annonce[];
  abonner: (rappel: () => void) => () => void;
  ajouter: (texte: string) => void;
  fermer: (cle: number) => void;
};

export function creerAnnonces(): Annonces {
  let liste: readonly Annonce[] = [];
  let derniere = 0;
  const abonnes = new Set<() => void>();
  const publier = (suivante: readonly Annonce[]) => {
    liste = suivante;
    for (const rappel of abonnes) rappel();
  };
  return {
    lire: () => liste,
    abonner(rappel) {
      abonnes.add(rappel);
      return () => {
        abonnes.delete(rappel);
      };
    },
    ajouter(texte) {
      if (liste.some((annonce) => annonce.texte === texte)) return;
      derniere += 1;
      publier([...liste, { cle: derniere, texte }]);
    },
    fermer(cle) {
      publier(liste.filter((annonce) => annonce.cle !== cle));
    },
  };
}

export const annoncesDuPoste = creerAnnonces();

/** Écriture demandée par l'utilisateur dans un écran qui n'a pas de place pour en rendre compte : son échec s'annonce. */
export function annoncerEchec(ecriture: Promise<unknown>, phrase: string, annonces: Pick<Annonces, "ajouter"> = annoncesDuPoste): void {
  ecriture.catch(() => {
    annonces.ajouter(phrase);
  });
}
