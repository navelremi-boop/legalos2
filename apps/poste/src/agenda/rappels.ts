import { cleRappel, corpsRappel, rappelsDus } from "@/agenda/rappelsDus";
import { emettreNotificationBureau } from "@/lib/notificationBureau";
import { getPowerSyncDatabase } from "@/sync/database";

let rappelsSuspendus = false;
/** Un passage à la fois : deux relevés simultanés signaleraient deux fois le même rappel. */
let passageEnCours = false;

/** Recette seulement : geler les notifications le temps d'une écriture locale avant fermeture. */
export function suspendreRappelsRecette(): void {
  rappelsSuspendus = true;
}

/** Émet une notification Tauri pour chaque rappel échu encore non signalé sur ce poste. */
export async function emettreRappelsEchus(): Promise<void> {
  if (rappelsSuspendus || passageEnCours) return;
  passageEnCours = true;
  try {
    await signaler();
  } finally {
    passageEnCours = false;
  }
}

async function signaler(): Promise<void> {
  const database = await getPowerSyncDatabase();
  await database.execute(
    "CREATE TABLE IF NOT EXISTS rappels_emis (id TEXT PRIMARY KEY, emis_le TEXT NOT NULL)",
  );
  const maintenant = new Date();
  const emis = await database.getAll<{ id: string; emis_le: string }>("SELECT id, emis_le FROM rappels_emis");
  const candidats = await database.getAll<{
    id: string;
    titre: string;
    type_element: string;
    origine_calcul: string | null;
    debut: string;
    rappel_le: string;
  }>(
    `SELECT id, titre, type_element, origine_calcul, debut, rappel_le FROM agenda_elements
     WHERE COALESCE(rappel_le, '') <> '' AND COALESCE(fait_le, '') = ''
     ORDER BY rappel_le, id`,
  );
  for (const ligne of rappelsDus(candidats, new Map(emis.map((e) => [e.id, e.emis_le])), maintenant)) {
    if (!(await emettreNotificationBureau(ligne.titre, corpsRappel(ligne, maintenant)))) return;
    await database.execute("INSERT INTO rappels_emis (id, emis_le) VALUES (?, ?)", [
      cleRappel(ligne.id, ligne.rappel_le),
      maintenant.toISOString(),
    ]);
  }
}
