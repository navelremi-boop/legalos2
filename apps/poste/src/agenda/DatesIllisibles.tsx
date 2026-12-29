import type { LigneAgenda } from "@/agenda/lireAgenda";
import { fr } from "@/lib/fr";

/** Éléments dont la date ne se lit pas : en tête de l'agenda et de La journée, jamais masqués. */
export function DatesIllisibles({
  lignes,
  nomDossier,
  onOuvrir,
}: {
  lignes: readonly LigneAgenda[];
  nomDossier: (dossierId: string) => string | undefined;
  onOuvrir: (id: string) => void;
}) {
  if (lignes.length === 0) return null;
  return (
    <section className="dates-illisibles" data-testid="dates-illisibles">
      <h2 className="dates-illisibles__titre">{fr("Date illisible, à corriger")}</h2>
      <ul>
        {lignes.map((ligne) => {
          const dossier = nomDossier(ligne.dossier_id);
          return (
            <li key={ligne.id}>
              <button
                type="button"
                className="dates-illisibles__ligne"
                data-testid="date-illisible"
                data-id={ligne.id}
                onClick={() => {
                  onOuvrir(ligne.id);
                }}
              >
                <b>{fr(ligne.titre)}</b>
                {dossier === undefined ? null : <span>{fr(dossier)}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
