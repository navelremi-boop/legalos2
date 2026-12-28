import { useEffect, useState } from "react";
import { ErrorMessage, PrimaryButton, SecondaryButton } from "@/components/onboarding/FormControls";
import { OnboardingShell } from "@/components/onboarding/OnboardingShell";
import { LIGNES_PREPARATION, progressionPreparation } from "@/onboarding/etatsConnexion";
import { fr } from "@/lib/fr";
import { BaseLocaleEnCause, runInitialSync, type InitialSyncProgress } from "@/sync/initialSync";

type InitialSyncScreenProps = {
  onComplete: () => void;
  onDeconnecter: () => void;
  /** Seule issue quand la base locale ne s'ouvre pas : la coque, qui offre l'effacement, ne s'ouvre pas non plus. */
  onEffacer: () => void;
};

export function InitialSyncScreen({ onComplete, onDeconnecter, onEffacer }: InitialSyncScreenProps) {
  const [progress, setProgress] = useState<InitialSyncProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [baseEnCause, setBaseEnCause] = useState(false);
  const [essai, setEssai] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        await runInitialSync((p) => {
          if (!abort.signal.aborted) {
            setProgress(p);
          }
        }, abort.signal);
        if (!abort.signal.aborted) {
          onComplete();
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          setBaseEnCause(err instanceof BaseLocaleEnCause);
          setError(
            err instanceof Error
              ? err.message
              : "La synchronisation initiale a échoué. Vérifiez l’instance et réessayez.",
          );
        }
      }
    })();
    return () => {
      abort.abort();
    };
  }, [essai, onComplete]);

  return (
    <OnboardingShell
      title="Synchronisation initiale"
      subtitle="Téléchargement des données autorisées pour ce poste."
    >
      {error !== null ? <ErrorMessage message={error} /> : null}
      <ul data-testid="connexion-progression">
        {LIGNES_PREPARATION.map((nom, index) => {
          const part = progressionPreparation(progress?.phase ?? "connexion")[index] ?? 0;
          return (
            <li key={nom}>
              {fr(nom)} {fr(`${String(part)} %`)}
            </li>
          );
        })}
      </ul>
      <p className="text-[length:var(--font-size-dense)] text-graphite">
        {progress !== null ? fr(progress.detail) : fr("Initialisation…")}
      </p>
      <div className="mt-4 flex flex-col gap-2">
        {error !== null ? (
          <PrimaryButton
            onClick={() => {
              setError(null);
              setProgress(null);
              setEssai((actuel) => actuel + 1);
            }}
          >
            {fr("Réessayer")}
          </PrimaryButton>
        ) : null}
        <SecondaryButton onClick={onDeconnecter}>{fr("Se déconnecter")}</SecondaryButton>
        {error !== null && baseEnCause ? (
          <button type="button" className="bouton bouton--danger w-full" data-testid="effacer-poste" onClick={onEffacer}>
            {fr("Effacer les données de ce poste")}
          </button>
        ) : null}
      </div>
    </OnboardingShell>
  );
}
