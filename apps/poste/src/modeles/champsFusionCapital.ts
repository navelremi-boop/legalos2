import {
  type EtatCapital,
  type GroupeParticipation,
  type Participation,
  etatADate,
  formaterPourcentage,
  repartir,
} from "@/contacts/capital";
import { libelleCapital, type ContactListe } from "@/contacts/listeContacts";
import type { DonneesFusion } from "@/modeles/fusionDocx";

export type LigneAssocieFusion = {
  nom: string;
  titres: string;
  pourcentage: string;
  mode: string;
};

const MODES: Record<string, string> = {
  pleine_propriete: "pleine propriété",
  nue_propriete: "nue-propriété",
  usufruit: "usufruit",
  indivision: "indivision",
};

/**
 * Champs de fusion du capital à une date (`societe_capital`, `societe_titres`, boucle `associes`).
 */
export function champsCapitalFusion(entree: {
  societeId: string;
  aDate: string;
  contacts: readonly ContactListe[];
  etats: readonly EtatCapital[];
  groupes: readonly GroupeParticipation[];
  participations: readonly Participation[];
}): DonneesFusion {
  const etatsSociete = entree.etats.filter((e) => e.societeId === entree.societeId);
  const etat = etatADate(etatsSociete, entree.aDate);
  if (etat === null) {
    return {
      societe_capital: "",
      societe_titres: "",
      associes: [],
    };
  }
  const vue = repartir({
    etat,
    participations: entree.participations,
    groupes: entree.groupes,
    aDate: entree.aDate,
  });
  const noms = new Map(entree.contacts.map((c) => [c.id, c.nom]));
  const modesParDetenteur = new Map<string, Set<string>>();
  for (const p of entree.participations) {
    if (p.societeId !== entree.societeId) continue;
    if (p.dateEntree > entree.aDate) continue;
    if (p.dateSortie !== null && p.dateSortie <= entree.aDate) continue;
    const set = modesParDetenteur.get(p.detenteurId) ?? new Set<string>();
    set.add(MODES[p.mode] ?? p.mode);
    modesParDetenteur.set(p.detenteurId, set);
  }
  const associes: LigneAssocieFusion[] = vue.parts.map((part) => ({
    nom: noms.get(part.detenteurId) ?? part.detenteurId,
    titres: String(Math.round(part.titres)),
    pourcentage: formaterPourcentage(part.titres, vue.totalTitres),
    mode: [...(modesParDetenteur.get(part.detenteurId) ?? [])].join(", "),
  }));
  return {
    societe_capital: libelleCapital(etat.montantCentimes, etat.monnaie) ?? "",
    societe_titres: String(vue.totalTitres),
    associes,
  };
}
