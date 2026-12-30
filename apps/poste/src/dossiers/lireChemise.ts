import { getPowerSyncDatabase } from "@/sync/database";

/** Couleur de chemise d'un dossier du poste ; `null` : dossier absent ou plus accessible. */
export async function lireChemise(dossierId: string): Promise<string | null> {
  const database = await getPowerSyncDatabase();
  const lus = await database.getAll<{ chemise: string }>("SELECT chemise FROM dossiers WHERE id = ?", [dossierId]);
  return lus[0]?.chemise ?? null;
}
