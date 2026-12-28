import { borner } from "@/lib/borner";

/**
 * Ce qu'une fermeture de la session ne doit pas couper en silence.
 *
 * - Saisies pas encore écrites dans la base (brouillon de mail en attente de son délai) : avant de compter ce qui n'est
 *   pas envoyé et avant de fermer la base, elles sont écrites tout de suite, avec une attente bornée.
 * - Opérations en ligne (envoi d'un mail, import, versement d'un document) : elles n'ont pas besoin de la base, mais du
 *   jeton d'accès, gardé le temps qu'elles finissent. La déconnexion et l'effacement les annoncent.
 */

type Vidange = () => Promise<void>;
export type Operation = "mail" | "import" | "document";

const vidanges = new Set<Vidange>();
const ecritures = new Set<Promise<void>>();
const operations = new Map<Promise<unknown>, Operation>();

function suivre(vidange: Vidange): void {
  const ecriture = vidange()
    .catch(() => undefined)
    .finally(() => {
      ecritures.delete(ecriture);
    });
  ecritures.add(ecriture);
}

/**
 * Déclare une saisie à écrire avant la fermeture. Rend la fonction de retrait, à appeler au démontage : elle écrit une
 * dernière fois, et cette écriture reste attendue.
 */
export function avantFermeture(vidange: Vidange): () => void {
  vidanges.add(vidange);
  return () => {
    if (vidanges.delete(vidange)) suivre(vidange);
  };
}

function finies(travaux: Iterable<Promise<unknown>>, delaiMs: number): Promise<boolean> {
  const liste = [...travaux];
  if (liste.length === 0) return Promise.resolve(true);
  return borner(Promise.allSettled(liste), delaiMs).then(
    () => true,
    () => false,
  );
}

/** Écrit les saisies déclarées et attend les écritures en cours. Faux si le délai est passé avant la fin. */
export function viderEcritures(delaiMs: number): Promise<boolean> {
  for (const vidange of vidanges) suivre(vidange);
  return finies(ecritures, delaiMs);
}

/** Déclare une opération en ligne pour toute sa durée. */
export function suivreOperation<T>(genre: Operation, travail: () => Promise<T>): Promise<T> {
  const promesse = travail();
  operations.set(promesse, genre);
  const retirer = () => {
    operations.delete(promesse);
  };
  promesse.then(retirer, retirer);
  return promesse;
}

/** Genres des opérations en cours, sans doublon. */
export function operationsEnCours(): Operation[] {
  return [...new Set(operations.values())];
}

/** Attend les opérations en cours. Faux si le délai est passé avant la fin. */
export function attendreOperations(delaiMs: number): Promise<boolean> {
  return finies(operations.keys(), delaiMs);
}
