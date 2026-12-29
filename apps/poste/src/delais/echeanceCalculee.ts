import { composantesAffichees } from "@/agenda/fuseauParis";
import { instantsDeSaisie, saisieDe } from "@/agenda/saisieElement";
import { calculerDelaiComplet } from "@/delais/moteur";
import { formatDateLongue } from "@/lib/format";

/** Le calcul tel qu'il est rangé avec l'échéance. */
export type CalculRange = {
  debut: string;
  origine_calcul: string | null;
  jours_calcul: number | null;
  mois_calcul: number | null;
  annees_calcul: number | null;
  /** Mois ajoutés pour la distance ; `null` : ligne ancienne, inconnu. */
  augmentation_mois: number | null;
  debut_manuel: number | null;
};

export const AUGMENTATIONS = [0, 1, 2] as const;

/** Jour auquel mène le calcul rangé, avec cette augmentation ; `null` si le calcul est illisible. */
export function echeanceDuCalcul(calcul: CalculRange, augmentation: number, origine = calcul.origine_calcul): string | null {
  try {
    return calculerDelaiComplet({
      origine: origine ?? undefined,
      jours: calcul.jours_calcul ?? 0,
      mois: calcul.mois_calcul ?? 0,
      annees: calcul.annees_calcul ?? 0,
      moisDistance: augmentation,
    }).echeance;
  } catch {
    return null;
  }
}

/**
 * L'augmentation rangée ; à défaut, celle qui mène à la date actuelle, si cette date vient du calcul ; `null` : à
 * demander, jamais devinée. Une date choisie à la main ne dit rien du calcul, même si elle tombe sur un de ses résultats.
 */
export function augmentationRetenue(calcul: CalculRange): number | null {
  if (calcul.augmentation_mois !== null) return calcul.augmentation_mois;
  const jour = composantesAffichees(calcul.debut)?.jour;
  if (jour === undefined || calcul.debut_manuel === 1) return null;
  return AUGMENTATIONS.find((mois) => echeanceDuCalcul(calcul, mois) === jour) ?? null;
}

export type EtatCalcul = {
  /** `manuelle` : date changée à la main ; `perimee` : le calcul rangé mène à une autre date. */
  etat: "conforme" | "perimee" | "manuelle";
  /** Date attendue ; `null` quand l'augmentation est inconnue. */
  attendue: string | null;
};

export function etatCalcul(calcul: CalculRange): EtatCalcul {
  const augmentation = augmentationRetenue(calcul);
  const attendue = augmentation === null ? null : echeanceDuCalcul(calcul, augmentation);
  if (attendue !== null && composantesAffichees(calcul.debut)?.jour === attendue) return { etat: "conforme", attendue };
  return { etat: calcul.debut_manuel === 1 ? "manuelle" : "perimee", attendue };
}

const UNITES = [
  "zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix",
  "onze", "douze", "treize", "quatorze", "quinze", "seize", "dix-sept", "dix-huit", "dix-neuf",
] as const;
const DIZAINES: Readonly<Record<number, string>> = { 2: "vingt", 3: "trente", 4: "quarante", 5: "cinquante", 6: "soixante", 8: "quatre-vingt" };

/** De 0 à 99 en toutes lettres ; au-delà, en chiffres. */
function enLettres(nombre: number): string {
  const direct = UNITES[nombre];
  if (direct !== undefined) return direct;
  const base = nombre >= 80 ? 8 : nombre >= 60 ? 6 : Math.floor(nombre / 10);
  const dizaine = DIZAINES[base];
  if (nombre > 99 || dizaine === undefined) return String(nombre);
  const reste = nombre - base * 10;
  if (reste === 0) return base === 8 ? "quatre-vingts" : dizaine;
  const lien = base !== 8 && (reste === 1 || reste === 11) ? " et " : "-";
  return `${dizaine}${lien}${UNITES[reste] ?? ""}`;
}

export function moisEnLettres(mois: number): string {
  return `${enLettres(mois)} mois`;
}

/** « un mois », « quinze jours », « deux mois et cinq jours », « un an, deux mois et cinq jours ». */
export function dureeEnLettres(calcul: Pick<CalculRange, "jours_calcul" | "mois_calcul" | "annees_calcul">): string {
  const annees = calcul.annees_calcul ?? 0;
  const mois = calcul.mois_calcul ?? 0;
  const jours = calcul.jours_calcul ?? 0;
  const parties = [
    annees > 0 ? `${enLettres(annees)} ${annees > 1 ? "ans" : "an"}` : "",
    mois > 0 ? moisEnLettres(mois) : "",
    jours > 0 ? `${enLettres(jours)} ${jours > 1 ? "jours" : "jour"}` : "",
  ].filter((partie) => partie !== "");
  const derniere = parties.pop() ?? "";
  return parties.length === 0 ? derniere : `${parties.join(", ")} et ${derniere}`;
}

/** Titre donné à l'échéance inscrite depuis le calcul. */
export function titreEcheance(jour: string): string {
  return `Échéance du ${formatDateLongue(jour)}`;
}

const TITRE_DATE = /^Échéance du (?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\s\d{1,2}(?:er)?\s\p{L}+$/u;

/** Un titre qui dit la date la suit quand elle change ; tout autre titre est gardé. */
export function titreApresChangement(titre: string, jour: string): string {
  return TITRE_DATE.test(titre) ? titreEcheance(jour) : titre;
}

/** Effet d'une nouvelle date choisie à la main : `aConfirmer` si elle s'écarte du calcul, et la mention à ranger. */
export function changementDeDate(calcul: CalculRange, jour: string): { aConfirmer: boolean; debutManuel: number } {
  const actuel = calcul.debut_manuel ?? 0;
  if ((calcul.origine_calcul ?? "") === "") return { aConfirmer: false, debutManuel: actuel };
  if (etatCalcul(calcul).attendue === jour) return { aConfirmer: false, debutManuel: 0 };
  if (composantesAffichees(calcul.debut)?.jour === jour) return { aConfirmer: false, debutManuel: actuel };
  return { aConfirmer: true, debutManuel: 1 };
}

/** Valeurs d'une échéance recalculée : nouvelle date à la même heure, rappel et titre qui suivent. */
export function recalcul(
  ligne: CalculRange & { titre: string; rappel_le: string | null },
  origine: string,
  augmentation: number,
): { origine_calcul: string; debut: string; rappel_le: string | null; titre: string; debut_manuel: number } {
  const jour = echeanceDuCalcul(ligne, augmentation, origine);
  if (jour === null) throw new Error("Calcul impossible : vérifiez le point de départ.");
  const saisie = saisieDe({ ...ligne, note: null });
  const { debut, rappelLe } = instantsDeSaisie({ ...saisie, jour, heure: saisie.heure || "09:00" }, ligne);
  return { origine_calcul: origine, debut, rappel_le: rappelLe, titre: titreApresChangement(ligne.titre, jour), debut_manuel: 0 };
}
