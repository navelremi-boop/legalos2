import { composantesAffichees } from "@/agenda/fuseauParis";
import { instantsDeSaisie, saisieDe } from "@/agenda/saisieElement";
import {
  BIBLIOTHEQUE_DELAIS,
  calculerDelaiComplet,
  type AugmentationDistance,
  type LieuPartie,
  type ResultatDelai,
  type SaisieDelai,
  type SiegeJuridiction,
} from "@/delais/moteur";
import { formatDateActe, formatDateLongue } from "@/lib/format";

/** Paramètres du calcul rangés avec l'échéance ; `null` : non enregistrés, ou sans objet pour les compléments. */
export type ParametresRanges = {
  type_delai_calcul: string | null;
  regime_distance_calcul: string | null;
  siege_calcul: string | null;
  departement_siege_calcul: string | null;
  lieu_partie_calcul: string | null;
  departement_partie_calcul: string | null;
  role_partie_calcul: string | null;
  date_expedition_calcul: string | null;
  date_remise_calcul: string | null;
};

/** Le calcul tel qu'il est rangé avec l'échéance. */
export type CalculRange = ParametresRanges & {
  debut: string;
  /** Date dont part le délai : celle de l'acte, de l'expédition ou de la remise. */
  origine_calcul: string | null;
  jours_calcul: number | null;
  mois_calcul: number | null;
  annees_calcul: number | null;
  /** Mois ajoutés pour la distance, tels qu'enregistrés ; `null` : ligne ancienne, inconnu. */
  augmentation_mois: number | null;
  debut_manuel: number | null;
};

export const LIBELLES_SIEGE: Readonly<Record<SiegeJuridiction, string>> = {
  metropole: "France métropolitaine",
  "collectivite-644": "Collectivité (art. 644)",
};
export const LIBELLES_LIEU: Readonly<Record<LieuPartie, string>> = {
  metropole: "Métropole",
  "outre-mer": "Outre-mer",
  etranger: "Étranger",
};
const REGIMES: Readonly<Record<AugmentationDistance, true>> = { oui: true, non: true, "regime-special": true };

function cleConnue<T extends string>(table: Readonly<Record<T, unknown>>, valeur: string | null): valeur is T {
  return valeur !== null && Object.hasOwn(table, valeur);
}

export const SANS_PARAMETRES = "Paramètres du calcul non enregistrés";

/** Paramètres de distance, tels que le moteur les attend ; `null` s'il en manque un : aucun n'est supposé. */
export function parametresDuCalcul(calcul: ParametresRanges) {
  const { siege_calcul: siege, lieu_partie_calcul: lieu, regime_distance_calcul: regime } = calcul;
  if (!cleConnue(LIBELLES_SIEGE, siege) || !cleConnue(LIBELLES_LIEU, lieu) || !cleConnue(REGIMES, regime)) return null;
  return {
    siegeJuridiction: siege,
    departementSiege: calcul.departement_siege_calcul ?? undefined,
    lieuPartie: lieu,
    departement: calcul.departement_partie_calcul ?? undefined,
    typeDelai: { augmentationDistance: regime },
  } satisfies SaisieDelai;
}

function calculer(calcul: CalculRange, origine: string | null, distance: SaisieDelai): ResultatDelai | null {
  try {
    return calculerDelaiComplet({
      origine: origine ?? undefined,
      jours: calcul.jours_calcul ?? 0,
      mois: calcul.mois_calcul ?? 0,
      annees: calcul.annees_calcul ?? 0,
      ...distance,
    });
  } catch {
    return null;
  }
}

/** Le calcul refait avec ses paramètres ; `null` s'ils ne sont pas enregistrés ou si le calcul est illisible. */
function refaire(calcul: CalculRange, origine = calcul.origine_calcul): ResultatDelai | null {
  const parametres = parametresDuCalcul(calcul);
  return parametres === null ? null : calculer(calcul, origine, parametres);
}

const echeanceAvec = (calcul: CalculRange, moisDistance: number) =>
  calculer(calcul, calcul.origine_calcul, { moisDistance })?.echeance ?? null;

export type EtatCalcul = {
  /** `manuelle` : date changée à la main ; `perimee` : le calcul rangé mène à une autre date. */
  etat: "conforme" | "perimee" | "manuelle";
  /** Date attendue ; `null` quand rien n'enregistre l'augmentation pour distance. */
  attendue: string | null;
};

/**
 * Sans paramètres, l'augmentation enregistrée suffit à vérifier la date. Sans elle non plus, la date n'est périmée que si
 * aucune augmentation n'y mène ; laquelle s'applique reste inconnue, et n'est jamais dite.
 */
export function etatCalcul(calcul: CalculRange): EtatCalcul {
  const jour = composantesAffichees(calcul.debut)?.jour;
  const connus = parametresDuCalcul(calcul) !== null;
  const attendue = connus
    ? (refaire(calcul)?.echeance ?? null)
    : calcul.augmentation_mois === null
      ? null
      : echeanceAvec(calcul, calcul.augmentation_mois);
  if (attendue !== null && jour === attendue) return { etat: "conforme", attendue };
  if (calcul.debut_manuel === 1) return { etat: "manuelle", attendue };
  const inconnue = !connus && calcul.augmentation_mois === null;
  if (inconnue && jour !== undefined && [0, 1, 2].some((mois) => echeanceAvec(calcul, mois) === jour)) {
    return { etat: "conforme", attendue };
  }
  return { etat: "perimee", attendue };
}

export const DATE_A_VERIFIER = "Date à vérifier : elle ne suit pas son calcul";

/** La date enregistrée n'est pas celle du calcul, et personne ne l'a choisie : deux postes ont pu recalculer ensemble. */
export function estPerimee(calcul: CalculRange): boolean {
  return (calcul.origine_calcul ?? "") !== "" && etatCalcul(calcul).etat === "perimee";
}

/** Phrase à dire si l'augmentation enregistrée n'est pas celle des paramètres : le calcul suit les paramètres. */
export function contradictionDuCalcul(calcul: CalculRange): string | null {
  const mois = refaire(calcul)?.moisAugmentation;
  if (mois === undefined || calcul.augmentation_mois === null || mois === calcul.augmentation_mois) return null;
  const dire = (nombre: number) => (nombre === 0 ? "aucune" : moisEnLettres(nombre));
  return `L'augmentation enregistrée (${dire(calcul.augmentation_mois)}) ne correspond pas aux paramètres du calcul (${dire(mois)}).`;
}

function libelleDistance(calcul: CalculRange): string {
  const refait = refaire(calcul);
  const mois = refait?.moisAugmentation ?? calcul.augmentation_mois;
  if (mois === null) return "non enregistrée";
  if (mois === 0) return "aucune augmentation";
  return `${moisEnLettres(mois)} de plus${refait === null ? "" : ` (${refait.sourceAugmentation})`}`;
}

/** La date de notification dont part le délai (art. 647-1), si la partie en désigne une. */
function colonneNotification(calcul: CalculRange): "date_expedition_calcul" | "date_remise_calcul" | null {
  if (calcul.role_partie_calcul === "expediteur" && calcul.date_expedition_calcul) return "date_expedition_calcul";
  if (calcul.role_partie_calcul === "destinataire" && calcul.date_remise_calcul) return "date_remise_calcul";
  return null;
}

const LIBELLES_NOTIFICATION = { date_expedition_calcul: "date d'expédition", date_remise_calcul: "date de remise" } as const;

/** « Voir le calcul » : libellé et valeur de chaque paramètre, avec les textes appliqués. */
export function lignesDuCalcul(calcul: CalculRange): [string, string][] {
  const colonne = colonneNotification(calcul);
  // Point de départ changé sans la date de notification (poste non mis à jour) : les deux dates sont montrées.
  const notification = colonne !== null && calcul[colonne] === calcul.origine_calcul ? colonne : null;
  const depart = formatDateActe(calcul.origine_calcul ?? "");
  const parametres = parametresDuCalcul(calcul);
  const delai = BIBLIOTHEQUE_DELAIS.find(({ id }) => id === calcul.type_delai_calcul);
  // Le texte, s'il n'est pas déjà dans le libellé : « Opposition (1 mois), art. 538 ».
  const type = delai && (delai.source === "" || delai.label.includes(delai.source) ? delai.label : `${delai.label}, ${delai.source}`);
  const role = calcul.role_partie_calcul;
  const lignes: [string, string | null | undefined][] = [
    ["Type de délai", type],
    ["Partie concernée", role === "expediteur" ? "expéditeur de la notification" : role === "destinataire" ? "destinataire de la notification" : null],
    ["Point de départ", notification === null ? depart : `${depart}, ${LIBELLES_NOTIFICATION[notification]} (art. 647-1)`],
    ["Date d'expédition", notification === "date_expedition_calcul" ? null : calcul.date_expedition_calcul && `${formatDateActe(calcul.date_expedition_calcul)}, sans effet sur ce calcul`],
    ["Date de remise", notification === "date_remise_calcul" ? null : calcul.date_remise_calcul && `${formatDateActe(calcul.date_remise_calcul)}, sans effet sur ce calcul`],
    ["Délai", dureeEnLettres(calcul)],
  ];
  if (parametres !== null) {
    const { siegeJuridiction, departementSiege, lieuPartie, departement } = parametres;
    lignes.push(
      ["Siège de la juridiction", `${LIBELLES_SIEGE[siegeJuridiction]}${departementSiege === undefined ? "" : `, département ${departementSiege}`}`],
      ["Lieu où demeure la partie", `${LIBELLES_LIEU[lieuPartie]}${departement === undefined ? "" : `, ${departement}`}`],
    );
  }
  lignes.push(["Pour la distance", libelleDistance(calcul)]);
  return lignes.filter((ligne): ligne is [string, string] => Boolean(ligne[1]));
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

function moisEnLettres(mois: number): string {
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

/** Valeurs d'une échéance recalculée : nouvelle date à la même heure, rappel, titre et date de notification qui suivent. */
export function recalcul(ligne: CalculRange & { titre: string; rappel_le: string | null }, origine: string) {
  if (parametresDuCalcul(ligne) === null) throw new Error(`${SANS_PARAMETRES}.`);
  const resultat = refaire(ligne, origine);
  if (resultat === null) throw new Error("Calcul impossible : vérifiez le point de départ.");
  const jour = resultat.echeance;
  const saisie = saisieDe({ ...ligne, note: null });
  const { debut, rappelLe } = instantsDeSaisie({ ...saisie, jour, heure: saisie.heure || "09:00" }, ligne);
  const notification = colonneNotification(ligne);
  return {
    origine_calcul: origine,
    date_expedition_calcul: ligne.date_expedition_calcul,
    date_remise_calcul: ligne.date_remise_calcul,
    ...(notification === null ? {} : { [notification]: origine }),
    augmentation_mois: resultat.moisAugmentation,
    debut,
    rappel_le: rappelLe,
    titre: titreApresChangement(ligne.titre, jour),
    debut_manuel: 0,
  };
}
