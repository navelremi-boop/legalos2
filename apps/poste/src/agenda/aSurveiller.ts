import { composantesAffichees } from "@/agenda/fuseauParis";
import { joursEntre } from "@/agenda/navigationAgenda";
import { estUrgent } from "@/delais/joursOuvres";
import { formatDateCourte } from "@/lib/format";
import { jourParisDeTexte } from "@/lib/jourParis";

/** Ce qu'il faut d'un élément d'agenda pour savoir s'il est à surveiller. */
export type LigneSurveillable = {
  id: string;
  type_element: string;
  debut: string;
  origine_calcul: string | null;
  fait_le: string | null;
};

export type Surveille<T> = {
  ligne: T;
  jour: string;
  /** Jours civils jusqu'à la date ; négatif si elle est dépassée. */
  jours: number;
  /** Deux jours ouvrés ou moins, ou dépassée. */
  urgent: boolean;
};

export function estFait(ligne: Pick<LigneSurveillable, "fait_le">): boolean {
  return (ligne.fait_le ?? "") !== "";
}

/** Calculée (quel que soit son type) ou saisie à la main. */
export function estEcheance(ligne: Pick<LigneSurveillable, "type_element" | "origine_calcul">): boolean {
  return (ligne.origine_calcul ?? "") !== "" || ligne.type_element === "echeance";
}

/** Toute échéance non faite, même dépassée, et toute audience à venir : une audience passée n'est plus à surveiller. */
function estASurveiller(ligne: LigneSurveillable, jour: string, aujourdhui: string): boolean {
  if (estFait(ligne)) return false;
  return estEcheance(ligne) || (ligne.type_element === "audience" && jour >= aujourdhui);
}

/** Les éléments à surveiller, par date : les dépassés sont donc en tête. */
export function aSurveiller<T extends LigneSurveillable>(lignes: readonly T[], aujourdhui: string): Surveille<T>[] {
  return lignes
    .flatMap((ligne) => {
      const quand = composantesAffichees(ligne.debut);
      if (quand === null || !estASurveiller(ligne, quand.jour, aujourdhui)) return [];
      return [{ ligne, jour: quand.jour, minute: (quand.heure ?? 0) * 60 + (quand.minute ?? 0) }];
    })
    .sort((a, b) => a.jour.localeCompare(b.jour) || a.minute - b.minute || a.ligne.id.localeCompare(b.ligne.id))
    .map(({ ligne, jour }) => ({
      ligne,
      jour,
      jours: joursEntre(aujourdhui, jour),
      urgent: estUrgent(aujourdhui, jour),
    }));
}

/** Éléments dont la date ne se lit pas : ils ne peuvent être rangés à aucun jour, et ne sont jamais masqués. */
export function datesIllisibles<T extends Pick<LigneSurveillable, "debut">>(lignes: readonly T[]): T[] {
  return lignes.filter((ligne) => composantesAffichees(ligne.debut) === null);
}

export type EtatEcheances<T> =
  | { etat: "non-lues" }
  | { etat: "aucune" }
  /** Rien d'autre à surveiller, mais une échéance ou une audience dont la date ne se lit pas : « aucune » serait faux. */
  | { etat: "illisible"; ligne: T }
  | { etat: "prochaine"; prochaine: Surveille<T> };

/** Ce qu'un dossier affiche de ses échéances. `lignes` à `null` : la lecture a échoué. */
export function etatEcheances<T extends LigneSurveillable>(
  lignes: readonly T[] | null,
  aujourdhui: string,
): EtatEcheances<T> {
  if (lignes === null) return { etat: "non-lues" };
  const prochaine = aSurveiller(lignes, aujourdhui)[0];
  if (prochaine !== undefined) return { etat: "prochaine", prochaine };
  const illisible = datesIllisibles(lignes).find(
    (ligne) => !estFait(ligne) && (estEcheance(ligne) || ligne.type_element === "audience"),
  );
  return illisible === undefined ? { etat: "aucune" } : { etat: "illisible", ligne: illisible };
}

/** « dans 5 jours », « aujourd'hui », « dépassée depuis 1 jour ». */
export function libelleEcart(jours: number): string {
  if (jours === 0) return "aujourd'hui";
  const nombre = Math.abs(jours);
  const duree = `${String(nombre)} ${nombre === 1 ? "jour" : "jours"}`;
  return jours < 0 ? `dépassée depuis ${duree}` : `dans ${duree}`;
}

/** « échéance le 30 oct. », « audience le 1er févr. ». */
export function libelleDate(ligne: Pick<LigneSurveillable, "type_element" | "origine_calcul">, jour: string): string {
  return `${estEcheance(ligne) ? "échéance" : "audience"} le ${formatDateCourte(jour)}`;
}

/** « 12 échéances et audiences à surveiller, dont 2 dépassées ». `masques` : à surveiller aussi, cachés par un filtre. */
export function libelleListe(surveilles: readonly Surveille<LigneSurveillable>[], masques = 0): string {
  const total = surveilles.length;
  if (total === 0) return masques === 0 ? "Aucune échéance à surveiller" : `Rien d'affiché, ${libelleMasques(masques)}`;
  const echeances = surveilles.filter(({ ligne }) => estEcheance(ligne)).length;
  const depassees = surveilles.filter(({ jours }) => jours < 0).length;
  const pluriel = total > 1 ? "s" : "";
  const nature =
    echeances === total ? `échéance${pluriel}` : echeances === 0 ? `audience${pluriel}` : "échéances et audiences";
  const dont = depassees === 0 ? "" : `, dont ${String(depassees)} ${depassees === 1 ? "dépassée" : "dépassées"}`;
  return `${String(total)} ${nature} à surveiller${dont}${masques === 0 ? "" : `, ${libelleMasques(masques)}`}`;
}

function libelleMasques(nombre: number): string {
  return nombre === 1 ? "1 masquée par le filtre" : `${String(nombre)} masquées par le filtre`;
}

/** Part du délai déjà écoulée, de 0 à 1, depuis le point de départ du calcul ou, à défaut, depuis la saisie. */
export function partEcoulee(
  ligne: { origine_calcul: string | null; cree_le: string | null },
  echeance: string,
  aujourdhui: string,
): number {
  const depart = jourParisDeTexte(ligne.origine_calcul || ligne.cree_le);
  if (depart === null) return 0;
  const duree = joursEntre(depart, echeance);
  if (duree <= 0) return 1;
  return Math.min(1, Math.max(0, joursEntre(depart, aujourdhui) / duree));
}

const JOURS_AFFICHES = 7;
const DELAIS_AU_MOINS = 4;

/**
 * Délais de La journée : les dépassés, tous ceux des sept prochains jours, et au moins les quatre plus proches. Une
 * audience du jour est déjà dans « Aujourd'hui ».
 */
export function delaisJournee<T extends LigneSurveillable>(
  surveilles: readonly Surveille<T>[],
): { affiches: Surveille<T>[]; autres: number } {
  const delais = surveilles.filter(({ ligne, jours }) => jours !== 0 || estEcheance(ligne));
  const proches = delais.filter(({ jours }) => jours <= JOURS_AFFICHES).length;
  const affiches = delais.slice(0, Math.max(DELAIS_AU_MOINS, proches));
  return { affiches, autres: delais.length - affiches.length };
}

/** « et 1 autre », « et 12 autres ». */
export function libelleAutres(nombre: number): string {
  return `et ${String(nombre)} ${nombre === 1 ? "autre" : "autres"}`;
}
