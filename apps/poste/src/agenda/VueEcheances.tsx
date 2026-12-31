import { libelleEcart, type Surveille } from "@/agenda/aSurveiller";
import type { LigneAgenda } from "@/agenda/lireAgenda";
import { AnneauJours } from "@/coque/AnneauJours";
import { MentionPerimee } from "@/delais/MentionPerimee";
import { formatDateActe } from "@/lib/format";
import { fr } from "@/lib/fr";

/** Toutes les échéances non faites et les audiences à venir, les dépassées d'abord. */
export function VueEcheances({
  surveilles,
  selection,
  nomDossier,
  onChoisir,
}: {
  surveilles: readonly Surveille<LigneAgenda>[];
  selection: string | null;
  nomDossier: (dossierId: string) => string | undefined;
  onChoisir: (id: string) => void;
}) {
  return (
    <ul className="agenda-echeances" data-testid="agenda-vue-echeances-contenu">
      {surveilles.map(({ ligne, jour, jours, urgent }) => (
        <li key={ligne.id}>
          <button
            type="button"
            className="agenda-echeances__ligne"
            data-testid="agenda-echeance"
            data-id={ligne.id}
            data-urgent={urgent ? "true" : "false"}
            data-selected={selection === ligne.id ? "true" : "false"}
            onClick={() => {
              onChoisir(ligne.id);
            }}
          >
            <AnneauJours jours={jours} urgent={urgent} testId="agenda-echeance-anneau" />
            <span className="min-w-0 flex-1">
              <b className="block" data-testid="agenda-echeance-titre">
                {fr(ligne.titre)}
              </b>
              <span className="block text-graphite">{fr(nomDossier(ligne.dossier_id) ?? "")}</span>
              <MentionPerimee ligne={ligne} />
            </span>
            <span className="shrink-0 text-right">
              <span className="block">{fr(formatDateActe(jour))}</span>
              <b className="texte-ecart block" data-testid="agenda-echeance-ecart">
                {fr(libelleEcart(jours))}
              </b>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
