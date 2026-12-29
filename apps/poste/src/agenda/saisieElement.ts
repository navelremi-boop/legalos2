import { composantesAffichees, estInstant, instantDeParis } from "@/agenda/fuseauParis";
import { formatDateJourMois, formatHeureMur } from "@/lib/format";

/** Rappel : un délai avant l'élément, en minutes. La migration 089 emploie les mêmes libellés et les mêmes durées exactes. */
export const DELAIS_RAPPEL = [
  { id: "", libelle: "Aucun" },
  { id: "0", libelle: "Au moment de l'élément" },
  { id: "15", libelle: "15 minutes avant" },
  { id: "60", libelle: "1 heure avant" },
  { id: "1440", libelle: "1 jour avant" },
  { id: "10080", libelle: "1 semaine avant" },
] as const;

/** Rappel ancien qui ne correspond à aucun délai de la liste : gardé tel quel. */
export const RAPPEL_GARDE = "garde";

export type SaisieElement = {
  titre: string;
  /** AAAA-MM-JJ, vide si la date est à choisir. */
  jour: string;
  /** « 14:00 », à Paris. */
  heure: string;
  /** Identifiant de `DELAIS_RAPPEL`, ou `RAPPEL_GARDE`. */
  rappel: string;
  note: string;
};

export type ElementModifiable = {
  titre: string;
  debut: string;
  rappel_le: string | null;
  note: string | null;
};

export function saisieNouvelle(): SaisieElement {
  return { titre: "", jour: "", heure: "09:00", rappel: "60", note: "" };
}

/** Champs repris par l'utilisateur, avec la valeur qu'il avait sous les yeux en y touchant. */
export type Edition = { touches: Partial<SaisieElement>; vus: Partial<SaisieElement> };

export const EDITION_VIDE: Edition = { touches: {}, vus: {} };

/** Ce que montre le formulaire : les champs repris, et pour les autres la valeur actuelle de l'élément. */
export function saisieEnCours(edition: Edition, actuelle: SaisieElement): SaisieElement {
  return { ...actuelle, ...edition.touches };
}

/** Le jour et l'heure se choisissent ensemble : reprendre l'un garde l'autre tel qu'il est à l'écran. */
export function toucher(edition: Edition, actuelle: SaisieElement, champs: Partial<SaisieElement>): Edition {
  const { jour, heure } = saisieEnCours(edition, actuelle);
  const repris = champs.jour === undefined && champs.heure === undefined ? champs : { jour, heure, ...champs };
  const vus = Object.fromEntries(Object.keys(repris).map((champ) => [champ, actuelle[champ as keyof SaisieElement]]));
  return { touches: { ...edition.touches, ...repris }, vus: { ...vus, ...edition.vus } };
}

/** Champs repris ici et changés entre-temps ailleurs : les enregistrer remplacerait la valeur de l'autre poste. */
export function champsDevances(edition: Edition, actuelle: SaisieElement): (keyof SaisieElement)[] {
  return (Object.keys(edition.touches) as (keyof SaisieElement)[]).filter(
    (champ) => edition.vus[champ] !== actuelle[champ] && edition.touches[champ] !== actuelle[champ],
  );
}

/** Rend ces champs à la valeur actuelle de l'élément. */
export function abandonner(edition: Edition, champs: readonly (keyof SaisieElement)[]): Edition {
  const sans = (valeurs: Partial<SaisieElement>) =>
    Object.fromEntries(Object.entries(valeurs).filter(([champ]) => !champs.includes(champ as keyof SaisieElement)));
  return { touches: sans(edition.touches), vus: sans(edition.vus) };
}

function delaiDuRappel(debut: string, rappel: string | null): string {
  const texte = rappel?.trim() ?? "";
  if (texte === "") return "";
  const parLibelle = DELAIS_RAPPEL.find(({ libelle }) => libelle === texte);
  if (parLibelle !== undefined) return parLibelle.id;
  if (!estInstant(debut) || !estInstant(texte)) return RAPPEL_GARDE;
  const minutes = String((Date.parse(debut) - Date.parse(texte)) / 60_000);
  return DELAIS_RAPPEL.find(({ id }) => id === minutes)?.id ?? RAPPEL_GARDE;
}

export function saisieDe(element: ElementModifiable): SaisieElement {
  const mur = composantesAffichees(element.debut);
  const deuxChiffres = (n: number | null | undefined) => String(n ?? 0).padStart(2, "0");
  return {
    titre: element.titre,
    jour: mur?.jour ?? "",
    heure: mur === null || mur.heure === null ? "" : `${deuxChiffres(mur.heure)}:${deuxChiffres(mur.minute)}`,
    rappel: delaiDuRappel(element.debut, element.rappel_le),
    note: element.note ?? "",
  };
}

/** « 1 heure avant », ou « Le 22 décembre à 9 h 00 » pour un rappel hors de la liste ; `null` : aucun rappel. */
export function libelleRappel(debut: string, rappel: string | null, anneeCourante: number): string | null {
  const delai = delaiDuRappel(debut, rappel);
  if (delai === "") return null;
  if (delai !== RAPPEL_GARDE) return DELAIS_RAPPEL.find(({ id }) => id === delai)?.libelle ?? null;
  const mur = composantesAffichees(rappel ?? "");
  if (mur === null) return "Rappel illisible";
  const heure = mur.heure === null || mur.minute === null ? "" : ` à ${formatHeureMur(mur.heure, mur.minute)}`;
  const apres = estInstant(debut) && estInstant(rappel ?? "") && Date.parse(rappel ?? "") > Date.parse(debut);
  return `Le ${formatDateJourMois(mur.jour, anneeCourante)}${heure}${apres ? ", après la date de l'élément" : ""}`;
}

/**
 * Instants à enregistrer. Une date et une heure non touchées gardent l'instant d'origine ; le rappel, un délai, suit la
 * date. Lève si la date ou l'heure manquent, ou n'existent pas.
 */
export function instantsDeSaisie(
  saisie: SaisieElement,
  actuel?: Pick<ElementModifiable, "debut" | "rappel_le">,
): { debut: string; rappelLe: string | null } {
  const avant = actuel === undefined ? null : saisieDe({ titre: "", note: null, ...actuel });
  const intact = avant !== null && avant.jour !== "" && avant.jour === saisie.jour && avant.heure === saisie.heure;
  const debut = intact && actuel !== undefined ? actuel.debut : instantDeParis(saisie.jour, saisie.heure);
  if (saisie.rappel === RAPPEL_GARDE || (intact && avant.rappel === saisie.rappel && estInstant(actuel?.rappel_le ?? ""))) {
    return { debut, rappelLe: actuel?.rappel_le ?? null };
  }
  if (saisie.rappel === "") return { debut, rappelLe: null };
  const depart = estInstant(debut) ? debut : instantDeParis(saisie.jour, saisie.heure);
  return { debut, rappelLe: new Date(Date.parse(depart) - Number(saisie.rappel) * 60_000).toISOString() };
}
