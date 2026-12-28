import { invoke } from "@tauri-apps/api/core";
import { unParDocument } from "@/documents/fileParDocument";
import { reprendrePlusTard } from "@/documents/programmeRejeu";
import { VersionRefusee } from "@/documents/referencesDocuments";
import { CAUSE_FICHIER_ABSENT, refusDuPoste, type RegistreRefus } from "@/documents/refusDocuments";
import { codeErreur } from "@/lib/session/commandes";
import { lireAttente, memoriserAttente, oublierAttente, type DepotEnAttente } from "@/modeles/attenteDepot";
import {
  deposerDocumentCache,
  ETAPE_CREATION,
  preparerDocumentVersement,
  scellerDocumentVersion,
} from "@/modeles/depotCabinet";
import { ecrituresEnFile } from "@/sync/fileEcritures";

/**
 * Versement au dossier des documents produits ou importés sur ce poste. Chaque document est d'abord rangé dans le cache
 * et mis en attente ; il n'est versé qu'ensuite. Une coupure, un verrou ou l'arrêt de l'application laissent donc une
 * attente comptée, que le rejeu reprend.
 */

export type IssueVersement =
  | { etat: "verse" }
  | { etat: "differe" }
  /** L'instance répondra la même chose au prochain essai. L'attente reste, la cause est au registre des refus. */
  | { etat: "refuse"; cause: string };

const ABSENT_DU_CACHE = "document absent du cache";

/** Seule entrée de la file : ranger une attente programme aussi sa reprise. */
export function mettreEnAttente(entree: DepotEnAttente, stock: Storage = localStorage): void {
  memoriserAttente(stock, entree);
  reprendrePlusTard();
}

function attenteDe(stock: Storage, documentId: string): DepotEnAttente | undefined {
  return lireAttente(stock).find((entree) => entree.documentId === documentId);
}

async function verser(stock: Storage, entree: DepotEnAttente): Promise<void> {
  const { documentId } = entree;
  const lien = await preparerDocumentVersement(
    documentId,
    entree.dossierId,
    entree.nom,
    entree.repertoireId ?? null,
  );
  // L'instance a déjà le contenu du premier dépôt : c'est lui qu'elle scelle, pas le fichier modifié depuis. Le Rust
  // garde alors le fichier comme modification issue de la version 1.
  let { empreinte } = entree;
  if (lien.depotRequis) {
    empreinte = await invoke<string>("empreinte_document_cache", { documentId });
    // Avant le dépôt : si sa réponse se perd, c'est cette empreinte qu'il faudra sceller.
    memoriserAttente(stock, { ...(attenteDe(stock, documentId) ?? entree), empreinte });
    await deposerDocumentCache(documentId, empreinte, lien);
  }
  await scellerDocumentVersion(documentId, empreinte);
}

/** La sous-chemise a pu être créée hors ligne : tant que sa création est en file, l'instance ne la connaît pas. */
async function peutTenirALaFile(entree: DepotEnAttente): Promise<boolean> {
  if ((entree.repertoireId ?? null) === null) return false;
  return ecrituresEnFile().then(
    (nombre) => nombre > 0,
    () => true,
  );
}

/** Verse un document en attente. Sans attente, il l'a déjà été. */
export function verserEnAttente(
  documentId: string,
  stock: Storage = localStorage,
  refus: RegistreRefus = refusDuPoste,
): Promise<IssueVersement> {
  return unParDocument(documentId, async (): Promise<IssueVersement> => {
    const entree = attenteDe(stock, documentId);
    if (entree === undefined) return { etat: "verse" };
    try {
      await verser(stock, entree);
      oublierAttente(stock, documentId);
      refus.oublier(documentId);
      return { etat: "verse" };
    } catch (erreur) {
      if (codeErreur(erreur) === ABSENT_DU_CACHE) {
        refus.noter({ documentId, nom: entree.nom, cause: CAUSE_FICHIER_ABSENT, genre: "absent" });
        return { etat: "refuse", cause: CAUSE_FICHIER_ABSENT };
      }
      if (erreur instanceof VersionRefusee && erreur.definitive && !(await peutTenirALaFile(entree))) {
        const genre = erreur.etape === ETAPE_CREATION ? "creation" : "version";
        refus.noter({ documentId, nom: entree.nom, cause: erreur.cause, genre });
        return { etat: "refuse", cause: erreur.cause };
      }
      reprendrePlusTard();
      return { etat: "differe" };
    }
  });
}

/** Reprend chaque document en attente que l'instance n'a pas déjà refusé. Rend le nombre de documents versés. */
export async function reprendreDepots(
  stock: Storage = localStorage,
  refus: RegistreRefus = refusDuPoste,
): Promise<number> {
  let verses = 0;
  for (const { documentId } of lireAttente(stock)) {
    if (refus.contient(documentId)) continue;
    if ((await verserEnAttente(documentId, stock, refus)).etat === "verse") verses += 1;
  }
  return verses;
}

/** Donne un autre nom à un document que l'instance refuse de créer, avant un nouvel essai. */
export function renommerEnAttente(documentId: string, nom: string, stock: Storage = localStorage): void {
  const entree = attenteDe(stock, documentId);
  if (entree !== undefined) memoriserAttente(stock, { ...entree, nom });
}

/** Oublie une attente dont le fichier a disparu : il n'y a plus rien à envoyer. */
export function retirerAttenteSansFichier(
  documentId: string,
  stock: Storage = localStorage,
  refus: RegistreRefus = refusDuPoste,
): void {
  if (!refus.lire().some((connu) => connu.documentId === documentId && connu.genre === "absent")) return;
  oublierAttente(stock, documentId);
  refus.oublier(documentId);
}
