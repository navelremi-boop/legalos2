import { getPowerSyncDatabase } from "@/sync/database";

export type RegleDestination = "pieces_jointes" | "fusion" | "import";

/**
 * Résout la sous-chemise cible d'après le modèle du type de dossier et
 * `origine_modele_sous_chemise_id` sur les répertoires du dossier.
 * Si la sous-chemise du modèle a disparu : racine (`null`), sans erreur.
 */
export async function destinationParRegle(
  dossierId: string,
  regle: RegleDestination,
): Promise<string | null> {
  const database = await getPowerSyncDatabase();
  const dossiers = await database.getAll<{ type_dossier: string | null; cabinet_id: string }>(
    "SELECT type_dossier, cabinet_id FROM dossiers WHERE id = ?",
    [dossierId],
  );
  const dossier = dossiers[0];
  if (dossier === undefined || dossier.type_dossier === null || dossier.type_dossier === "") {
    return null;
  }
  const sql =
    regle === "pieces_jointes"
      ? "SELECT repertoire_pieces_jointes_id AS cible FROM modeles_arborescence WHERE cabinet_id = ? AND type_dossier = ? LIMIT 1"
      : regle === "fusion"
        ? "SELECT repertoire_fusion_id AS cible FROM modeles_arborescence WHERE cabinet_id = ? AND type_dossier = ? LIMIT 1"
        : "SELECT repertoire_import_id AS cible FROM modeles_arborescence WHERE cabinet_id = ? AND type_dossier = ? LIMIT 1";
  const modeles = await database.getAll<{ cible: string | null }>(sql, [
    dossier.cabinet_id,
    dossier.type_dossier,
  ]);
  const cibleModele = modeles[0]?.cible ?? null;
  if (cibleModele === null || cibleModele === "") {
    return null;
  }
  const trouves = await database.getAll<{ id: string }>(
    `SELECT id FROM repertoires
     WHERE dossier_id = ? AND origine_modele_sous_chemise_id = ? AND (supprime_le IS NULL OR supprime_le = '')
     LIMIT 1`,
    [dossierId, cibleModele],
  );
  return trouves[0]?.id ?? null;
}
