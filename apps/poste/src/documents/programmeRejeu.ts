/** Lien entre ce qui met un document en attente et le rejeu démarré par la coque (`rejeuDocuments.ts`). */

export type ProgrammeRejeu = {
  /** Une passe dans la minute. */
  planifier: () => void;
  /** Une passe tout de suite, ou dès la fin de celle en cours. */
  lancer: () => void;
};

let programme: ProgrammeRejeu | null = null;

/** Rend la fonction de retrait. */
export function installerProgramme(suivant: ProgrammeRejeu): () => void {
  programme = suivant;
  return () => {
    if (programme === suivant) programme = null;
  };
}

/** Un document attend son envoi. Sans effet hors de la coque : la prochaine ouverture rejoue tout. */
export function reprendrePlusTard(): void {
  programme?.planifier();
}

export function reprendreMaintenant(): void {
  programme?.lancer();
}
