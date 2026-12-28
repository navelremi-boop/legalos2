import { suivreOperation } from "@/sync/ecrituresEnCours";

/**
 * Envoi d'un message, tenu jusqu'à son issue même si son écran disparaît (verrou, déconnexion, autre mail). Déclaré
 * comme opération en cours : le jeton d'accès est gardé le temps qu'il finisse, et la déconnexion l'annonce. Une issue
 * que l'écran ne peut plus montrer est rendue à la coque.
 */

export const TEXTE_ENVOI_IMPOSSIBLE = "L'envoi n'a pas pu se terminer. Le brouillon est conservé.";

export type EtapesEnvoi = {
  /** Écrit la dernière saisie dans la base locale. Ne rejette pas. */
  enregistrer: () => Promise<void>;
  /** Attend que la file du poste soit partie. Peut rejeter : la base se ferme avec la session. */
  attendreFile: () => Promise<unknown>;
  /** Écrit le message complet sur le serveur. Rend une phrase en cas d'échec. */
  assurerSurServeur: () => Promise<string | null>;
  /** Demande l'envoi. Rend une phrase en cas d'échec. */
  envoyer: () => Promise<string | null>;
};

export function texteMailNonEnvoye(objet: string, cause: string): string {
  const nom = objet.trim() === "" ? "sans objet" : `« ${objet.trim()} »`;
  return `Votre mail ${nom} n'a pas été envoyé, il est dans vos brouillons. ${cause}`;
}

async function derouler(etapes: EtapesEnvoi): Promise<string | null> {
  try {
    await etapes.enregistrer();
    // Base fermée pendant l'attente : le message complet est écrit juste après sur le serveur, l'envoi peut continuer.
    await etapes.attendreFile().catch(() => undefined);
    return (await etapes.assurerSurServeur()) ?? (await etapes.envoyer());
  } catch {
    return TEXTE_ENVOI_IMPOSSIBLE;
  }
}

/** Rend `null` si le message est parti, sinon la phrase d'échec, après l'avoir montrée ou annoncée. */
export async function conduireEnvoi(envoi: {
  objet: string;
  etapes: EtapesEnvoi;
  ecranPresent: () => boolean;
  afficher: (erreur: string) => void;
  annoncer: (texte: string) => void;
}): Promise<string | null> {
  const erreur = await suivreOperation("mail", () => derouler(envoi.etapes));
  if (erreur !== null) {
    if (envoi.ecranPresent()) envoi.afficher(erreur);
    else envoi.annoncer(texteMailNonEnvoye(envoi.objet, erreur));
  }
  return erreur;
}
