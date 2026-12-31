import { PowerSyncTauriDatabase } from "@powersync/tauri-plugin";
import { invoke } from "@tauri-apps/api/core";
import { appDataDir } from "@tauri-apps/api/path";

import { borner } from "@/lib/borner";
import { AppSchema } from "@/sync/AppSchema";
import { nomBaseLocale } from "@/sync/cheminBaseLocale";
import { arreterPowersync } from "@/sync/connecterSync";
import { definirLectureFile } from "@/sync/fileEcritures";
import { creerPorteBase } from "@/sync/porteBase";
import { traceBase } from "@/sync/traceBase";

/** Une requête figée peut retenir l'arrêt de la synchro : passé ce délai, la base se rouvre sans l'attendre. */
const DELAI_ARRET_MS = 15_000;

const porte = creerPorteBase({ ouvrir: ouvrirBase, fermer: fermerBase });

/** Base locale de la session ouverte. Rejette avec `BaseFermee` quand aucune session ne l'autorise. */
export function getPowerSyncDatabase(): Promise<PowerSyncTauriDatabase> {
  return porte.obtenir();
}

/** Réservé au contrôleur de session : la coque ou la synchronisation initiale va s'afficher. */
export function autoriserBase(): void {
  porte.autoriser();
}

/** Réservé au contrôleur de session, une fois démontés les écrans qui lisent la base. */
export function closePowerSyncDatabase(): Promise<void> {
  return porte.fermer();
}

definirLectureFile(async () => (await (await getPowerSyncDatabase()).getUploadQueueStats()).count);

async function ouvrirBase(): Promise<PowerSyncTauriDatabase> {
  await invoke("assurer_repertoire_poste");
  const posteId = await invoke<string>("poste_isolation_id");
  const database = new PowerSyncTauriDatabase({
    schema: AppSchema,
    database: {
      dbFilename: nomBaseLocale(posteId),
      dbLocationAsync: appDataDir,
    },
  });
  traceBase.ouverte();
  await database.init();
  // Ce que la synchronisation retire (dossier fermé à cet utilisateur) ne reste pas lisible dans le fichier.
  await database.execute("PRAGMA secure_delete = ON");
  await compacterJournal(database);
  return database;
}

/** Reporte le journal de SQLite dans la base et le vide : il garde sinon les pages d'avant une suppression. */
export async function compacterJournal(database: PowerSyncTauriDatabase): Promise<void> {
  await database.execute("PRAGMA wal_checkpoint(TRUNCATE)");
}

async function fermerBase(database: PowerSyncTauriDatabase): Promise<void> {
  // Arrêter la synchro Rust et libérer le clone du connecteur avant de fermer la base JS. Délai dépassé : la fermeture
  // rejette, donc aucun effacement n'est accusé, mais la base suivante n'attend pas.
  try {
    await borner(
      arreterPowersync().then(() => database.disconnect()),
      DELAI_ARRET_MS,
    );
  } finally {
    await borner(database.close(), DELAI_ARRET_MS);
  }
  traceBase.fermee();
}
