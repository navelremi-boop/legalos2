import { destinationParRegle } from "@/documents/destinationModele";
import {
  importerPlusieursFichiers,
  type FichierAImporter,
} from "@/documents/importerDocuments";
import { chargerClasseur } from "@/documents/classeurDonnees";

/**
 * Après classement d'un mail : dépose les pièces jointes (octets déjà connus)
 * dans la sous-chemise `pieces_jointes` du modèle du type de dossier.
 * Sans octets : no-op. Destination absente : racine, sans erreur.
 */
export async function deposerPiecesJointesClassees(params: {
  dossierId: string;
  fichiers: readonly FichierAImporter[];
}): Promise<{ deposes: number; message: string; repertoireId: string | null }> {
  const repertoireId = await destinationParRegle(params.dossierId, "pieces_jointes");
  if (params.fichiers.length === 0) {
    return { deposes: 0, message: "", repertoireId };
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
