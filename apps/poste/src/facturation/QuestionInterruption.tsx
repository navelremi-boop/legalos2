import type { Interruption } from "@/facturation/chronoTemps";
import { texteInterruption } from "@/facturation/texteInterruption";
import { formatDuree } from "@/lib/format";
import { fr } from "@/lib/fr";

type QuestionInterruptionProps = {
  interruption: Interruption;
  onRepondre: (compter: boolean) => void;
};

/** Reste affichée jusqu'à la réponse : le temps est compté, et rien ne le retire sans elle. */
export function QuestionInterruption({ interruption, onRepondre }: QuestionInterruptionProps) {
  const { debut, fin } = interruption;
  return (
    <div className="message-info question-interruption" role="status" data-testid="chrono-interruption">
      <p>
        {fr(
          `Le chronomètre tournait pendant une interruption, ${texteInterruption(interruption)} (${formatDuree((fin - debut) / 1_000)}). Faut-il la compter ?`,
        )}
      </p>
      <div className="question-interruption__reponses">
        <button
          type="button"
          className="bouton bouton--petit"
          data-testid="chrono-compter"
          onClick={() => {
            onRepondre(true);
          }}
        >
          {fr("La compter")}
        </button>
        <button
          type="button"
          className="bouton bouton--petit"
          data-testid="chrono-ne-pas-compter"
          onClick={() => {
            onRepondre(false);
          }}
        >
          {fr("Ne pas la compter")}
        </button>
      </div>
    </div>
  );
}
