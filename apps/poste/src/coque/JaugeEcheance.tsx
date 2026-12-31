import { etatEcheances, libelleDate, libelleEcart, partEcoulee } from "@/agenda/aSurveiller";
import type { LigneAgenda } from "@/agenda/lireAgenda";
import { LectureEnEchec } from "@/coque/LectureEnEchec";
import { MentionPerimee } from "@/delais/MentionPerimee";
import { fr } from "@/lib/fr";
import { aujourdhuiParis } from "@/lib/jourParis";

const RAYON = 26;
const PERIMETRE = 2 * Math.PI * RAYON;

type JaugeEcheanceProps = {
  /** Agenda du dossier ; `undefined` : pas encore lu, `null` : lecture en échec. */
  lignes: readonly LigneAgenda[] | null | undefined;
  onReessayer: () => void;
};

/** Prochaine échéance ou audience du dossier : jours civils au centre, rouge à deux jours ouvrés ou moins. */
export function JaugeEcheance({ lignes, onReessayer }: JaugeEcheanceProps) {
  const aujourdhui = aujourdhuiParis();
  const etat = lignes === undefined ? null : etatEcheances(lignes, aujourdhui);
  if (etat?.etat !== "prochaine") {
    return (
      <div className="jauge-echeance" data-testid="jauge-echeance" data-etat={etat?.etat ?? "lecture"} role="status">
        {etat?.etat === "non-lues" ? (
          <LectureEnEchec texte="Échéances non lues" onReessayer={onReessayer} />
        ) : (
          <p className="text-[length:var(--font-size-dense)] opacity-75">
            {fr(
              etat === null
                ? "Lecture des échéances…"
                : etat.etat === "illisible"
                  ? `Date illisible, à corriger : ${etat.ligne.titre}`
                  : "Aucune échéance à venir",
            )}
          </p>
        )}
      </div>
    );
  }
  const { ligne, jour, jours, urgent } = etat.prochaine;
  const teinte = (normale: string) => (urgent ? "var(--echeance)" : normale);
  return (
    <div
      className="jauge-echeance"
      data-testid="jauge-echeance"
      data-etat="prochaine"
      data-urgent={urgent ? "true" : "false"}
      role="status"
    >
      <svg className="jauge-echeance__anneau" viewBox="0 0 64 64" aria-hidden>
        <circle cx="32" cy="32" r={RAYON} fill="none" stroke="var(--arc-piste)" strokeWidth="6" />
        <circle
          cx="32"
          cy="32"
          r={RAYON}
          fill="none"
          stroke={teinte("var(--chemise-accent)")}
          strokeWidth="6"
          strokeLinecap="round"
          strokeDasharray={PERIMETRE}
          strokeDashoffset={PERIMETRE * (1 - partEcoulee(ligne, jour, aujourdhui))}
          transform="rotate(-90 32 32)"
        />
        <text x="32" y="30" textAnchor="middle" fontSize="16" fontWeight="800" fill={teinte("var(--sur-chemise)")}>
          {Math.abs(jours)}
        </text>
        <text x="32" y="42" textAnchor="middle" fontSize="9" fontWeight="400" fill={teinte("var(--sur-chemise)")}>
          {fr(Math.abs(jours) > 1 ? "jours" : "jour")}
        </text>
      </svg>
      <div className="text-[length:var(--font-size-dense)] leading-[1.35]">
        <b className="block text-[15px]">{fr(ligne.titre)}</b>
        <span className="block opacity-75">{fr(libelleDate(ligne, jour))}</span>
        {jours > 0 ? null : <b className="block">{fr(libelleEcart(jours))}</b>}
        <MentionPerimee ligne={ligne} />
      </div>
    </div>
  );
}
