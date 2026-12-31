import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { CoqueApp } from "@/coque/CoqueApp";
import { demarrerRejeu } from "@/documents/rejeuDocuments";
import { demarrerRetrait } from "@/documents/retraitDocuments";
import { chronometreDuPoste } from "@/facturation/chronometre";
import { repondreInterruption } from "@/facturation/chronoTemps";
import { compterTempsGardes } from "@/facturation/tempsGardes";
import { EcranAttente } from "@/onboarding/EcranAttente";
import { EcranVerrou } from "@/onboarding/EcranVerrou";
import { FirstLaunchFlow } from "@/onboarding/FirstLaunchFlow";
import { InitialSyncScreen } from "@/onboarding/InitialSyncScreen";
import { DialogueSession } from "@/session/DialogueSession";
import { demarrerSession, ouvrirSessionDuPoste, sessionDuPoste } from "@/session/sessionDuPoste";
import { exposeRecetteHooksIfEnabled } from "@/sync/recetteHooks";

function resolveThemeSystem(): "light" | "dark" {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function demanderDeconnexion(): void {
  void sessionDuPoste.demanderDeconnexion();
}

function demanderEffacement(): void {
  void sessionDuPoste.demanderEffacement();
}

function App() {
  const vue = useSyncExternalStore(sessionDuPoste.abonner, sessionDuPoste.vue);
  const chrono = useSyncExternalStore(chronometreDuPoste.abonner, chronometreDuPoste.lire);
  const { ecran, dialogue } = vue;

  useEffect(() => demarrerSession(), []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolveThemeSystem();
  }, []);

  useEffect(() => {
    // Toujours exposer en mode recette (y compris redémarrage hors ligne).
    exposeRecetteHooksIfEnabled();
  }, []);

  // Joué après le démontage de l'écran précédent : la base peut alors se fermer.
  useEffect(() => {
    sessionDuPoste.ecranAffiche(ecran);
    if (ecran !== "coque") return undefined;
    const arrets = [demarrerRejeu(), demarrerRetrait()];
    return () => {
      for (const arreter of arrets) arreter();
    };
  }, [ecran]);

  let contenu: ReactNode;
  if (ecran === "coque") {
    contenu = (
      <CoqueApp
        instanceUrl={vue.instance}
        chrono={chrono}
        onChrono={chronometreDuPoste.agir}
        signalementSession={vue.signalement}
        onVerrouiller={() => void sessionDuPoste.demanderVerrouillage()}
        onDeconnecter={demanderDeconnexion}
        onRelancerSynchro={sessionDuPoste.relancerSynchro}
        onEffacerPoste={demanderEffacement}
      />
    );
  } else if (ecran === "verrou") {
    contenu = (
      <EcranVerrou
        erreur={vue.verrou.erreur}
        enCours={vue.verrou.enCours}
        onDeverrouiller={(motDePasse) => void sessionDuPoste.deverrouiller(motDePasse)}
        onDeconnecter={demanderDeconnexion}
      />
    );
  } else if (ecran === "connexion") {
    contenu = (
      <FirstLaunchFlow
        initialInstanceUrl={vue.instance}
        avis={vue.avis}
        onOuvrir={ouvrirSessionDuPoste}
        onEffacer={demanderEffacement}
      />
    );
  } else if (ecran === "sync-initiale") {
    contenu = (
      <InitialSyncScreen
        onComplete={sessionDuPoste.syncInitialeTerminee}
        onDeconnecter={demanderDeconnexion}
        onEffacer={demanderEffacement}
      />
    );
  } else {
    contenu = <EcranAttente phase={vue.phase} longue={vue.attenteLongue} onDeconnecter={demanderDeconnexion} />;
  }

  return (
    <>
      <div className="contents" inert={dialogue !== null}>
        {contenu}
      </div>
      {dialogue !== null ? (
        <DialogueSession
          dialogue={dialogue}
          chrono={chrono}
          tempsGardes={compterTempsGardes(localStorage)}
          baseOuverte={ecran === "coque"}
          onRepondreInterruption={(compter) => {
            chronometreDuPoste.agir(repondreInterruption(compter));
          }}
          onConfirmer={(enregistrerTemps) => void sessionDuPoste.confirmerDialogue(enregistrerTemps)}
          onAnnuler={sessionDuPoste.annulerDialogue}
        />
      ) : null}
    </>
  );
}

export default App;
