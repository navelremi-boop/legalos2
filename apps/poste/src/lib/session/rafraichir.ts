import { invoke } from "@tauri-apps/api/core";
import { codeErreur } from "@/lib/session/commandes";
import { jetonExpireBientot } from "@/lib/session/expirationJeton";
import { generationJeton, loadSessionTokens, oublierJetonAcces, saveAccessToken } from "@/lib/session/storage";

const MARGE_MS = 60_000;
/** Codes du Rust qui disent qu'il n'y a plus de session utilisable. Tout autre échec est passager. */
const SANS_SESSION: ReadonlySet<string> = new Set(["jeton_refuse", "session_fermee", "session_verrouillee"]);

let enCours: { generation: number; promesse: Promise<string | null> } | null = null;

/**
 * Jeton d'accès utilisable, renouvelé par le Rust s'il manque ou s'il expire bientôt. `null` : pas de jeton pour
 * l'instant. Ce n'est pas un refus : seul `etat_session` dit que la session est fermée.
 */
export function assurerJetonAcces(forcer = false): Promise<string | null> {
  const actuel = loadSessionTokens().accessToken;
  if (!forcer && actuel !== null && actuel !== "" && !jetonExpireBientot(actuel, Date.now(), MARGE_MS)) {
    return Promise.resolve(actuel);
  }
  const generation = generationJeton();
  if (enCours?.generation === generation) return enCours.promesse;
  const promesse = renouveler(generation).finally(() => {
    if (enCours?.promesse === promesse) enCours = null;
  });
  enCours = { generation, promesse };
  return promesse;
}

async function renouveler(generation: number): Promise<string | null> {
  try {
    const access = await invoke<string>("rafraichir_acces");
    // Session verrouillée, fermée ou rouverte pendant l'échange : cette réponse n'est plus la sienne.
    if (generation !== generationJeton() || access === "") return null;
    saveAccessToken(access);
    return access;
  } catch (erreur) {
    if (generation !== generationJeton()) return null;
    if (SANS_SESSION.has(codeErreur(erreur))) {
      oublierJetonAcces();
      return null;
    }
    return loadSessionTokens().accessToken;
  }
}
