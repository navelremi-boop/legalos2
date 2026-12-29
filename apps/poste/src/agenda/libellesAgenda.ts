import { estEcheance, type LigneSurveillable } from "@/agenda/aSurveiller";
import { composantesAffichees } from "@/agenda/fuseauParis";
import { formatDateLongue, formatHeureMur } from "@/lib/format";

const TYPES: Record<string, string> = {
  audience: "Audience",
  rendez_vous: "Rendez-vous",
  tache: "Tâche",
  echeance: "Échéance",
};

export function libelleType(ligne: Pick<LigneSurveillable, "type_element" | "origine_calcul">): string {
  return estEcheance(ligne) ? "Échéance" : (TYPES[ligne.type_element] ?? "Élément");
}

/** « mercredi 30 décembre, 14 h 00 », avec l'année si ce n'est pas l'année en cours. */
export function libelleQuand(debut: string, aujourdhui: string): string {
  const mur = composantesAffichees(debut);
  if (mur === null) return "date illisible";
  const annee = mur.jour.slice(0, 4);
  const jour = annee === aujourdhui.slice(0, 4) ? formatDateLongue(mur.jour) : `${formatDateLongue(mur.jour)} ${annee}`;
  return mur.heure === null || mur.minute === null ? jour : `${jour}, ${formatHeureMur(mur.heure, mur.minute)}`;
}

const CHAMPS: Record<string, string> = {
  titre: "le titre",
  debut: "la date",
  rappel_le: "le rappel",
  note: "la note",
  origine_calcul: "le point de départ du calcul",
  type_element: "le type",
};

/** Deux postes ont écrit le même champ : ce que l'instance a retenu, en clair. */
export function phraseConflit(champ: string, valeur: string, titre: string, aujourdhui: string): string {
  if (champ === "fait_le") {
    return `Conflit d'agenda sur « ${titre} » : ${valeur === "" ? "remis à faire" : "marqué comme fait"}.`;
  }
  const quoi = CHAMPS[champ];
  if (quoi === undefined) return `Conflit d'agenda sur « ${titre} » : vérifiez sa date.`;
  const retenue =
    champ === "type_element"
      ? libelleType({ type_element: valeur, origine_calcul: null })
      : champ === "titre" || champ === "note"
        ? valeur
        : libelleQuand(valeur, aujourdhui);
  return `Conflit d'agenda sur « ${titre} » : deux postes ont changé ${quoi}. Valeur gardée : ${valeur === "" ? "aucune" : retenue}.`;
}
