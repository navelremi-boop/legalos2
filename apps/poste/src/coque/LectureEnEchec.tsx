import { fr } from "@/lib/fr";

/** Une lecture de la base locale a échoué : le dire, jamais présenter l'absence de données comme « rien ». */
export function LectureEnEchec({ texte, onReessayer }: { texte: string; onReessayer: () => void }) {
  return (
    <p className="lecture-en-echec" role="status" data-testid="lecture-en-echec">
      <span>{fr(texte)}</span>
      <button type="button" className="lien-action" data-testid="reessayer" onClick={onReessayer}>
        {fr("Réessayer")}
      </button>
    </p>
  );
}
