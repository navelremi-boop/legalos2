/**
 * Non facturé : définition et calcul uniques pour La journée, Dossiers, Temps, À facturer et le Tableau de bord
 * (consigne de l'architecte du 22/12/2026, point 1). Source : le registre des diligences, jamais `temps_saisis`.
 * Une diligence est « non facturée » tant qu'elle est libre et facturable (`docs/tableau-de-bord.md`) : celles
 * qu'un brouillon réserve et les non facturables n'y comptent pas.
 */

export const CODE_TEMPS_PASSE = "temps_passe";

export type LigneRegistre = {
  dossierId: string;
  /** Minutes de temps passé ; 0 pour les autres types (forfait, frais, débours, remise). */
  minutes: number;
  htCentimes: number;
  etat: string;
  facturable: boolean;
};

export type NonFacture = { minutes: number; htCentimes: number };

export function minutesDeTemps(typeCode: string | null, quantiteMilli: number): number {
  return typeCode === CODE_TEMPS_PASSE ? Math.trunc(quantiteMilli / 1_000) : 0;
}

export function estNonFacturee(ligne: Pick<LigneRegistre, "etat" | "facturable">): boolean {
  return ligne.etat === "libre" && ligne.facturable;
}

export function calculerNonFacture(lignes: readonly LigneRegistre[]): {
  total: NonFacture;
  parDossier: Map<string, NonFacture>;
} {
  const total: NonFacture = { minutes: 0, htCentimes: 0 };
  const parDossier = new Map<string, NonFacture>();
  for (const ligne of lignes) {
    if (!estNonFacturee(ligne)) continue;
    total.minutes += ligne.minutes;
    total.htCentimes += ligne.htCentimes;
    const dossier = parDossier.get(ligne.dossierId) ?? { minutes: 0, htCentimes: 0 };
    dossier.minutes += ligne.minutes;
    dossier.htCentimes += ligne.htCentimes;
    parDossier.set(ligne.dossierId, dossier);
  }
  return { total, parDossier };
}
