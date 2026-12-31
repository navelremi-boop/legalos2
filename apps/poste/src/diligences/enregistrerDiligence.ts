/**
 * Écriture d'une diligence libre dans la base locale, sans dépendance au poste (testable sous Node).
 */
import type { CommonPowerSyncDatabase } from "@powersync/common";
import {
  htHorsTempsCentimes,
  htRemiseCentimes,
  htTempsCentimes,
} from "@/diligences/calculs";
import { MESSAGE_SANS_UTILISATEUR } from "@/facturation/ecrireTemps";

export type BaseDiligence = Pick<CommonPowerSyncDatabase, "getAll" | "writeTransaction" | "execute">;

export type SaisieDiligence = {
  dossierId: string;
  dateDiligence: string;
  typeId: string;
  quantiteMilli: number;
  prixUnitaireCentimes: number;
  description?: string;
  facturable?: boolean;
  origine?: "saisie" | "chronometre" | "mail" | "reprise";
  diligenceId?: string;
  /** Lien optionnel vers une ligne `temps_saisis` (reprise / miroir J8). */
  tempsId?: string | null;
  /** L'utilisateur de la session (`utilisateurCourant`). Sans lui, la saisie est refusée. */
  intervenantId: string | null;
  maintenant?: Date;
};

export type ResultatSaisieDiligence =
  | { ok: true; diligenceId: string; montantHtCentimes: number }
  | { ok: false; message: string };

export function montantPourCode(code: string, quantiteMilli: number, prix: number): number | null {
  if (code === "temps_passe") {
    if (quantiteMilli % 1_000 !== 0) return null;
    const minutes = quantiteMilli / 1_000;
    if (!Number.isInteger(minutes) || minutes === 0) return null;
    return htTempsCentimes(minutes, prix);
  }
  if (code === "remise") return htRemiseCentimes(quantiteMilli, prix);
  return htHorsTempsCentimes(quantiteMilli, prix);
}

/** Enregistre une diligence libre dans la base locale (hors ligne). Le montant est provisoire ; l'API le recalcule. */
export async function enregistrerDiligence(
  base: Pick<BaseDiligence, "getAll" | "writeTransaction">,
  saisie: SaisieDiligence,
): Promise<ResultatSaisieDiligence> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(saisie.dateDiligence)) {
    return { ok: false, message: "Date de diligence invalide." };
  }
  if (saisie.quantiteMilli === 0) {
    return { ok: false, message: "Saisissez une quantité." };
  }
  if (!Number.isInteger(saisie.prixUnitaireCentimes)) {
    return { ok: false, message: "Prix unitaire invalide." };
  }

  const cabinets = await base.getAll<{ id: string }>("SELECT id FROM cabinets LIMIT 1");
  const cabinetId = cabinets[0]?.id;
  if (cabinetId === undefined || cabinetId === "") {
    return { ok: false, message: "Aucun cabinet synchronisé." };
  }

  const dossiers = await base.getAll<{ restreint: number; visibilite: string }>(
    "SELECT restreint, visibilite FROM dossiers WHERE id = ?",
    [saisie.dossierId],
  );
  if (dossiers.length === 0) {
    return { ok: false, message: "Dossier introuvable dans la base locale." };
  }
  const visibilite = dossiers[0]?.visibilite === "restreint" ? "restreint" : "public";

  const types = await base.getAll<{ code: string; actif: number }>(
    "SELECT code, actif FROM types_diligence WHERE id = ? AND cabinet_id = ?",
    [saisie.typeId, cabinetId],
  );
  const typeRow = types[0];
  if (typeRow === undefined) {
    return { ok: false, message: "Type de diligence introuvable." };
  }
  if (typeRow.actif !== 1) {
    return { ok: false, message: "Ce type de diligence est archivé : choisissez-en un autre." };
  }
  const montant = montantPourCode(typeRow.code, saisie.quantiteMilli, saisie.prixUnitaireCentimes);
  if (montant === null) {
    return { ok: false, message: "Quantité ou prix invalides pour ce type." };
  }

  const { intervenantId } = saisie;
  if (intervenantId === null || intervenantId === "") {
    return { ok: false, message: MESSAGE_SANS_UTILISATEUR };
  }

  const diligenceId = saisie.diligenceId ?? crypto.randomUUID();
  const maintenant = (saisie.maintenant ?? new Date()).toISOString();
  const description = saisie.description?.trim() ?? "";
  const facturable = saisie.facturable === false ? 0 : 1;
  const origine = saisie.origine ?? "saisie";

  await base.writeTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO diligences (
        id, cabinet_id, dossier_id, date_diligence, intervenant_id, description,
        type_id, quantite_milli, prix_unitaire_centimes, montant_ht_centimes,
        facturable, etat, brouillon_id, facture_id, origine, auteur_id, historique,
        visibilite, revision, cree_le, modifie_le, temps_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'libre', NULL, NULL, ?, ?, NULL, ?, 1, ?, ?, ?)`,
      [
        diligenceId,
        cabinetId,
        saisie.dossierId,
        saisie.dateDiligence,
        intervenantId,
        description,
        saisie.typeId,
        saisie.quantiteMilli,
        saisie.prixUnitaireCentimes,
        montant,
        facturable,
        origine,
        intervenantId,
        visibilite,
        maintenant,
        maintenant,
        saisie.tempsId ?? null,
      ],
    );
  });

  return { ok: true, diligenceId, montantHtCentimes: montant };
}
