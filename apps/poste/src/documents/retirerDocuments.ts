/**
 * Documents dont le dossier n'est plus ouvert à l'utilisateur, sans dépendance au poste (voir `retraitDocuments.ts`).
 * La synchronisation retire leurs lignes ; leurs fichiers sont dans le cache, avec les modifications pas encore envoyées.
 */

export type DependancesRetrait = {
  /** Documents du cache que l'instance a déjà eus : un import en attente n'en est pas. */
  recus: () => Promise<readonly string[]>;
  /** Documents de la base locale. */
  connus: () => Promise<ReadonlySet<string>>;
  /** L'instance le dit : elle répond pareil pour un dossier fermé et pour un document inconnu. Injoignable : faux. */
  ferme: (documentId: string) => Promise<boolean>;
  /** Efface le document du cache. Rend son nom s'il portait une modification pas encore envoyée. */
  retirer: (documentId: string) => Promise<string | null>;
  /** Consigne la modification perdue et la dit à l'utilisateur. */
  signaler: (documentId: string, nom: string) => Promise<void>;
};

/** Vrai si le document n'est plus sur ce poste. Un fichier tenu par un autre programme y reste jusqu'à la passe suivante. */
export async function retirerSiFerme(documentId: string, deps: DependancesRetrait): Promise<boolean> {
  try {
    if (!(await deps.ferme(documentId))) return false;
    const nom = await deps.retirer(documentId);
    if (nom !== null) await deps.signaler(documentId, nom);
    return true;
  } catch {
    return false;
  }
}

export async function retirerDocumentsFermes(deps: DependancesRetrait): Promise<void> {
  const recus = await deps.recus();
  if (recus.length === 0) return;
  const connus = await deps.connus();
  for (const documentId of recus) {
    if (!connus.has(documentId)) await retirerSiFerme(documentId, deps);
  }
}
