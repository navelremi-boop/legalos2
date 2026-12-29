import { invoke } from "@tauri-apps/api/core";
import { codeErreur } from "@/lib/session/commandes";
import { jetonExpireBientot } from "@/lib/session/expirationJeton";
import { generationJeton, loadSessionTokens, oublierJetonAcces, saveAccessToken } from "@/lib/session/storage";

const MARGE_MS = 60_000;
/** Codes du Rust qui disent qu'il n'y a plus de session utilisable. Tout autre échec est passager. */
const SANS_SESSION: ReadonlySet<string> = new Set(["jeton_refuse", "session_fermee", "session_verrouillee"]);

let sessionPerdue = false;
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

/**
 * Pourquoi `assurerJetonAcces` vient de rendre `null`, à dire à l'écran. Statut 0 : l'instance ne répond pas, et la
 * session reste bonne. Inviter alors à se reconnecter ferait perdre l'accès aux dossiers, qui demande le réseau.
 */
export function refusSansJeton(): { statut: 0 | 401; message: string } {
  return sessionPerdue
    ? { statut: 401, message: "La session a expiré. Reconnectez-vous." }
    : { statut: 0, message: "L'instance est injoignable." };
}

async function renouveler(generation: number): Promise<string | null> {
  try {
    const access = await invoke<string>("rafraichir_acces");
    // Session verrouillée, fermée ou rouverte pendant l'échange : cette réponse n'est plus la sienne.
    if (generation !== generationJeton() || access === "") return null;
    saveAccessToken(access);
    sessionPerdue = false;
    return access;
  } catch (erreur) {
    if (generation !== generationJeton()) return null;
    sessionPerdue = SANS_SESSION.has(codeErreur(erreur));
    if (sessionPerdue) {
      oublierJetonAcces();
      return null;
    }
    return loadSessionTokens().accessToken;
  }
}
