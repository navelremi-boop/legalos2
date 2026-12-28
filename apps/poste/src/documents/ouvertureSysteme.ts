import { invoke } from "@tauri-apps/api/core";

/**
 * Remise d'un document du cache au programme du système. Le Rust reçoit un identifiant, jamais un chemin : la page ne
 * peut faire ouvrir ni un autre fichier, ni un fichier qui lancerait un programme.
 */

let retenue = false;

/** Recettes seulement : le Rust vérifie tout, sans lancer de programme sur l'ordinateur. */
export function retenirOuverturesPourLaRecette(): void {
  retenue = true;
}

export function phraseOuvertureRefusee(code: unknown, nom: string): string {
  if (code === "type_refuse") {
    return `« ${nom} » peut lancer un programme : LEGAL OS ne l'ouvre pas.`;
  }
  return `Aucun programme de cet ordinateur n'a pu ouvrir « ${nom} ». Le document reste dans le classeur.`;
}

/** Rejette avec la phrase à afficher. */
export async function ouvrirAvecLeSysteme(documentId: string, nom: string): Promise<void> {
  try {
    await invoke("ouvrir_document_cache", { documentId, lancer: !retenue });
  } catch (code) {
    throw new Error(phraseOuvertureRefusee(code, nom));
  }
}
