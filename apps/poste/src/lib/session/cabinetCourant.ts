/**
 * Identifiant du cabinet du poste. Jamais une constante : il vient, dans cet ordre,
 *   1. du jeton d'accès (claim `cabinet_id`) ;
 *   2. de l'identifiant conservé avec la session (lu au dernier jeton reçu), pour reprendre hors ligne
 *      quand le jeton n'est plus en mémoire ;
 *   3. à défaut, de la seule ligne de la table locale `cabinets` synchronisée.
 * Tant qu'aucune de ces sources n'en donne un, le cabinet est « pas encore connu » : `null`.
 *
 * Ce module est pur : il ne touche ni au stockage ni à la base. Les lectures sont fournies par l'appelant
 * (voir `sync/cabinetCourant.ts`). Décodage du jeton sans vérification cryptographique : le serveur reste
 * la source d'autorité.
 */

const FORME_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function estIdentifiantCabinet(valeur: unknown): valeur is string {
  return typeof valeur === "string" && FORME_UUID.test(valeur);
}

/** Claim `cabinet_id` du jeton d'accès, ou `null` si le jeton est absent, illisible ou sans ce claim. */
export function cabinetIdDepuisJeton(jeton: string | null | undefined): string | null {
  if (jeton === null || jeton === undefined || jeton.trim() === "") return null;
  const segment = jeton.split(".")[1];
  if (segment === undefined || segment === "") return null;
  try {
    const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    const corps: unknown = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
    if (corps === null || typeof corps !== "object" || !("cabinet_id" in corps)) return null;
    const id = corps.cabinet_id;
    return estIdentifiantCabinet(id) ? id.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Seule ligne de la table locale `cabinets`. `null` s'il n'y en a aucune (première synchronisation pas
 * terminée) ou plus d'une (ambigu : on ne devine pas).
 */
export function uniqueCabinetLocal(idsLocaux: readonly string[]): string | null {
  const ids = idsLocaux.filter(estIdentifiantCabinet);
  if (ids.length !== 1) return null;
  return ids[0]?.toLowerCase() ?? null;
}

export type SourcesCabinet = {
  /** Jeton d'accès en mémoire, s'il y en a un. */
  jeton: () => string | null;
  /** Identifiant conservé avec la session. */
  conserve: () => string | null;
  /** Identifiants de la table locale `cabinets` (deux suffisent à voir l'ambiguïté). */
  idsLocaux: () => Promise<readonly string[]>;
};

/** Résout l'identifiant du cabinet ; `null` tant qu'il n'est pas connu. Ne lève pas : une lecture locale en échec vaut « inconnu ». */
export async function resoudreCabinetId(sources: SourcesCabinet): Promise<string | null> {
  const depuisJeton = cabinetIdDepuisJeton(sources.jeton());
  if (depuisJeton !== null) return depuisJeton;
  const conserve = sources.conserve();
  if (estIdentifiantCabinet(conserve)) return conserve.toLowerCase();
  try {
    return uniqueCabinetLocal(await sources.idsLocaux());
  } catch {
    return null;
  }
}

export const MESSAGE_CABINET_INCONNU =
  "Cabinet pas encore connu : en attente de la première synchronisation.";
