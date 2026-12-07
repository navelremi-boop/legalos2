/** Libellés et reste dû pour l'écran Factures (données déjà lues en local). */

export type LibelleStatutFacture =
  | "Brouillon"
  | "Validée"
  | "À encaisser"
  | "Payée en partie"
  | "Encaissée"
  | "Avoir";

/** Statut d'affichage dérivé du statut sync et des encaissements. */
export function libelleStatutFacture(facture: {
  statut: string;
  numero: string | null;
  montantTtcCentimes: number;
  encaisseCentimes: number;
}): LibelleStatutFacture {
  if (facture.statut === "avoir") return "Avoir";
  if (facture.statut === "brouillon" || facture.numero === null) return "Brouillon";
  if (facture.montantTtcCentimes > 0 && facture.encaisseCentimes >= facture.montantTtcCentimes) {
    return "Encaissée";
  }
  if (facture.encaisseCentimes > 0) return "Payée en partie";
  if (facture.statut === "validee") return "À encaisser";
  return "Validée";
}

/** Reste dû TTC (0 sur brouillon, avoir ou encaissée). */
export function resteDuCentimes(facture: {
  statut: string;
  numero: string | null;
  montantTtcCentimes: number;
  encaisseCentimes: number;
}): number {
  const libelle = libelleStatutFacture(facture);
  if (libelle === "Brouillon" || libelle === "Avoir" || libelle === "Encaissée") return 0;
  return Math.max(0, facture.montantTtcCentimes - facture.encaisseCentimes);
}
