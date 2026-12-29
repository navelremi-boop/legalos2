import type { CommonPowerSyncDatabase } from "@powersync/common";

/** Un élément d'agenda, tel que la base locale le garde. */
export type LigneAgenda = {
  id: string;
  dossier_id: string;
  type_element: string;
  titre: string;
  debut: string;
  rappel_le: string | null;
  note: string | null;
  origine_calcul: string | null;
  jours_calcul: number | null;
  mois_calcul: number | null;
  annees_calcul: number | null;
  augmentation_mois: number | null;
  debut_manuel: number | null;
  fait_le: string | null;
  cree_le: string | null;
};

/** Tout l'agenda visible du poste, ou celui d'un dossier. */
export function lireAgenda(database: CommonPowerSyncDatabase, dossierId?: string): Promise<LigneAgenda[]> {
  return database.getAll<LigneAgenda>(
    `SELECT id, dossier_id, type_element, titre, debut, rappel_le, note, origine_calcul, jours_calcul, mois_calcul,
            annees_calcul, augmentation_mois, debut_manuel, fait_le, cree_le
     FROM agenda_elements ${dossierId === undefined ? "" : "WHERE dossier_id = ?"}
     ORDER BY debut, id`,
    dossierId === undefined ? [] : [dossierId],
  );
}
