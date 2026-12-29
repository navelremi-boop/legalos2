import { listen } from "@tauri-apps/api/event";
import { saisieNonEnregistree } from "@/coque/saisiesEnCours";
import { chronometreDuPoste } from "@/facturation/chronometre";
import { enregistrerChronometre } from "@/facturation/enregistrerChronometre";
import { effacerSaufTempsGardes } from "@/facturation/tempsGardes";
import { DEFAULT_INSTANCE_URL } from "@/lib/auth/client";
import {
  accuserBaseFermee,
  compterNonEnvoyees,
  demanderOuverture,
  deverrouillerSession,
  effacerPoste,
  fermerSession,
  lireEtatSession,
  listerAnnexes,
  relancerApplication,
  verrouillerSession,
} from "@/lib/session/commandes";
import { suivreEffacement } from "@/lib/session/effacementSuivi";
import { ouvrirSession, type ResultatOuverture } from "@/lib/session/ouvrirSession";
import {
  loadLastInstanceUrl,
  oublierJetonAcces,
  purgerAnciennesCles,
  saveAccessToken,
  saveAccountEmail,
  saveInstanceUrl,
} from "@/lib/session/storage";
import { definirCompte } from "@/lib/session/utilisateurCourant";
import { creerControleurSession } from "@/session/controleurSession";
import { cabinetLocalPresent } from "@/sync/cabinetCourant";
import { arreterPowersync, connecterPowersync } from "@/sync/connecterSync";
import { autoriserBase, closePowerSyncDatabase, getPowerSyncDatabase } from "@/sync/database";
import { traceBase } from "@/sync/traceBase";
import { attendreOperations, operationsEnCours, viderEcritures } from "@/sync/ecrituresEnCours";

/** Session du poste : le contrôleur, branché sur le Rust, la base et le stockage de la page. */

const { effacer, memoirePerimee } = suivreEffacement(effacerPoste);

function recharger(): void {
  window.location.reload();
}

export const sessionDuPoste = creerControleurSession(
  {
    lireEtat: lireEtatSession,
    verrouiller: verrouillerSession,
    deverrouiller: deverrouillerSession,
    fermer: fermerSession,
    effacer,
    accuserBaseFermee,
    compterNonEnvoyees,
    compterAnnexes: async () => (await listerAnnexes()).length,
    autoriserBase,
    fermerBase: closePowerSyncDatabase,
    viderEcritures,
    operationsEnCours,
    attendreOperations,
    baseSynchronisee: cabinetLocalPresent,
    connecterSynchro: async () => {
      const database = await getPowerSyncDatabase();
      await connecterPowersync(database.rustHandle);
    },
    arreterSynchro: arreterPowersync,
    definirCompte,
    oublierJeton: oublierJetonAcces,
    chargerChrono: chronometreDuPoste.charger,
    enregistrerChrono: enregistrerChronometre,
    garderChrono: chronometreDuPoste.garder,
    fermerChrono: chronometreDuPoste.fermer,
    oublierChrono: chronometreDuPoste.oublier,
    saisieNonEnregistree,
    memoriserInstance: saveInstanceUrl,
    memoirePerimee,
    recharger,
    plusTard: (travail, delaiMs) => {
      window.setTimeout(travail, delaiMs);
    },
  },
  loadLastInstanceUrl() ?? DEFAULT_INSTANCE_URL,
);

/** Au-delà, l'application ne s'est pas relancée : l'écran d'attente propose alors son issue. */
const DELAI_RELANCE_MS = 15_000;

/**
 * Page rechargée base ouverte (F5, menu contextuel) : ses connexions restent au greffon et la base ne se rouvrirait
 * pas. L'application se relance ; la session et la file, gardées sur le disque, s'y retrouvent.
 */
async function relancerSiBaseLaissee(): Promise<void> {
  if (!traceBase.laisseeOuverte()) return;
  try {
    await relancerApplication();
  } catch {
    return;
  }
  await new Promise((resolve) => window.setTimeout(resolve, DELAI_RELANCE_MS));
}

/** Lit l'état et suit les événements du Rust jusqu'à l'appel de la fonction rendue. */
export function demarrerSession(): () => void {
  purgerAnciennesCles();
  const ecoutes = [
    // L'événement ne décide de rien : l'état est relu.
    listen("session-revoquee", () => void sessionDuPoste.lire()),
    listen<{ demande: number }>("fermer-base-demandee", (evenement) => {
      void sessionDuPoste.fermetureDemandee(evenement.payload.demande);
    }),
  ];
  // Les écoutes d'abord : aucun signal du Rust n'est manqué pendant la lecture. Hors de l'app, elles échouent.
  void Promise.allSettled(ecoutes)
    .then(relancerSiBaseLaissee)
    .then(() => sessionDuPoste.lire());
  // Fenêtre fermée : l'heure exacte, pour ne pas dater trop tôt l'interruption demandée au retour.
  const auDepart = () => {
    chronometreDuPoste.garder();
  };
  window.addEventListener("pagehide", auDepart);
  return () => {
    window.removeEventListener("pagehide", auDepart);
    for (const ecoute of ecoutes) {
      void ecoute.then(
        (arreter) => {
          arreter();
        },
        () => undefined,
      );
    }
  };
}

/** Suite d'une connexion acceptée par l'instance. En cas de refus, rien n'est rangé et la phrase est rendue. */
export async function ouvrirSessionDuPoste(connexion: {
  instance: string;
  email: string;
  jetonAcces: string;
  jetonRefresh: string;
  motDePasse: string;
}): Promise<ResultatOuverture> {
  const resultat = await ouvrirSession({
    ouvrir: () => demanderOuverture(connexion.instance, connexion.jetonRefresh, connexion.motDePasse),
    fermer: fermerSession,
    annexes: listerAnnexes,
    effacer: () => effacerSaufTempsGardes(effacer, localStorage),
    ranger: () => {
      saveInstanceUrl(connexion.instance);
      saveAccountEmail(connexion.email);
    },
    memoirePerimee,
    recharger,
  });
  if (resultat.ok && !resultat.rechargee) {
    saveAccessToken(connexion.jetonAcces);
    await sessionDuPoste.lire();
  }
  return resultat;
}
