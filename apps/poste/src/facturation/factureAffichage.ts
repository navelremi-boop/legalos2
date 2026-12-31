/** Libellés d'état d'une facture (données déjà lues en local). */

import { estAnnulee, type MontantsDus } from "@/facturation/resteDu";
import { formatDateActe } from "@/lib/format";
import { jourParisDeTexte } from "@/lib/jourParis";

export type LibelleStatutFacture =
  | "Brouillon"
  | "Validée"
  | "À encaisser"
  | "Payée en partie"
  | "Encaissée"
  | "Irrécouvrable"
  | "Annulée"
  | "Avoir";

/** Statut d'affichage dérivé du statut sync, des règlements et des avoirs. */
export function libelleStatutFacture(facture: MontantsDus & { numero: string | null }): LibelleStatutFacture {
  if (facture.type === "avoir" || facture.statut === "avoir") return "Avoir";
  if (facture.statut === "brouillon" || facture.numero === null) return "Brouillon";
  if (estAnnulee(facture)) return "Annulée";
  if (facture.irrecouvrable) return "Irrécouvrable";
  const regle = facture.encaisseCentimes + facture.imputeCentimes;
  if (facture.montantTtcCentimes > 0 && regle >= facture.montantTtcCentimes) return "Encaissée";
  if (regle > 0) return "Payée en partie";
  if (facture.statut === "validee") return "À encaisser";
  return "Validée";
}

export type EtatPlateforme = {
  statut: string;
  statutPa: string | null;
  statutPaMotif: string | null;
  statutPaLe: string | null;
  /** Motif du refus d'un règlement ; nul si aucun n'est refusé. */
  reglementRefuse: string | null;
};

/** Où en est la facture sur la plateforme agréée : une phrase par fait. Vide pour un brouillon. */
export function phrasesPlateforme(facture: EtatPlateforme): string[] {
  if (facture.statut !== "validee") return [];
  const jour = jourParisDeTexte(facture.statutPaLe);
  const le = jour === null ? "" : ` le ${formatDateActe(jour)}`;
  const phrases: string[] = [];
  switch (facture.statutPa) {
    case null:
      phrases.push("Plateforme agréée : aucun dépôt demandé.");
      break;
    case "a_deposer":
      phrases.push("Plateforme agréée : envoi en attente, retenté automatiquement.");
      break;
    case "deposee":
      phrases.push(`Plateforme agréée : reçue${le}, aucun avis de sa part.`);
      break;
    case "acceptee":
      phrases.push(`Plateforme agréée : acceptée${le}.`);
      break;
    case "rejetee":
      phrases.push(`Plateforme agréée : rejetée${le}. Motif : ${facture.statutPaMotif ?? "non communiqué"}`);
      break;
  }
  if (facture.reglementRefuse !== null) {
    phrases.push(`Plateforme agréée : un règlement enregistré ici y a été refusé. Motif : ${facture.reglementRefuse}`);
  }
  return phrases;
}
