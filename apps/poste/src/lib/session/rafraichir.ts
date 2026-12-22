import { invoke } from "@tauri-apps/api/core";
import { jetonExpireBientot } from "@/lib/session/expirationJeton";
import { loadInstanceUrl, loadSessionTokens, saveAccessToken } from "@/lib/session/storage";

const MARGE_MS = 60_000;

let enCours: Promise<string | null> | null = null;

/** Jeton d'accès utilisable. Le renouvelle depuis le trousseau s'il manque ou s'il expire bientôt. */
export function assurerJetonAcces(forcer = false): Promise<string | null> {
  const actuel = loadSessionTokens().accessToken;
  if (!forcer && actuel !== null && actuel !== "" && !jetonExpireBientot(actuel, Date.now(), MARGE_MS)) {
    return Promise.resolve(actuel);
  }
  if (enCours === null) {
    enCours = renouveler().finally(() => {
      enCours = null;
    });
  }
  return enCours;
}

async function renouveler(): Promise<string | null> {
  const instanceUrl = loadInstanceUrl();
  if (instanceUrl === null) return loadSessionTokens().accessToken;
  try {
    const access = await invoke<string>("rafraichir_acces", { instanceUrl });
    if (access === "") return null;
    saveAccessToken(access);
    return access;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("révoqué") || message.includes("absent")) return null;
    return loadSessionTokens().accessToken;
  }
}
