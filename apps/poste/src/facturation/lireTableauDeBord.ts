import { getPowerSyncDatabase } from "@/sync/database";
import { lireFacturesCabinet } from "@/facturation/lireFacturesCabinet";
import { lireRegistre } from "@/facturation/lireRegistre";
import { compterAClasser } from "@/messagerie/classement";
import {
  compterPlateformeARegarder,
  synthetiserTableauDeBord,
  type PeriodeTableau,
  type SyntheseTableau,
} from "@/facturation/tableauDeBord";

type MailLue = {
  id: string;
  etat_classement: string | null;
};

export type LectureTableauDeBord = SyntheseTableau & {
  mailsAClasser: number;
  plateformeARegarder: number;
};

/**
 * Charge les données locales et calcule la synthèse du Tableau de bord.
 * Requêtes hors composants (`docs/tableau-de-bord.md`).
 */
export async function lireTableauDeBord(
  periode: PeriodeTableau,
  aujourdhui: string,
): Promise<LectureTableauDeBord> {
  const database = await getPowerSyncDatabase();
  const [factures, diligences, mails] = await Promise.all([
    lireFacturesCabinet(),
    lireRegistre(database),
    database.getAll<MailLue>(`SELECT id AS id, etat_classement AS etat_classement FROM messages`),
  ]);


  return {
    ...synthetiserTableauDeBord(factures, diligences, periode, aujourdhui),
    mailsAClasser: compterAClasser(mails, new Set()),
    plateformeARegarder: compterPlateformeARegarder(factures),
  };
}
