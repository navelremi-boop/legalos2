import { MESSAGE_CABINET_INCONNU, resoudreCabinetId } from "@/lib/session/cabinetCourant";
import { loadCabinetId, loadSessionTokens } from "@/lib/session/storage";
import { getPowerSyncDatabase } from "@/sync/database";

/**
 * Point d'accès unique à l'identifiant du cabinet du poste (jeton, session, puis seule ligne locale).
 * `null` tant que le cabinet n'est pas connu (première synchronisation pas terminée).
 */
export function lireCabinetCourant(): Promise<string | null> {
  return resoudreCabinetId({
    jeton: () => loadSessionTokens().accessToken,
    conserve: loadCabinetId,
    idsLocaux: async () => {
      const database = await getPowerSyncDatabase();
      const lignes = await database.getAll<{ id: string }>("SELECT id FROM cabinets LIMIT 2");
      return lignes.map((ligne) => ligne.id);
    },
  });
}

/** Vrai quand la ligne du cabinet courant est déjà dans la base locale. */
export async function cabinetLocalPresent(): Promise<boolean> {
  const id = await lireCabinetCourant();
  if (id === null) return false;
  const database = await getPowerSyncDatabase();
  const lignes = await database.getAll<{ id: string }>(
    "SELECT id FROM cabinets WHERE id = ? LIMIT 1",
    [id],
  );
  return lignes.length > 0;
}

/** Pour le code qui ne peut rien faire sans cabinet (crochets de recette) : échoue avec le message en français. */
export async function exigerCabinetCourant(): Promise<string> {
  const id = await lireCabinetCourant();
  if (id === null) throw new Error(MESSAGE_CABINET_INCONNU);
  return id;
}
