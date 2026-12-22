import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { MESSAGE_CABINET_INCONNU } from "@/lib/session/cabinetCourant";
import { cabinetLocalPresent } from "@/sync/cabinetCourant";
import { connecterPowersync } from "@/sync/connecterSync";
import { getPowerSyncDatabase } from "@/sync/database";

export type InitialSyncProgress = {
  phase: "connexion" | "schema" | "donnees" | "termine";
  detail: string;
};

const SYNC_POLL_MS = 500;
const SYNC_TIMEOUT_MS = 180_000;

export async function runInitialSync(
  instanceUrl: string,
  onProgress: (progress: InitialSyncProgress) => void,
): Promise<void> {
  onProgress({
    phase: "connexion",
    detail: "Connexion au service de synchronisation…",
  });

  const accessToken = await assurerJetonAcces();
  if (accessToken === null) {
    throw new Error("Jeton d’accès absent pour PowerSync");
  }

  const database = await getPowerSyncDatabase();
  await connecterPowersync({
    handle: database.rustHandle,
    instanceUrl,
    accessToken,
  });
  onProgress({
    phase: "schema",
    detail: "Application du schéma local PowerSync…",
  });

  onProgress({
    phase: "donnees",
    detail: "Téléchargement des données autorisées…",
  });

  // Le cabinet attendu est celui du jeton (ou, à défaut, la seule ligne reçue) : jamais une constante.
  // Attente bornée par l'échéance : « cabinet pas encore connu » ne boucle pas indéfiniment.
  const deadline = Date.now() + SYNC_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await cabinetLocalPresent()) {
      onProgress({
        phase: "termine",
        detail: "Synchronisation initiale terminée.",
      });
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, SYNC_POLL_MS);
    });
  }

  throw new Error(
    `Délai dépassé : aucune donnée du cabinet reçue du serveur de synchronisation. ${MESSAGE_CABINET_INCONNU}`,
  );
}
