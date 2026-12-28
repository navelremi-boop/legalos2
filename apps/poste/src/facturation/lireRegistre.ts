/**
 * Lecture locale du registre des diligences, seule source du non facturé et de la valeur du temps passé.
 */
import type { CommonPowerSyncDatabase } from "@powersync/common";

import { minutesDeTemps, type LigneRegistre } from "@/facturation/nonFacture";

export type LigneRegistreLue = LigneRegistre & {
  dossierNom: string | null;
  dossierReference: string | null;
};

type Lue = {
  dossier_id: string;
  quantite_milli: number | null;
  montant_ht_centimes: number | null;
  etat: string | null;
  facturable: number | null;
  code: string | null;
  dossier_nom: string | null;
  dossier_reference: string | null;
};

export async function lireRegistre(
  base: Pick<CommonPowerSyncDatabase, "getAll">,
): Promise<LigneRegistreLue[]> {
  const lignes = await base.getAll<Lue>(
    `SELECT d.dossier_id AS dossier_id,
            d.quantite_milli AS quantite_milli,
            d.montant_ht_centimes AS montant_ht_centimes,
            d.etat AS etat,
            d.facturable AS facturable,
            t.code AS code,
            dos.nom AS dossier_nom,
            dos.reference AS dossier_reference
     FROM diligences d
     LEFT JOIN types_diligence t ON t.id = d.type_id
     LEFT JOIN dossiers dos ON dos.id = d.dossier_id`,
  );
  return lignes.map((ligne) => ({
    dossierId: ligne.dossier_id,
    minutes: minutesDeTemps(ligne.code, ligne.quantite_milli ?? 0),
    htCentimes: ligne.montant_ht_centimes ?? 0,
    etat: ligne.etat ?? "",
    facturable: ligne.facturable === 1,
    dossierNom: ligne.dossier_nom,
    dossierReference: ligne.dossier_reference,
  }));
}
