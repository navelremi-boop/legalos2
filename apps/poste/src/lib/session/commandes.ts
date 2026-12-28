import { invoke } from "@tauri-apps/api/core";

/**
 * Commandes de session du Rust (`src-tauri/src/session.rs`, `effacement.rs`). Le Rust garde le jeton de
 * rafraîchissement et le vérificateur : aucune de ces commandes ne les rend.
 */

export type EtatSession = {
  etat: "absente" | "illisible" | "effacement_inacheve" | "verrouillee" | "ouverte";
  motif:
    | "trop_d_echecs"
    /** L'instance a refusé le jeton de l'entrée, que le trousseau n'a pas laissé supprimer. */
    | "jeton_refuse"
    | "identite_differente"
    | "effacement_acheve"
    /** Les données sont effacées ; le trousseau a refusé de supprimer l'ancienne entrée. `message` dit la cause. */
    | "effacement_reste_trousseau"
    | null;
  message: string | null;
  instance: string | null;
  cabinet_id: string | null;
  utilisateur_id: string | null;
  base_presente: boolean;
};

export type Ouverture = (
  | { resultat: "ouverte" }
  /** Les données du poste sont à un autre compte. `non_envoyees` vaut `null` si le nombre n'a pas pu être lu. */
  | { resultat: "autre_compte"; connu: boolean; non_envoyees: number | null }
) & {
  /** Un effacement interrompu vient d'être achevé : la page en garde les données en mémoire. */
  effacement_acheve: boolean;
};

export type Deverrouillage =
  | { resultat: "ouverte" }
  | { resultat: "vide" }
  | { resultat: "refus"; restants: number }
  | { resultat: "fermee" };

export type FichierAnnexe = { document_id: string; nom: string };

/** Une commande Tauri rejette avec une chaîne : un code de session, ou une phrase pour l'effacement. */
export function codeErreur(erreur: unknown): string {
  if (typeof erreur === "string") return erreur;
  return erreur instanceof Error ? erreur.message : "";
}

/** Rejette si l'application ne peut pas se relancer. */
export async function relancerApplication(): Promise<void> {
  await invoke("relancer_application");
}

export function lireEtatSession(): Promise<EtatSession> {
  return invoke<EtatSession>("etat_session");
}

export function demanderOuverture(instance: string, jetonRefresh: string, motDePasse: string): Promise<Ouverture> {
  return invoke<Ouverture>("ouvrir_session", { instance, jetonRefresh, motDePasse });
}

export async function verrouillerSession(): Promise<void> {
  await invoke("verrouiller_session");
}

export function deverrouillerSession(motDePasse: string): Promise<Deverrouillage> {
  return invoke<Deverrouillage>("deverrouiller_session", { motDePasse });
}

export async function fermerSession(): Promise<void> {
  await invoke("fermer_session");
}

export function compterNonEnvoyees(): Promise<number> {
  return invoke<number>("compter_non_envoyees");
}

export function listerAnnexes(): Promise<FichierAnnexe[]> {
  return invoke<FichierAnnexe[]>("fichiers_annexes");
}

export async function effacerPoste(): Promise<void> {
  await invoke("effacer_poste");
}

export async function accuserBaseFermee(demande: number): Promise<void> {
  await invoke("accuser_base_fermee", { demande });
}
