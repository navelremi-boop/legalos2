import type { Interruption } from "@/facturation/chronoTemps";
import { formatDateJourMois, formatHeure } from "@/lib/format";
import { jourParis } from "@/lib/jourParis";

/** « de 14 h 02 à 14 h 12 », ou « du 28 décembre à 18 h 02 au 29 décembre à 9 h 05 » d'un jour à l'autre. */
export function texteInterruption({ debut, fin }: Interruption): string {
  const [depuis, jusque] = [new Date(debut), new Date(fin)];
  const [premier, dernier] = [jourParis(depuis), jourParis(jusque)];
  if (premier === dernier) return `de ${formatHeure(depuis)} à ${formatHeure(jusque)}`;
  const annee = Number(dernier.slice(0, 4));
  return `du ${formatDateJourMois(premier, annee)} à ${formatHeure(depuis)} au ${formatDateJourMois(dernier, annee)} à ${formatHeure(jusque)}`;
}
