import { installerProgramme } from "@/documents/programmeRejeu";
import { documentsNonRenvoyes } from "@/documents/referencesDocuments";
import { refusDuPoste, type RegistreRefus } from "@/documents/refusDocuments";
import { rejouerDocuments, type DependancesRejeu } from "@/documents/rejouerDocuments";
import { renvoyerModification } from "@/documents/renvoyerDocument";
import { reprendreDepots } from "@/documents/versement";
import { lireAttente } from "@/modeles/attenteDepot";
import { annoncesDuPoste } from "@/session/annonces";
import { operationsEnCours } from "@/sync/ecrituresEnCours";

/**
 * Envoi des documents que l'instance n'a pas : modifiés pendant que l'application était fermée, verrouillée ou hors
 * ligne, produits ou importés sans réseau. Joué à l'ouverture de la coque, au retour du réseau, puis chaque minute tant
 * qu'il en reste. Tout document mis en attente pendant que la coque est ouverte programme aussi une passe.
 */

const PAUSE_MS = 60_000;

const DEPENDANCES: DependancesRejeu = {
  reprendreDepots: (refus) => reprendreDepots(localStorage, refus),
  enAttenteDeCreation: () => lireAttente(localStorage).map((entree) => entree.documentId),
  // Un document produit passe aussi par le cache avant d'être en attente.
  importEnCours: () => operationsEnCours().some((genre) => genre !== "mail"),
  nonRenvoyes: documentsNonRenvoyes,
  renvoyer: renvoyerModification,
  // Chargé à l'emploi : il ouvre la base, que ce module n'a pas à connaître.
  retirerSiFerme: async (id) => (await import("@/documents/retraitDocuments")).retirerDocumentSiFerme(id),
};

/** Annonce les refus nouveaux : l'utilisateur n'a rien demandé à cet instant, aucun écran ne les attend. */
function annoncerNouveaux(refus: RegistreRefus, deja: Set<string>, annoncer: (texte: string) => void): void {
  for (const { documentId, nom, cause, genre } of refus.lire()) {
    if (deja.has(documentId)) continue;
    deja.add(documentId);
    const suite = genre === "creation" || genre === "version" ? " Vous pouvez réessayer depuis les Réglages." : "";
    annoncer(`« ${nom} » n'a pas été envoyé au serveur du cabinet. ${cause}${suite}`);
  }
}

/** Démarre le rejeu ; rend la fonction d'arrêt. Un refus n'est retenté qu'à la demande, ou à la prochaine ouverture. */
export function demarrerRejeu(
  deps: DependancesRejeu = DEPENDANCES,
  refus: RegistreRefus = refusDuPoste,
  annoncer: (texte: string) => void = annoncesDuPoste.ajouter,
): () => void {
  const annonces = new Set<string>();
  const controle = { arret: false, enCours: false, encore: false };
  let minuterie: number | undefined;

  const passer = async (): Promise<void> => {
    if (controle.arret) return;
    if (controle.enCours) {
      controle.encore = true;
      return;
    }
    controle.enCours = true;
    window.clearTimeout(minuterie);
    minuterie = undefined;
    // Une lecture impossible vaut « il en reste » : nouvel essai.
    const reste = await rejouerDocuments(deps, refus).catch(() => true);
    controle.enCours = false;
    annoncerNouveaux(refus, annonces, annoncer);
    if (controle.encore) {
      controle.encore = false;
      lancer();
    } else if (reste) {
      planifier();
    }
  };
  const lancer = () => {
    void passer();
  };
  // Une passe déjà programmée n'est pas repoussée : des enregistrements rapprochés la retarderaient sans fin.
  const planifier = () => {
    if (controle.arret || minuterie !== undefined) return;
    minuterie = window.setTimeout(lancer, PAUSE_MS);
  };

  refus.vider();
  const retirer = installerProgramme({ planifier, lancer });
  window.addEventListener("online", lancer);
  lancer();
  return () => {
    controle.arret = true;
    retirer();
    window.clearTimeout(minuterie);
    window.removeEventListener("online", lancer);
  };
}
