import { getPowerSyncDatabase } from "@/sync/database";

/** Lectures et écritures locales de l'écran Réglages (aucun SQL dans le composant). */

export type EtatSynchroReglages = {
  conflits: number;
  refus: string | null;
  cabinet: { nom: string; slug: string } | null;
};

export async function lireEtatSynchro(cabinetId: string | null): Promise<EtatSynchroReglages> {
  const database = await getPowerSyncDatabase();
  const [conflits, refus, cabinets] = await Promise.all([
    database.getAll<{ n: number }>(
      "SELECT COUNT(*) AS n FROM journal_modifications WHERE conflit = 1",
    ),
    database.getAll<{ message: string }>(
      "SELECT message FROM refus_sync ORDER BY cree_le DESC LIMIT 1",
    ),
    cabinetId === null
      ? Promise.resolve([] as { nom: string; slug: string }[])
      : database.getAll<{ nom: string; slug: string }>(
          "SELECT nom, slug FROM cabinets WHERE id = ? LIMIT 1",
          [cabinetId],
        ),
  ]);
  return {
    conflits: conflits[0]?.n ?? 0,
    refus: refus[0]?.message ?? null,
    cabinet: cabinets[0] ?? null,
  };
}

export type CabinetReglages = {
  nom: string;
  slug: string;
  reference_modele: string | null;
  reference_remise_a_zero: string | null;
};

export async function lireCabinetReglages(cabinetId: string): Promise<CabinetReglages | null> {
  const database = await getPowerSyncDatabase();
  const lignes = await database.getAll<CabinetReglages>(
    "SELECT nom, slug, reference_modele, reference_remise_a_zero FROM cabinets WHERE id = ? LIMIT 1",
    [cabinetId],
  );
  return lignes[0] ?? null;
}

/**
 * Écrit le nom et/ou le nom court du cabinet dans la base locale ; la file d'envoi PowerSync les porte à l'API.
 * La révision lue est mémorisée avant l'écriture (même chemin que le téléversement).
 */
export async function enregistrerIdentiteCabinet(
  cabinetId: string,
  champs: { nom?: string; slug?: string },
): Promise<void> {
  const colonnes: string[] = [];
  const valeurs: string[] = [];
  if (champs.nom !== undefined) {
    colonnes.push("nom = ?");
    valeurs.push(champs.nom);
  }
  if (champs.slug !== undefined) {
    colonnes.push("slug = ?");
    valeurs.push(champs.slug);
  }
  if (colonnes.length === 0) return;
  const database = await getPowerSyncDatabase();
  const actuels = await database.getAll<{ revision: number | null }>(
    "SELECT revision FROM cabinets WHERE id = ?",
    [cabinetId],
  );
  const revision = actuels[0]?.revision ?? 1;
  await database.execute(
    "CREATE TABLE IF NOT EXISTS revision_edition (id TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
  );
  await database.execute(
    "INSERT INTO revision_edition (id, revision) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET revision = excluded.revision",
    [cabinetId, revision],
  );
  // Les noms de colonnes viennent de la liste fermée ci-dessus, jamais de la saisie.
  await database.execute(`UPDATE cabinets SET ${colonnes.join(", ")} WHERE id = ?`, [
    ...valeurs,
    cabinetId,
  ]);
}
