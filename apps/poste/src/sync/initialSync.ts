import { MESSAGE_CABINET_INCONNU } from "@/lib/session/cabinetCourant";
import { codeErreur } from "@/lib/session/commandes";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { texteErreurSession } from "@/lib/session/textesSession";
import { cabinetLocalPresent } from "@/sync/cabinetCourant";
import { connecterPowersync } from "@/sync/connecterSync";
import { getPowerSyncDatabase } from "@/sync/database";

export type InitialSyncProgress = {
  phase: "connexion" | "schema" | "donnees" | "termine";
  detail: string;
};

/** La base locale ne s'ouvre pas, ne se lit pas ou ne reçoit rien : l'effacement du poste peut être la seule issue. */
export class BaseLocaleEnCause extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BaseLocaleEnCause";
  }
}

const TEXTE_BASE_ILLISIBLE =
  "La base locale de ce poste ne s'ouvre pas. Fermez puis rouvrez LEGAL OS. Si rien ne change, effacez les données de ce poste : celles qui sont déjà envoyées seront téléchargées de nouveau.";

/** Lit la base ; un échec vient d'elle, jamais du réseau. */
async function lireBase<T>(lecture: () => Promise<T>): Promise<T> {
  try {
    return await lecture();
  } catch {
    throw new BaseLocaleEnCause(TEXTE_BASE_ILLISIBLE);
  }
}

const SYNC_POLL_MS = 500;
const SYNC_TIMEOUT_MS = 180_000;

export async function runInitialSync(
  onProgress: (progress: InitialSyncProgress) => void,
  signal: AbortSignal,
): Promise<void> {
  onProgress({
    phase: "connexion",
    detail: "Connexion au service de synchronisation…",
  });

  // La base d'abord : hors ligne aussi, une base abîmée doit se dire comme telle.
  const database = await lireBase(async () => {
    const ouverte = await getPowerSyncDatabase();
    await cabinetLocalPresent();
    return ouverte;
  });

  // Le connecteur se sert seul au trousseau ; cette demande dit tout de suite si le serveur est injoignable.
  if ((await assurerJetonAcces()) === null) {
    throw new Error("Le serveur du cabinet est injoignable. Vérifiez le réseau, puis réessayez.");
  }

  try {
    await connecterPowersync(database.rustHandle);
  } catch (erreur) {
    throw new Error(texteErreurSession(codeErreur(erreur)));
  }
  onProgress({
    phase: "schema",
    detail: "Application du schéma local PowerSync…",
  });

  onProgress({
    phase: "donnees",
    detail: "Téléchargement des données autorisées…",
  });

  // Le cabinet attendu est celui de la session : jamais une constante.
  // Attente bornée par l'échéance : « cabinet pas encore reçu » ne boucle pas indéfiniment.
  const deadline = Date.now() + SYNC_TIMEOUT_MS;
  while (Date.now() < deadline && !signal.aborted) {
    if (await lireBase(cabinetLocalPresent)) {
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
  if (signal.aborted) return;

  throw new BaseLocaleEnCause(
    `Délai dépassé : aucune donnée du cabinet reçue du serveur de synchronisation. ${MESSAGE_CABINET_INCONNU}`,
  );
}
