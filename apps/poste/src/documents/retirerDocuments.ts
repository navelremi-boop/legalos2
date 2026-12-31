/**
 * Documents dont le dossier n'est plus ouvert à l'utilisateur, sans dépendance au poste (voir `retraitDocuments.ts`).
 * La synchronisation retire leurs lignes ; leurs fichiers sont dans le cache, avec les modifications pas encore envoyées.
 */

export type DocumentRecu = {
  document_id: string;
  nom: string;
  /** Noté tant que la base locale connaissait le document. */
  dossier_id: string | null;
};

/** `corps` : JSON de la réponse, `null` si ce n'en est pas. */
export type Reponse = { statut: number; corps: unknown };

export type DependancesRetrait = {
  /** Documents du cache que l'instance a déjà eus : un import en attente n'en est pas. */
  recus: () => Promise<readonly DocumentRecu[]>;
  /** Documents de la base locale. */
  connus: () => Promise<ReadonlySet<string>>;
  /** Lecture à l'API de l'instance ; rejet si elle est injoignable. */
  lire: (chemin: string) => Promise<Reponse>;
  /** Efface le document du cache. Rend son nom s'il portait une modification pas encore envoyée. */
  retirer: (documentId: string) => Promise<string | null>;
  /** Consigne la modification perdue et la dit à l'utilisateur. */
  signaler: (documentId: string, nom: string) => Promise<void>;
  /** Dit une fois que l'instance ne connaît plus ce document, gardé sur le poste. */
  signalerInconnu: (document: DocumentRecu) => Promise<void>;
};

/** Le 404 de l'API. Celui d'un mandataire ne dit rien du document. */
const introuvable = ({ statut, corps }: Reponse): boolean =>
  statut === 404 && typeof corps === "object" && corps !== null && "code" in corps && corps.code === "not_found";

/**
 * L'instance répond pareil pour un document fermé et pour un document inconnu : son dossier les départage. Une instance
 * restaurée d'une sauvegarde ne connaît plus les documents du jour ; ce poste en a peut-être la dernière copie.
 */
async function retirer(document: DocumentRecu, deps: DependancesRetrait): Promise<boolean> {
  const { document_id: id, dossier_id: dossier } = document;
  try {
    if (!introuvable(await deps.lire(`/documents/${id}/versions/1`))) return false;
    if (dossier !== null) {
      const reponse = await deps.lire(`/dossiers/${dossier}/membres`);
      if (introuvable(reponse)) {
        const nom = await deps.retirer(id);
        if (nom !== null) await deps.signaler(id, nom);
        return true;
      }
      if (reponse.statut !== 200) return false;
    }
    await deps.signalerInconnu(document);
    return false;
  } catch {
    return false;
  }
}

/** Vrai si le document n'est plus sur ce poste. Un fichier tenu par un autre programme y reste jusqu'à la passe suivante. */
export async function retirerSiFerme(documentId: string, deps: DependancesRetrait): Promise<boolean> {
  const document = (await deps.recus()).find(({ document_id: id }) => id === documentId);
  return document !== undefined && retirer(document, deps);
}

export async function retirerDocumentsFermes(deps: DependancesRetrait): Promise<void> {
  const recus = await deps.recus();
  if (recus.length === 0) return;
  const connus = await deps.connus();
  for (const document of recus) {
    if (!connus.has(document.document_id)) await retirer(document, deps);
  }
}
