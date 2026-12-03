import { estOrganisme, type ContactListe } from "@/contacts/listeContacts";
import type { DonneesFusion } from "@/modeles/fusionDocx";

export type InstanceFusion = {
  ordre: number;
  degre: string;
  juridictionContactId: string | null;
  chambre: string | null;
  numeroRg: string | null;
  dateDecision: string | null;
  natureDecision: string | null;
};

function formaterDecision(instance: InstanceFusion): string {
  const nature = instance.natureDecision?.trim() ?? "";
  const date = instance.dateDecision?.trim() ?? "";
  if (nature === "" && date === "") return "";
  if (nature !== "" && date !== "") {
    // date attendue en AAAA-MM-JJ → « jugement du 12 juin 2026 » côté affichage plus tard ;
    // ici on compose nature + date brute civilisée minimalement.
    return `${nature} du ${date}`;
  }
  return nature !== "" ? nature : date;
}

/**
 * Champs de fusion tirés des instances d'un dossier (dernière = ordre max).
 * Une juridiction absente laisse le champ vide : le modèle qui l'utilise s'arrête.
 */
export function champsInstancesFusion(entree: {
  instances: readonly InstanceFusion[];
  contacts: readonly ContactListe[];
}): DonneesFusion {
  const parId = new Map(entree.contacts.map((c) => [c.id, c]));
  const triees = [...entree.instances].sort((a, b) => a.ordre - b.ordre);
  const derniere = triees.at(-1);
  const precedente = triees.length >= 2 ? triees.at(-2) : undefined;

  const nomDe = (id: string | null | undefined): string => {
    if (id === null || id === undefined) return "";
    return parId.get(id)?.nom.trim() ?? "";
  };
  const adresseDe = (id: string | null | undefined): string => {
    if (id === null || id === undefined) return "";
    return parId.get(id)?.adresseNormalisee?.trim() ?? "";
  };

  return {
    juridiction_nom: derniere === undefined ? "" : nomDe(derniere.juridictionContactId),
    juridiction_adresse: derniere === undefined ? "" : adresseDe(derniere.juridictionContactId),
    chambre: derniere?.chambre?.trim() ?? "",
    rg: derniere?.numeroRg?.trim() ?? "",
    instance_precedente_nom:
      precedente === undefined ? "" : nomDe(precedente.juridictionContactId),
    instance_precedente_rg: precedente?.numeroRg?.trim() ?? "",
    instance_precedente_decision:
      precedente === undefined ? "" : formaterDecision(precedente),
  };
}

/**
 * Désignation d'une administration pour une boucle d'intervenants :
 * vide tant que non validée (arrête la fusion), sinon le texte retenu.
 */
export function designationAdministration(contact: ContactListe): string | null {
  if (!estOrganisme(contact) || contact.organismeGenre !== "administration") {
    return null;
  }
  if (contact.designationEtat !== "validee") {
    return "";
  }
  return contact.designationProposee?.trim() ?? "";
}
