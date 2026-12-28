import { tauxApplicableSansChamp, type BaseTemps, type ResultatSaisieTemps } from "@/facturation/ecrireTemps";
import { enregistrerTempsRegistre } from "@/facturation/enregistrerTempsRegistre";
import { propositionTemps, type ActeMail } from "@/messagerie/tempsMail";

/**
 * Enregistre le temps d'un mail une fois l'utilisateur d'accord : le chemin d'écriture des temps du poste, avec le taux
 * horaire (précédence des portées) figé à cet instant et le libellé tiré du traitement du mail. Les minutes sont celles
 * que l'utilisateur a validées, éventuellement corrigées.
 */
export async function saisirTempsDuMail(
  base: BaseTemps,
  entree: {
    dossierId: string;
    minutes: number;
    actes: readonly ActeMail[];
    intervenantId: string | null;
    maintenant?: Date;
  },
): Promise<ResultatSaisieTemps> {
  const taux = await tauxApplicableSansChamp(base, {
    dossierId: entree.dossierId,
    intervenantId: entree.intervenantId,
  });
  if (!taux.ok) return { ok: false, message: taux.message };
  return enregistrerTempsRegistre(base, {
    dossierId: entree.dossierId,
    minutes: entree.minutes,
    libelle: propositionTemps(entree.actes).libelle,
    tauxCentimesHeure: taux.centimes,
    intervenantId: entree.intervenantId,
    origine: "mail",
    maintenant: entree.maintenant,
  });
}
