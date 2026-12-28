import { cabinetIdDepuisJeton } from "@/lib/session/cabinetCourant";
import { compteDeLaSession } from "@/lib/session/utilisateurCourant";

/**
 * Ce que l'interface garde de la session. Le jeton d'accès reste en mémoire. Le stockage du navigateur ne contient que
 * l'adresse et l'e-mail de la dernière connexion, pour préremplir le formulaire : ils n'ouvrent rien.
 */

const STORAGE_INSTANCE = "legalos.instance_url";
const STORAGE_ACCOUNT_EMAIL = "legalos.account_email";
/** Clés d'anciennes versions : plus lues, supprimées au démarrage. */
const CLES_ABANDONNEES = [
  "legalos.access_token",
  "legalos.refresh_token",
  "legalos.cabinet_id",
  "legalos.situation",
  "legalos.initial_sync_done",
] as const;

let accessToken: string | null = null;
let generation = 0;

export function purgerAnciennesCles(): void {
  for (const cle of CLES_ABANDONNEES) localStorage.removeItem(cle);
}

/** Adresse e-mail de la dernière connexion (pas un secret) : préremplissage et initiales de l'avatar. */
export function loadAccountEmail(): string | null {
  return localStorage.getItem(STORAGE_ACCOUNT_EMAIL);
}

export function saveAccountEmail(email: string): void {
  localStorage.setItem(STORAGE_ACCOUNT_EMAIL, email);
}

/** Adresse de l'instance de la session ouverte, rendue par le Rust ; `null` sans session. */
export function loadInstanceUrl(): string | null {
  return compteDeLaSession()?.instance ?? null;
}

/** Adresse de la dernière connexion : préremplissage du formulaire seulement. */
export function loadLastInstanceUrl(): string | null {
  return localStorage.getItem(STORAGE_INSTANCE);
}

export function saveInstanceUrl(url: string): void {
  localStorage.setItem(STORAGE_INSTANCE, url);
}

export function loadSessionTokens(): { accessToken: string | null } {
  return { accessToken };
}

/** Identifiant du cabinet de la session, disponible hors ligne ; à défaut, celui du jeton en mémoire. */
export function loadCabinetId(): string | null {
  return compteDeLaSession()?.cabinetId ?? cabinetIdDepuisJeton(accessToken);
}

export function saveAccessToken(access: string): void {
  accessToken = access;
}

/** Change à chaque verrouillage, fermeture ou refus : une réponse demandée avant n'est plus à ranger. */
export function generationJeton(): number {
  return generation;
}

export function oublierJetonAcces(): void {
  accessToken = null;
  generation += 1;
}
