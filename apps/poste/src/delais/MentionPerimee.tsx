import { DATE_A_VERIFIER, estPerimee, type CalculRange } from "@/delais/echeanceCalculee";
import { fr } from "@/lib/fr";

/** À placer partout où se lit la date d'une échéance : une date fausse ne se voit pas d'elle-même. */
export function MentionPerimee({ ligne }: { ligne: CalculRange }) {
  if (!estPerimee(ligne)) return null;
  return (
    <span className="mention-perimee" data-testid="mention-perimee">
      {fr(DATE_A_VERIFIER)}
    </span>
  );
}
