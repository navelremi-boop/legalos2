/**
 * Documents que l'instance n'a pas et qu'un nouvel essai automatique n'enverra pas. Ils restent sur le poste, comptés
 * non envoyés ; ce registre dit lesquels et pourquoi, pour que l'écran le dise aussi. Refait à chaque ouverture.
 */

export type GenreRefus =
  /** L'instance refuse de créer le document. */
  | "creation"
  /** L'instance ou son stockage refuse le contenu. */
  | "version"
  /** Version d'origine inconnue : l'envoi masquerait une divergence. */
  | "origine"
  /** Le fichier en attente n'est plus dans le cache. */
  | "absent";

export type RefusDocument = { documentId: string; nom: string; cause: string; genre: GenreRefus };

export const CAUSE_ORIGINE_INCONNUE =
  "La version dont cette copie est issue n'est pas connue : l'envoyer pourrait masquer le travail d'un confrère. Ouvrez-la, enregistrez-la ailleurs sous un autre nom, puis importez-la dans le dossier.";
export const CAUSE_FICHIER_ABSENT = "Le fichier n'est plus sur ce poste. Importez-le de nouveau.";

export type RegistreRefus = {
  lire: () => readonly RefusDocument[];
  abonner: (rappel: () => void) => () => void;
  contient: (documentId: string) => boolean;
  noter: (refus: RefusDocument) => void;
  /** Le document peut être tenté de nouveau, ou il est parti. */
  oublier: (documentId: string) => void;
  /** Retire les refus des documents absents de `documentIds` : ils ne sont plus en attente. */
  garder: (documentIds: ReadonlySet<string>) => void;
  vider: () => void;
};

export function creerRegistreRefus(): RegistreRefus {
  let liste: readonly RefusDocument[] = [];
  const abonnes = new Set<() => void>();
  const publier = (suivante: readonly RefusDocument[]) => {
    if (suivante.length === liste.length && suivante.every((refus, rang) => refus === liste[rang])) return;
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
    contient: (documentId) => liste.some((refus) => refus.documentId === documentId),
    noter(refus) {
      publier([...liste.filter((connu) => connu.documentId !== refus.documentId), refus]);
    },
    oublier(documentId) {
      publier(liste.filter((refus) => refus.documentId !== documentId));
    },
    garder(documentIds) {
      publier(liste.filter((refus) => documentIds.has(refus.documentId)));
    },
    vider() {
      publier([]);
    },
  };
}

export const refusDuPoste = creerRegistreRefus();
