import type { CommonPowerSyncDatabase } from "@powersync/common";
import type { CalculRange } from "@/delais/echeanceCalculee";

/** Un élément d'agenda, tel que la base locale le garde. */
export type LigneAgenda = CalculRange & {
  id: string;
  dossier_id: string;
  type_element: string;
  titre: string;
  rappel_le: string | null;
  note: string | null;
  fait_le: string | null;
  cree_le: string | null;
};

/** Tout l'agenda visible du poste, ou celui d'un dossier. */
export function lireAgenda(database: CommonPowerSyncDatabase, dossierId?: string): Promise<LigneAgenda[]> {
  return database.getAll<LigneAgenda>(
    `SELECT id, dossier_id, type_element, titre, debut, rappel_le, note, origine_calcul, jours_calcul, mois_calcul,
            annees_calcul, augmentation_mois, type_delai_calcul, regime_distance_calcul, siege_calcul,
            departement_siege_calcul, lieu_partie_calcul, departement_partie_calcul, role_partie_calcul,
            date_expedition_calcul, date_remise_calcul, debut_manuel, fait_le, cree_le
     FROM agenda_elements ${dossierId === undefined ? "" : "WHERE dossier_id = ?"}
     ORDER BY debut, id`,
    dossierId === undefined ? [] : [dossierId],
  );
}
