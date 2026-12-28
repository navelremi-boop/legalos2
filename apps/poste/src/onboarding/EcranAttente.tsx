import { useEffect, useState } from "react";
import { fr } from "@/lib/fr";
import { TEXTE_ATTENTE, TEXTE_ATTENTE_LONGUE, type PhaseAttente } from "@/lib/session/textesSession";

type EcranAttenteProps = {
  phase: PhaseAttente;
  /** L'attente dure : une issue est proposée. */
  longue: boolean;
  onDeconnecter: () => void;
};

/** Une ouverture ordinaire est plus courte : le texte n'apparaît pas pour disparaître aussitôt. */
const DELAI_TEXTE_MS = 300;

/** Entre deux écrans : la base se ferme ou s'ouvre. Jamais une fenêtre vide. */
export function EcranAttente({ phase, longue, onDeconnecter }: EcranAttenteProps) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const minuterie = window.setTimeout(() => {
      setVisible(true);
    }, DELAI_TEXTE_MS);
    return () => {
      window.clearTimeout(minuterie);
    };
  }, []);

  return (
    <div
      className="fond-neutre flex min-h-screen flex-col items-center justify-center px-[var(--gouttiere)] py-8"
      data-testid="ecran-attente"
      data-phase={phase}
      data-fond="neutre"
    >
      {visible ? (
        <div className="carte-connexion">
          <p className="carte-connexion__marque">{fr("LEGAL OS")}</p>
          <h1 className="carte-connexion__titre" role="status">
            {fr(TEXTE_ATTENTE[phase])}
          </h1>
          {longue ? (
            <>
              <p className="mt-2 text-graphite" role="status" data-testid="attente-longue">
                {fr(TEXTE_ATTENTE_LONGUE)}
              </p>
              <p className="mt-4">
                <button type="button" className="lien-action" data-testid="attente-deconnecter" onClick={onDeconnecter}>
                  {fr("Se déconnecter")}
                </button>
              </p>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
