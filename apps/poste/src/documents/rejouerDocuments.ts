import { VersionRefusee, type DocumentNonRenvoye } from "@/documents/referencesDocuments";
import { CAUSE_ORIGINE_INCONNUE, type RegistreRefus } from "@/documents/refusDocuments";

/** Une passe du rejeu des documents non renvoyés (voir `rejeuDocuments.ts`), sans dépendance au poste. */

export type DependancesRejeu = {
  /** Reprend les documents à créer ; note ceux que l'instance refuse définitivement. */
  reprendreDepots: (refus: RegistreRefus) => Promise<unknown>;
  /** Documents qui attendent encore leur création sur l'instance. */
  enAttenteDeCreation: () => readonly string[];
  /** Un import copie des fichiers dans le cache : ils n'y sont pas encore tous mis en attente. */
  importEnCours: () => boolean;
  nonRenvoyes: () => Promise<readonly DocumentNonRenvoye[]>;
  renvoyer: (documentId: string) => Promise<unknown>;
  /** Le document n'est plus ouvert à l'utilisateur : il quitte le poste. Vrai si c'est fait. */
  retirerSiFerme: (documentId: string) => Promise<boolean>;
};

/** Rend vrai s'il reste des documents qu'un nouvel essai peut envoyer. */
export async function rejouerDocuments(deps: DependancesRejeu, refus: RegistreRefus): Promise<boolean> {
  await deps.reprendreDepots(refus);
  // Lu avant et après la liste : un import peut commencer ou finir pendant la lecture du cache.
  const importAvant = deps.importEnCours();
  const documents = await deps.nonRenvoyes();
  const importEnCours = importAvant || deps.importEnCours();
  const aCreer = new Set(deps.enAttenteDeCreation());
  refus.garder(new Set([...aCreer, ...documents.map((document) => document.document_id)]));

  let reste = [...aCreer].some((id) => !refus.contient(id));
  for (const { document_id: id, nom, base_numero: base } of documents) {
    if (aCreer.has(id) || refus.contient(id)) continue;
    if (base === null) {
      // Sans version d'origine, l'envoi masquerait une divergence : le document reste compté non envoyé, et c'est dit.
      if (importEnCours) reste = true;
      else refus.noter({ documentId: id, nom, cause: CAUSE_ORIGINE_INCONNUE, genre: "origine" });
      continue;
    }
    try {
      await deps.renvoyer(id);
    } catch (erreur) {
      if (erreur instanceof VersionRefusee && erreur.statut === 404 && (await deps.retirerSiFerme(id))) continue;
      if (erreur instanceof VersionRefusee && erreur.definitive) {
        refus.noter({ documentId: id, nom, cause: erreur.cause, genre: "version" });
      } else {
        reste = true;
      }
    }
  }
  return reste;
}
