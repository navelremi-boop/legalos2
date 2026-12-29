import type { CommonPowerSyncDatabase } from "@powersync/common";

export type QualiteChoix = { id: string; libelle: string };

/** Qualités que l'on peut encore donner : les archivées sont refusées par l'instance. */
export function lireQualites(base: Pick<CommonPowerSyncDatabase, "getAll">): Promise<QualiteChoix[]> {
  return base.getAll<QualiteChoix>(
    "SELECT id, libelle FROM qualites WHERE COALESCE(archivee, 0) = 0 ORDER BY libelle COLLATE NOCASE",
  );
}

type Rattachement = { contactId: string; dossierId: string; qualiteId: string };

/**
 * Relie un contact existant à un dossier : une ligne d'intervenant qui porte son identifiant, jamais une copie de la
 * fiche. Rend `deja` sans rien écrire si le contact y a déjà cette qualité.
 */
export async function relierContact(
  base: Pick<CommonPowerSyncDatabase, "writeTransaction">,
  { contactId, dossierId, qualiteId }: Rattachement,
): Promise<"relie" | "deja"> {
  return base.writeTransaction(async (tx) => {
    const dossiers = await tx.getAll<{ cabinet_id: string }>("SELECT cabinet_id FROM dossiers WHERE id = ?", [dossierId]);
    const cabinetId = dossiers[0]?.cabinet_id;
    if (cabinetId === undefined) throw new Error("Dossier introuvable");
    const presents = await tx.getAll<{ id: string }>(
      "SELECT id FROM dossier_intervenants WHERE dossier_id = ? AND contact_id = ? AND qualite_id = ? LIMIT 1",
      [dossierId, contactId, qualiteId],
    );
    if (presents.length > 0) return "deja";
    await tx.execute(
      `INSERT INTO dossier_intervenants (id, cabinet_id, dossier_id, contact_id, qualite_id, rattache_a, note, revision, cree_le)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, ?)`,
      [crypto.randomUUID(), cabinetId, dossierId, contactId, qualiteId, new Date().toISOString()],
    );
    return "relie";
  });
}
