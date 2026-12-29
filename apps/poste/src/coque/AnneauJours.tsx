import { partAnneau } from "@/screens/assemblerJournee";

/** Jours civils jusqu'à une date, ou depuis une date dépassée ; rouge à deux jours ouvrés ou moins. */
export function AnneauJours({
  jours,
  urgent,
  testId,
  rayon = 14,
}: {
  jours: number;
  urgent: boolean;
  testId: string;
  rayon?: number;
}) {
  const tour = 2 * Math.PI * rayon;
  const couleur = urgent ? "var(--echeance)" : "var(--encre)";
  return (
    <svg className="shrink-0" width="38" height="38" viewBox="0 0 38 38" aria-hidden data-testid={testId} data-jours={jours}>
      <circle cx="19" cy="19" r={rayon} fill="none" stroke="var(--arc-piste)" strokeWidth="4" />
      <circle
        cx="19"
        cy="19"
        r={rayon}
        fill="none"
        stroke={couleur}
        strokeWidth="4"
        strokeLinecap="round"
        strokeDasharray={`${String(tour * partAnneau(jours))} ${String(tour)}`}
        transform="rotate(-90 19 19)"
      />
      <text x="19" y="23" textAnchor="middle" fontSize="12" fontWeight="800" fill={couleur}>
        {String(Math.abs(jours))}
      </text>
    </svg>
  );
}
