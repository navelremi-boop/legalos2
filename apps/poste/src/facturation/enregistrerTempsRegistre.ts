import { enregistrerDiligence } from "@/diligences/enregistrerDiligence";
import { enregistrerTemps, type BaseTemps, type ResultatSaisieTemps } from "@/facturation/ecrireTemps";
import { CODE_TEMPS_PASSE } from "@/facturation/nonFacture";
import { jourParis } from "@/lib/jourParis";

/**
 * Temps du chronomètre ou d'un mail : la ligne de temps et la diligence du même identifiant, qui la porte au registre.
 * Sans elle, ce temps n'entre dans aucun total et ne peut pas être facturé : le type « temps passé » est donc cherché
 * avant toute écriture, et son absence est un refus.
 */
export async function enregistrerTempsRegistre(
  base: BaseTemps,
  entree: {
    dossierId: string;
    minutes: number;
    libelle: string;
    tauxCentimesHeure: number;
    intervenantId: string | null;
    origine: "chronometre" | "mail";
    /** Jour du travail (AAAA-MM-JJ, Paris) ; absent : aujourd'hui. */
    jour?: string;
    maintenant?: Date;
  },
): Promise<ResultatSaisieTemps> {
  const { origine, maintenant = new Date(), jour = jourParis(maintenant), ...saisie } = entree;
  const types = await base.getAll<{ id: string }>(
    "SELECT id FROM types_diligence WHERE code = ? AND actif = 1 LIMIT 1",
    [CODE_TEMPS_PASSE],
  );
  const typeId = types[0]?.id;
  if (typeId === undefined) {
    return { ok: false, message: "Le type de diligence « temps passé » n'est pas synchronisé sur cet appareil." };
  }
  const ecrit = await enregistrerTemps(base, { ...saisie, maintenant });
  if (!ecrit.ok) return ecrit;
  const diligence = await enregistrerDiligence(base, {
    dossierId: saisie.dossierId,
    dateDiligence: jour,
    typeId,
    quantiteMilli: saisie.minutes * 1_000,
    prixUnitaireCentimes: saisie.tauxCentimesHeure,
    description: saisie.libelle,
    diligenceId: ecrit.tempsId,
    tempsId: ecrit.tempsId,
    origine,
    intervenantId: saisie.intervenantId,
    maintenant,
  });
  return diligence.ok ? ecrit : { ok: false, message: diligence.message };
}
