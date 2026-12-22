import { invoke } from "@tauri-apps/api/core";
import { cabinetIdDepuisJeton, estIdentifiantCabinet } from "@/lib/session/cabinetCourant";

const STORAGE_INSTANCE = "legalos.instance_url";
const STORAGE_ACCOUNT_EMAIL = "legalos.account_email";
const STORAGE_CABINET_ID = "legalos.cabinet_id";
const LEGACY_ACCESS = "legalos.access_token";
const LEGACY_REFRESH = "legalos.refresh_token";

let accessToken: string | null = null;

function purgeBrowserTokens(): void {
  localStorage.removeItem(LEGACY_ACCESS);
  localStorage.removeItem(LEGACY_REFRESH);
}

/** Adresse e-mail du compte (pas un secret) : initiales de l'avatar, y compris hors ligne. */
export function loadAccountEmail(): string | null {
  return localStorage.getItem(STORAGE_ACCOUNT_EMAIL);
}

export function saveAccountEmail(email: string): void {
  localStorage.setItem(STORAGE_ACCOUNT_EMAIL, email);
}

export function loadInstanceUrl(): string | null {
  return localStorage.getItem(STORAGE_INSTANCE);
}

export function saveInstanceUrl(url: string): void {
  localStorage.setItem(STORAGE_INSTANCE, url);
}

export function loadSessionTokens(): {
  accessToken: string | null;
  refreshToken: null;
} {
  purgeBrowserTokens();
  return {
    accessToken,
    refreshToken: null,
  };
}

/** Identifiant du cabinet conservé avec la session (pas un secret) : reprise hors ligne sans jeton en mémoire. */
export function loadCabinetId(): string | null {
  const id = localStorage.getItem(STORAGE_CABINET_ID);
  return estIdentifiantCabinet(id) ? id : null;
}

export function saveAccessToken(access: string): void {
  accessToken = access;
  const cabinetId = cabinetIdDepuisJeton(access);
  if (cabinetId !== null) localStorage.setItem(STORAGE_CABINET_ID, cabinetId);
  purgeBrowserTokens();
}

export async function saveSessionTokens(access: string, refresh: string): Promise<void> {
  saveAccessToken(access);
  await invoke("keyring_store_refresh", { token: refresh });
}

export async function clearSession(): Promise<void> {
  accessToken = null;
  purgeBrowserTokens();
  localStorage.removeItem(STORAGE_ACCOUNT_EMAIL);
  localStorage.removeItem(STORAGE_CABINET_ID);
  await invoke("keyring_clear_refresh");
}

export function isOnboardingComplete(): boolean {
  return accessToken !== null && accessToken.length > 0;
}
