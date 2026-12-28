/**
 * Dit si la mémoire de la page peut garder des données effacées. Un effacement qui échoue peut s'achever plus tard, à la
 * lecture de l'état ou à la connexion suivante : la page est tenue pour périmée dès la demande. Un rechargement de trop
 * est sans danger, un rechargement oublié laisserait les textes du compte précédent en mémoire.
 */
export function suivreEffacement(effacer: () => Promise<void>): {
  effacer: () => Promise<void>;
  memoirePerimee: () => boolean;
} {
  let perimee = false;
  return {
    async effacer() {
      perimee = true;
      await effacer();
    },
    memoirePerimee: () => perimee,
  };
}
