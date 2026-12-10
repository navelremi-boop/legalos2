/**
 * Écritures locales des sous-chemises (PowerSync → file d'envoi).
 * Hors ligne : la ligne apparaît immédiatement ; l'API est appelée au reconnect.
 */
import { getPowerSyncDatabase } from "@/sync/database";
import { validerNomClasseur } from "@/documents/classeurLogique";
import type { ResultatCorbeille, ResultatEcritureRepertoire } from "@/documents/ecrireRepertoire";

type DossierLocal = {
  cabinet_id: string;
  visibilite: string | null;
};

async function memoriserRevision(table: "repertoires" | "documents", id: string): Promise<number> {
  const database = await getPowerSyncDatabase();
  await database.execute(
    "CREATE TABLE IF NOT EXISTS revision_edition (id TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
  );
  const rows = await database.getAll<{ revision: number | null }>(
    `SELECT revision FROM ${table} WHERE id = ? LIMIT 1`,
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
  return revision;
}

async function dossierOuErreur(dossierId: string): Promise<DossierLocal | { message: string }> {
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<DossierLocal>(
    "SELECT cabinet_id, visibilite FROM dossiers WHERE id = ? LIMIT 1",
    [dossierId],
  );
  const dossier = rows[0];
  if (dossier === undefined || dossier.cabinet_id === "") {
    return { message: "Dossier introuvable." };
  }
  return dossier;
}

/** Crée une sous-chemise en local (PUT → POST /repertoires). */
export async function creerSousChemiseLocal(params: {
  dossierId: string;
  parentId: string | null;
  nom: string;
  id?: string;
}): Promise<ResultatEcritureRepertoire> {
  const valide = validerNomClasseur(params.nom);
  if (!valide.ok) return valide;
  const dossier = await dossierOuErreur(params.dossierId);
  if (!("cabinet_id" in dossier)) {
    return { ok: false, message: dossier.message };
  }
  const id = params.id ?? crypto.randomUUID();
  const creeLe = new Date().toISOString();
  const visibilite = dossier.visibilite === "restreint" ? "restreint" : "public";
  const database = await getPowerSyncDatabase();
  const freres = await database.getAll<{ ordre: number | null }>(
    params.parentId === null
      ? `SELECT ordre FROM repertoires
         WHERE dossier_id = ? AND parent_id IS NULL
           AND (supprime_le IS NULL OR supprime_le = '')`
      : `SELECT ordre FROM repertoires
         WHERE dossier_id = ? AND parent_id = ?
           AND (supprime_le IS NULL OR supprime_le = '')`,
    params.parentId === null ? [params.dossierId] : [params.dossierId, params.parentId],
  );
  let maxOrdre = 0;
  for (const f of freres) {
    if ((f.ordre ?? 0) > maxOrdre) maxOrdre = f.ordre ?? 0;
  }
  const ordre = maxOrdre + 1;
  try {
    await database.writeTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO repertoires (
          id, cabinet_id, dossier_id, parent_id, nom, ordre,
          visibilite, revision, cree_le,
          supprime_le, supprime_par, parent_avant, origine_modele_sous_chemise_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, NULL, NULL)`,
        [
          id,
          dossier.cabinet_id,
          params.dossierId,
          params.parentId,
          valide.nom,
          ordre,
          visibilite,
          creeLe,
        ],
      );
    });
  } catch (erreur) {
    const message = erreur instanceof Error ? erreur.message : "Écriture locale refusée.";
    return { ok: false, message: `Sous-chemise non créée : ${message}` };
  }
  return {
    ok: true,
    id,
    nom: valide.nom,
    parent_id: params.parentId,
    ordre,
    revision: 1,
    dossier_id: params.dossierId,
  };
}

/** Renomme une sous-chemise en local (PATCH). */
export async function renommerSousChemiseLocal(params: {
  repertoireId: string;
  nom: string;
}): Promise<ResultatEcritureRepertoire> {
  const valide = validerNomClasseur(params.nom);
  if (!valide.ok) return valide;
  await memoriserRevision("repertoires", params.repertoireId);
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<{
    dossier_id: string;
    parent_id: string | null;
    ordre: number | null;
    revision: number | null;
  }>("SELECT dossier_id, parent_id, ordre, revision FROM repertoires WHERE id = ? LIMIT 1", [
    params.repertoireId,
  ]);
  const courant = rows[0];
  if (courant === undefined) {
    return { ok: false, message: "Sous-chemise introuvable." };
  }
  await database.writeTransaction(async (tx) => {
    await tx.execute("UPDATE repertoires SET nom = ? WHERE id = ?", [
      valide.nom,
      params.repertoireId,
    ]);
  });
  return {
    ok: true,
    id: params.repertoireId,
    nom: valide.nom,
    parent_id: courant.parent_id,
    ordre: courant.ordre ?? 0,
    revision: (courant.revision ?? 1) + 1,
    dossier_id: courant.dossier_id,
  };
}

/** Déplace une sous-chemise en local (PATCH parent_id). */
export async function deplacerSousChemiseLocal(params: {
  repertoireId: string;
  parentId: string | null;
}): Promise<ResultatEcritureRepertoire> {
  await memoriserRevision("repertoires", params.repertoireId);
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<{
    dossier_id: string;
    nom: string;
    ordre: number | null;
    revision: number | null;
  }>("SELECT dossier_id, nom, ordre, revision FROM repertoires WHERE id = ? LIMIT 1", [
    params.repertoireId,
  ]);
  const courant = rows[0];
  if (courant === undefined) {
    return { ok: false, message: "Sous-chemise introuvable." };
  }
  await database.writeTransaction(async (tx) => {
    await tx.execute("UPDATE repertoires SET parent_id = ? WHERE id = ?", [
      params.parentId,
      params.repertoireId,
    ]);
  });
  return {
    ok: true,
    id: params.repertoireId,
    nom: courant.nom,
    parent_id: params.parentId,
    ordre: courant.ordre ?? 0,
    revision: (courant.revision ?? 1) + 1,
    dossier_id: courant.dossier_id,
  };
}

/**
 * Soft-delete local : pose `supprime_le` ; le connecteur appelle POST …/corbeille.
 * Descendants marqués en une passe (CTE) pour l'affichage hors ligne.
 */
export async function mettreEnCorbeilleLocal(params: {
  kind: "repertoire" | "document";
  id: string;
  auteurId: string | null;
}): Promise<ResultatCorbeille> {
  const maintenant = new Date().toISOString();
  const database = await getPowerSyncDatabase();
  if (params.kind === "document") {
    await memoriserRevision("documents", params.id);
    await database.writeTransaction(async (tx) => {
      await tx.execute(
        `UPDATE documents
         SET parent_avant = COALESCE(parent_avant, repertoire_id),
             repertoire_id = NULL,
             supprime_le = ?,
             supprime_par = ?
         WHERE id = ? AND (supprime_le IS NULL OR supprime_le = '')`,
        [maintenant, params.auteurId, params.id],
      );
    });
    return { ok: true };
  }
  await memoriserRevision("repertoires", params.id);
  const rows = await database.getAll<{ dossier_id: string }>(
    "SELECT dossier_id FROM repertoires WHERE id = ? LIMIT 1",
    [params.id],
  );
  if (rows[0] === undefined) {
    return { ok: false, message: "Sous-chemise introuvable." };
  }
  // Soft-delete de la racine seule : l'API propage aux descendants à l'upload.
  await database.writeTransaction(async (tx) => {
    await tx.execute(
      `UPDATE repertoires
       SET parent_avant = COALESCE(parent_avant, parent_id),
           parent_id = NULL,
           supprime_le = ?,
           supprime_par = ?
       WHERE id = ? AND (supprime_le IS NULL OR supprime_le = '')`,
      [maintenant, params.auteurId, params.id],
    );
  });
  return { ok: true };
}

export async function restaurerDeCorbeilleLocal(params: {
  kind: "repertoire" | "document";
  id: string;
}): Promise<ResultatCorbeille> {
  const database = await getPowerSyncDatabase();
  if (params.kind === "document") {
    await memoriserRevision("documents", params.id);
    await database.writeTransaction(async (tx) => {
      await tx.execute(
        `UPDATE documents
         SET repertoire_id = COALESCE(parent_avant, repertoire_id),
             parent_avant = NULL,
             supprime_le = NULL,
             supprime_par = NULL
         WHERE id = ?`,
        [params.id],
      );
    });
    return { ok: true };
  }
  await memoriserRevision("repertoires", params.id);
  await database.writeTransaction(async (tx) => {
    await tx.execute(
      `UPDATE repertoires
       SET parent_id = COALESCE(parent_avant, parent_id),
           parent_avant = NULL,
           supprime_le = NULL,
           supprime_par = NULL
       WHERE id = ?`,
      [params.id],
    );
  });
  return { ok: true };
}
