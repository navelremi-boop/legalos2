/**
 * Agrégation des diligences libres et facturables pour l'onglet « À facturer ».
 * Montants en centimes entiers ; aucun appel réseau.
 */

export type DiligenceLibreFacturable = {
  dossierId: string;
  montantHtCentimes: number;
};

export type DossierAFacturerBase = {
  id: string;
  nom: string;
  reference: string | null;
  chemise: string | null;
  client: string | null;
  /** True si l'alerte « aucune convention signée » s'applique (voir `alerteDuDossier`). */
  conventionManquante: boolean;
};

export type LigneAFacturer = {
  dossierId: string;
  nom: string;
  reference: string | null;
  chemise: string | null;
  client: string | null;
  montantHtCentimes: number;
  conventionManquante: boolean;
};

/** Somme HT des diligences libres facturables, par dossier. */
export function agregerMontantsParDossier(
  diligences: readonly DiligenceLibreFacturable[],
): Map<string, number> {
  const totaux = new Map<string, number>();
  for (const ligne of diligences) {
    if (ligne.montantHtCentimes === 0) continue;
    totaux.set(ligne.dossierId, (totaux.get(ligne.dossierId) ?? 0) + ligne.montantHtCentimes);
  }
  return totaux;
}

/**
 * Lignes « À facturer » : dossiers ayant au moins une diligence libre facturable, montant HT agrégé.
 * Tri par référence puis nom (ordre de lecture français).
 */
export function lignesAFacturer(
  diligences: readonly DiligenceLibreFacturable[],
  dossiers: readonly DossierAFacturerBase[],
): LigneAFacturer[] {
  const totaux = agregerMontantsParDossier(diligences);
  const lignes: LigneAFacturer[] = [];
  for (const dossier of dossiers) {
    const montant = totaux.get(dossier.id);
    if (montant === undefined || montant === 0) continue;
    lignes.push({
      dossierId: dossier.id,
      nom: dossier.nom,
      reference: dossier.reference,
      chemise: dossier.chemise,
      client: dossier.client,
      montantHtCentimes: montant,
      conventionManquante: dossier.conventionManquante,
    });
  }
  return lignes.sort((a, b) => {
    const refA = a.reference?.trim() ?? "";
    const refB = b.reference?.trim() ?? "";
    if (refA !== "" && refB !== "" && refA !== refB) {
      return refA.localeCompare(refB, "fr", { numeric: true });
    }
    if (refA !== refB) return refA === "" ? 1 : -1;
    return a.nom.localeCompare(b.nom, "fr");
  });
}

/** Total HT de la liste « À facturer ». */
export function totalHtAFacturer(lignes: readonly LigneAFacturer[]): number {
  return lignes.reduce((somme, ligne) => somme + ligne.montantHtCentimes, 0);
}
