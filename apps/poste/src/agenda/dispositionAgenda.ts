import { estEcheance } from "@/agenda/aSurveiller";
import { composantesAffichees } from "@/agenda/fuseauParis";

export type CategorieAgenda = "audience" | "rendez_vous" | "tache" | "echeance";

export const CATEGORIES_AGENDA: CategorieAgenda[] = ["audience", "rendez_vous", "tache", "echeance"];

/** Une échéance calculée se filtre avec les échéances, même enregistrée sous un autre type. */
export function categorieAgenda(typeElement: string, origineCalcul: string | null): CategorieAgenda {
  if (estEcheance({ type_element: typeElement, origine_calcul: origineCalcul })) return "echeance";
  return typeElement === "audience" || typeElement === "rendez_vous" ? typeElement : "tache";
}

/** Grille horaire de la maquette : 8 h à 19 h, 48 px par heure. */
export const GRILLE_DEBUT = 8;
export const GRILLE_FIN = 19;
export const HAUTEUR_HEURE = 48;

export function positionGrille(
  debutMinute: number,
  dureeMinute: number,
): { top: number; hauteur: number } | null {
  const debut = GRILLE_DEBUT * 60;
  const fin = GRILLE_FIN * 60;
  const finElement = debutMinute + Math.max(dureeMinute, 15);
  if (debutMinute >= fin || finElement <= debut) return null;
  const top = ((debutMinute - debut) / 60) * HAUTEUR_HEURE;
  const hauteur = Math.max(24, ((finElement - debutMinute) / 60) * HAUTEUR_HEURE - 4);
  return { top, hauteur };
}

/** Placé à son heure dans la grille ; sinon, avec les éléments sans heure, pour rester visible. */
export function dansLaGrille(debutMinute: number | null): debutMinute is number {
  return debutMinute !== null && debutMinute >= GRILLE_DEBUT * 60 && debutMinute < GRILLE_FIN * 60;
}

/** Jours qui portent un élément ou une invitation : un samedi occupé garde sa colonne dans la semaine. */
export function joursOccupes(lignes: readonly { debut: string }[], invitations: readonly { jour: string }[]): Set<string> {
  const jours = lignes.map((ligne) => composantesAffichees(ligne.debut)?.jour);
  return new Set([...jours, ...invitations.map((invitation) => invitation.jour)].filter((jour) => jour !== undefined));
}

export type Creneau = {
  id: string;
  debutMinute: number;
  dureeMinute: number;
};

export type CreneauPlace = Creneau & {
  colonne: number;
  colonnes: number;
};

/**
 * Pose côte à côte les éléments dont les horaires se recouvrent.
 * Un trou entre deux groupes leur rend chacun toute la largeur.
 */
export function placerSimultanes(creneaux: readonly Creneau[]): CreneauPlace[] {
  const tries = [...creneaux].sort(
    (a, b) => a.debutMinute - b.debutMinute || a.id.localeCompare(b.id),
  );
  const resultat: CreneauPlace[] = [];
  let groupe: { item: Creneau; fin: number }[] = [];
  let finGroupe = 0;
  const vider = () => {
    const fins: number[] = [];
    const places = groupe.map((entree) => {
      let colonne = 0;
      while (fins[colonne] !== undefined && (fins[colonne] ?? 0) > entree.item.debutMinute) colonne += 1;
      fins[colonne] = entree.fin;
      return { ...entree.item, colonne };
    });
    const colonnes = fins.length;
    for (const place of places) resultat.push({ ...place, colonnes });
    groupe = [];
  };
  for (const item of tries) {
    const fin = item.debutMinute + Math.max(item.dureeMinute, 15);
    if (groupe.length > 0 && item.debutMinute >= finGroupe) {
      vider();
      finGroupe = 0;
    }
    groupe.push({ item, fin });
    finGroupe = Math.max(finGroupe, fin);
  }
  if (groupe.length > 0) vider();
  return resultat;
}

/** « 1 audience, 1 rendez-vous aujourd'hui », ou « Rien de prévu cette semaine ». */
export function sousTitrePeriode(
  comptes: { audience: number; rendez_vous: number; echeance: number },
  quand: string,
): string {
  const morceaux: string[] = [];
  const ajouter = (nombre: number, un: string, plusieurs: string) => {
    if (nombre === 1) morceaux.push(`1 ${un}`);
    else if (nombre > 1) morceaux.push(`${String(nombre)} ${plusieurs}`);
  };
  ajouter(comptes.audience, "audience", "audiences");
  ajouter(comptes.rendez_vous, "rendez-vous", "rendez-vous");
  ajouter(comptes.echeance, "échéance", "échéances");
  return `${morceaux.length > 0 ? morceaux.join(", ") : "Rien de prévu"} ${quand}`;
}
