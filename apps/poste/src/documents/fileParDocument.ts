/**
 * Un seul échange à la fois par document : le renvoi d'une modification part de la version que le précédent vient de
 * sceller, et le rejeu ne double pas un versement en cours.
 */
const enCours = new Map<string, Promise<unknown>>();

export function unParDocument<T>(documentId: string, travail: () => Promise<T>): Promise<T> {
  const precedent = enCours.get(documentId) ?? Promise.resolve();
  const suivant = precedent.catch(() => undefined).then(travail);
  enCours.set(documentId, suivant);
  const retirer = () => {
    if (enCours.get(documentId) === suivant) enCours.delete(documentId);
  };
  suivant.then(retirer, retirer);
  return suivant;
}
