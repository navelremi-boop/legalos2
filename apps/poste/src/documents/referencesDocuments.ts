import { invoke } from "@tauri-apps/api/core";
import { codeErreur } from "@/lib/session/commandes";

/**
 * Ce que le Rust sait des documents du cache (`src-tauri/src/references.rs`) : lesquels portent un contenu que
 * l'instance n'a pas, et de quelle version ils sont issus.
 */

export type DocumentNonRenvoye = {
  document_id: string;
  nom: string;
  /** Version dont le fichier est issu ; `null` pour un document jamais scellé, ou d'origine inconnue. */
  base_numero: number | null;
  /** Version préparée dont le scellement n'est pas confirmé. */
  envoi: { numero: number; empreinte: string } | null;
};

export function documentsNonRenvoyes(): Promise<DocumentNonRenvoye[]> {
  return invoke<DocumentNonRenvoye[]>("documents_non_renvoyes");
}

export async function documentNonRenvoye(documentId: string): Promise<DocumentNonRenvoye | null> {
  const trouves = await invoke<DocumentNonRenvoye[]>("documents_non_renvoyes", { documentId });
  return trouves[0] ?? null;
}

/**
 * À appeler après chaque scellement réussi. Un échec ne remet pas l'envoi en cause : le document reste compté non
 * envoyé jusqu'à ce que la version scellée revienne par la synchro, qui le reconnaît.
 */
export async function marquerScelle(documentId: string, empreinte: string, numero: number): Promise<void> {
  try {
    await invoke("marquer_document_scelle", { documentId, empreinte, numero });
  } catch {
    /* voir ci-dessus */
  }
}

/** À appeler entre la préparation d'une version et le dépôt : si la réponse au scellement se perd, c'est ce numéro
 * qu'il faut redemander. */
export async function noterEnvoi(documentId: string, empreinte: string, numero: number): Promise<void> {
  await invoke("noter_envoi_document", { documentId, empreinte, numero });
}

/** L'instance rend parfois un fragment (« nom déjà pris ») : majuscule et point pour l'affichage. */
function enPhrase(texte: string): string {
  const net = texte.trim();
  return net === "" ? net : `${net.charAt(0).toUpperCase()}${net.slice(1)}${/[.!?]$/u.test(net) ? "" : "."}`;
}

/** Réponse HTTP d'échec de l'instance ou de son stockage pendant l'envoi d'un document. */
export class VersionRefusee extends Error {
  readonly etape: string;
  readonly statut: number;
  /** Phrase à montrer. */
  override readonly cause: string;

  constructor(etape: string, statut: number, cause: string) {
    super(`${etape} ${String(statut)}`);
    this.name = "VersionRefusee";
    this.etape = etape;
    this.statut = statut;
    this.cause = enPhrase(cause);
  }

  /** L'instance répondra la même chose au prochain essai. */
  get definitive(): boolean {
    return [400, 403, 404, 409, 413, 422].includes(this.statut);
  }
}

/** Le Rust rend les échecs de dépôt en texte : « dépôt HTTP 413 … » est une réponse du stockage, le reste une panne. */
export function erreurDeDepot(erreur: unknown): Error {
  const texte = codeErreur(erreur);
  const statut = /^dépôt HTTP (\d{3})/u.exec(texte)?.[1];
  if (statut === undefined) return new Error(texte);
  return new VersionRefusee("dépôt", Number(statut), `Le stockage du cabinet a refusé ce fichier (${statut}).`);
}
