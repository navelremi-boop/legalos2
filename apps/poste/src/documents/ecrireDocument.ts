import { getPowerSyncDatabase } from "@/sync/database";
import { validerNomClasseur } from "@/documents/classeurLogique";

export type ResultatEcritureDocument =
  | {
      ok: true;
      id: string;
      nom: string;
      dossier_id: string;
      repertoire_id: string | null;
      revision: number;
    }
  | { ok: false; message: string };

async function memoriserRevision(id: string): Promise<void> {
  const database = await getPowerSyncDatabase();
  await database.execute(
    "CREATE TABLE IF NOT EXISTS revision_edition (id TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
  );
  const rows = await database.getAll<{ revision: number | null }>(
    "SELECT revision FROM documents WHERE id = ? LIMIT 1",
    [id],
  );
  const depuisLigne = rows[0]?.revision ?? 1;
  const deja = await database.getAll<{ revision: number | null }>(
    "SELECT revision FROM revision_edition WHERE id = ? LIMIT 1",
    [id],
  );
  const depuisEdition = deja[0]?.revision ?? 0;
  const revision = Math.max(depuisLigne, depuisEdition);
  await database.execute(
    "INSERT INTO revision_edition (id, revision) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision",
    [id, revision],
  );
}

/** Déplace un document (`repertoire_id` : null = racine) — sans nouvelle version. */
export async function deplacerDocument(params: {
  documentId: string;
  baseRevision: number;
  repertoireId: string | null;
}): Promise<ResultatEcritureDocument> {
  const { documentId, repertoireId } = params;
  await memoriserRevision(documentId);
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<{
    dossier_id: string;
    nom: string;
    revision: number | null;
  }>("SELECT dossier_id, nom, revision FROM documents WHERE id = ? LIMIT 1", [documentId]);
  const courant = rows[0];
  if (courant === undefined) {
    return { ok: false, message: "Document introuvable." };
  }
  await database.writeTransaction(async (tx) => {
    await tx.execute("UPDATE documents SET repertoire_id = ? WHERE id = ?", [
      repertoireId,
      documentId,
    ]);
  });
  return {
    ok: true,
    id: documentId,
    nom: courant.nom,
    dossier_id: courant.dossier_id,
    repertoire_id: repertoireId,
    revision: (courant.revision ?? 1) + 1,
  };
}

/**
 * Renomme un document (l'extension du fichier est conservée ; pas de nouvelle version).
 * `nom` peut être saisi sans extension : l'extension d'origine est rétabli.
 */
export async function renommerDocument(params: {
  documentId: string;
  baseRevision: number;
  nom: string;
}): Promise<ResultatEcritureDocument> {
  const { documentId, nom } = params;
  await memoriserRevision(documentId);
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<{
    dossier_id: string;
    nom: string;
    repertoire_id: string | null;
    revision: number | null;
  }>("SELECT dossier_id, nom, repertoire_id, revision FROM documents WHERE id = ? LIMIT 1", [
    documentId,
  ]);
  const courant = rows[0];
  if (courant === undefined) {
    return { ok: false, message: "Document introuvable." };
  }
  const extension = extensionDe(courant.nom);
  let base = nom.trim();
  if (extension !== "" && base.toLowerCase().endsWith(`.${extension.toLowerCase()}`)) {
    base = base.slice(0, -(extension.length + 1));
  }
  const candidat = extension === "" ? base : `${base}.${extension}`;
  const valide = validerNomClasseur(candidat);
  if (!valide.ok) return valide;
  await database.writeTransaction(async (tx) => {
    await tx.execute("UPDATE documents SET nom = ? WHERE id = ?", [valide.nom, documentId]);
  });
  return {
    ok: true,
    id: documentId,
    nom: valide.nom,
    dossier_id: courant.dossier_id,
    repertoire_id: courant.repertoire_id,
    revision: (courant.revision ?? 1) + 1,
  };
}

function extensionDe(nom: string): string {
  const base = nom.replace(/^.*[/\\]/, "");
  const point = base.lastIndexOf(".");
  if (point <= 0 || point === base.length - 1) return "";
  return base.slice(point + 1);
}
