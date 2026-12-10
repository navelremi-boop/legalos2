import { destinationParRegle } from "@/documents/destinationModele";
import {
  importerPlusieursFichiers,
  type FichierAImporter,
} from "@/documents/importerDocuments";
import { chargerClasseur } from "@/documents/classeurDonnees";

/**
 * Dépose des pièces jointes déjà disponibles en octets dans la sous-chemise
 * `pieces_jointes` du modèle. Le classement mail (`POST .../classer`) dépose
 * lui-même les PJ depuis IMAP : ne pas appeler avec `fichiers: []` (no-op interdit
 * pour masquer un dépôt manquant). Sans octets : retour immédiat sans créer de document.
 */
export async function deposerPiecesJointesClassees(params: {
  dossierId: string;
  fichiers: readonly FichierAImporter[];
}): Promise<{ deposes: number; message: string; repertoireId: string | null }> {
  const repertoireId = await destinationParRegle(params.dossierId, "pieces_jointes");
  if (params.fichiers.length === 0) {
    return { deposes: 0, message: "", repertoireId };
  }
  if (params.fichiers.some((f) => f.octets.length === 0)) {
    return {
      deposes: 0,
      message: "Une pièce jointe est vide ; aucun document n'a été créé.",
      repertoireId,
    };
  }
  const jeu = await chargerClasseur(params.dossierId);
  const bilan = await importerPlusieursFichiers({
    dossierId: params.dossierId,
    repertoireId,
    fichiers: params.fichiers,
    repertoires: jeu.repertoires,
    documents: jeu.documents,
  });
  return { deposes: bilan.reussis.length, message: bilan.message, repertoireId };
}
