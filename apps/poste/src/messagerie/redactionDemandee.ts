import type { Destinataire } from "@/messagerie/adressesRedaction";

/** Mail neuf demandé par un autre écran. Chaque demande est un objet neuf : l'écran Mails ne la traite qu'une fois. */
export type DemandeRedaction = {
  dossierId: string | null;
  a: Destinataire[];
  /** Proposées sous le champ « À », jamais mises d'office. */
  autresAdresses: Destinataire[];
};

export function redactionVierge(): DemandeRedaction {
  return { dossierId: null, a: [], autresAdresses: [] };
}

/** Objet d'un mail neuf écrit depuis un dossier : la réponse y sera classée par cette référence (cahier § 3.8.1). */
export function objetDuDossier(reference: string | null | undefined): string {
  const texte = reference?.trim() ?? "";
  return texte === "" ? "" : `Dossier ${texte}`;
}
