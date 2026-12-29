import {
  enregistrerDiligence,
  montantPourCode,
  type BaseDiligence,
  type ResultatSaisieDiligence,
  type SaisieDiligence,
} from "@/diligences/enregistrerDiligence";
import { loadInstanceUrl } from "@/lib/session/storage";
import { appeler, type ResultatApi } from "@/messagerie/appelApi";
import { getPowerSyncDatabase } from "@/sync/database";

export { enregistrerDiligence };
export type { BaseDiligence, ResultatSaisieDiligence, SaisieDiligence };

export async function ecrireDiligenceLocale(saisie: SaisieDiligence): Promise<ResultatSaisieDiligence> {
  const database = await getPowerSyncDatabase();
  return enregistrerDiligence(database, saisie);
}

export async function modifierDiligenceLocale(
  diligenceId: string,
  champs: {
    description?: string;
    typeId?: string;
    quantiteMilli?: number;
    prixUnitaireCentimes?: number;
    facturable?: boolean;
  },
): Promise<{ ok: true } | { ok: false; message: string }> {
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<{
    etat: string;
    type_id: string;
    quantite_milli: number;
    prix_unitaire_centimes: number;
    description: string;
    facturable: number;
    revision: number;
  }>(
    `SELECT etat, type_id, quantite_milli, prix_unitaire_centimes, description, facturable, revision
     FROM diligences WHERE id = ?`,
    [diligenceId],
  );
  const courant = rows[0];
  if (courant === undefined) {
    return { ok: false, message: "Diligence introuvable." };
  }
  if (courant.etat !== "libre") {
    return {
      ok: false,
      message: "Cette diligence n'est plus libre et ne peut pas être modifiée.",
    };
  }

  const typeId = champs.typeId ?? courant.type_id;
  const quantite = champs.quantiteMilli ?? courant.quantite_milli;
  const prix = champs.prixUnitaireCentimes ?? courant.prix_unitaire_centimes;
  const description = champs.description ?? courant.description;
  const facturable =
    champs.facturable === undefined ? courant.facturable : champs.facturable ? 1 : 0;

  const types = await database.getAll<{ code: string }>(
    "SELECT code FROM types_diligence WHERE id = ?",
    [typeId],
  );
  const code = types[0]?.code;
  if (code === undefined) {
    return { ok: false, message: "Type de diligence introuvable." };
  }
  const montant = montantPourCode(code, quantite, prix);
  if (montant === null) {
    return { ok: false, message: "Quantité ou prix invalides pour ce type." };
  }

  const maintenant = new Date().toISOString();
  // La révision est celle de l'instance : l'avancer ici ferait refuser l'envoi (« Version de base postérieure au serveur »).
  await database.execute(
    `UPDATE diligences
     SET description = ?, type_id = ?, quantite_milli = ?, prix_unitaire_centimes = ?,
         montant_ht_centimes = ?, facturable = ?, modifie_le = ?
     WHERE id = ? AND etat = 'libre'`,
    [description, typeId, quantite, prix, montant, facturable, maintenant, diligenceId],
  );
  return { ok: true };
}

export type ResultatPreparerFacture =
  | {
      ok: true;
      factureId: string;
      diligencesReservees: number;
      nonFacturablesEcartees: number;
      montantHtCentimes: number;
      montantTvaCentimes: number;
      montantTtcCentimes: number;
    }
  | { ok: false; message: string };

/** Appel de l'instance : session expirée, refus et réseau coupé reviennent en phrases, jamais en exception. */
async function enLigne(methode: "POST" | "DELETE", chemin: string, corps?: unknown): Promise<ResultatApi<unknown>> {
  const instanceUrl = loadInstanceUrl();
  if (instanceUrl === null) return { ok: false, statut: 0, message: "Cette action demande une connexion à l'instance." };
  return appeler(instanceUrl, methode, chemin, {
    ...(corps === undefined ? {} : { corps: JSON.stringify(corps), typeContenu: "application/json" }),
    delaiMs: 30_000,
    lire: (json) => json,
  });
}

/** Prépare un brouillon de facture en ligne à partir des diligences libres facturables. */
export async function preparerFactureEnLigne(entree: {
  dossierId: string;
  diligenceIds?: string[];
  releveDetaille?: boolean;
}): Promise<ResultatPreparerFacture> {
  const resultat = await enLigne("POST", "/diligences/preparer-facture", {
    id: crypto.randomUUID(),
    dossier_id: entree.dossierId,
    idempotence_cle: crypto.randomUUID(),
    diligence_ids: entree.diligenceIds,
    releve_detaille: entree.releveDetaille ?? false,
  });
  if (!resultat.ok) return resultat;
  const valeur = resultat.valeur as {
    facture_id: string;
    diligences_reservees: number;
    non_facturables_ecartees: number;
    montant_ht_centimes: number;
    montant_tva_centimes: number;
    montant_ttc_centimes: number;
  };
  return {
    ok: true,
    factureId: valeur.facture_id,
    diligencesReservees: valeur.diligences_reservees,
    nonFacturablesEcartees: valeur.non_facturables_ecartees,
    montantHtCentimes: valeur.montant_ht_centimes,
    montantTvaCentimes: valeur.montant_tva_centimes,
    montantTtcCentimes: valeur.montant_ttc_centimes,
  };
}

export type ResultatActionDiligence = { ok: true } | { ok: false; message: string };

/** Supprime une diligence libre via l'API, puis en local. */
export async function supprimerDiligenceEnLigne(
  diligenceId: string,
): Promise<ResultatActionDiligence> {
  const resultat = await enLigne("DELETE", `/diligences/${diligenceId}`);
  if (!resultat.ok) return resultat;
  const database = await getPowerSyncDatabase();
  await database.execute("DELETE FROM diligences WHERE id = ? AND etat = 'libre'", [diligenceId]);
  return { ok: true };
}

/** Déplace une diligence libre vers un autre dossier (F13 côté serveur). */
export async function deplacerDiligenceEnLigne(entree: {
  diligenceId: string;
  dossierCibleId: string;
  baseRevision: number;
}): Promise<ResultatActionDiligence> {
  const resultat = await enLigne("POST", `/diligences/${entree.diligenceId}/deplacer`, {
    dossier_cible_id: entree.dossierCibleId,
    base_revision: entree.baseRevision,
    idempotence_cle: crypto.randomUUID(),
  });
  if (!resultat.ok) return resultat;
  const valeur = resultat.valeur as {
    dossier_id: string;
    prix_unitaire_centimes: number;
    montant_ht_centimes: number;
    revision: number;
  };
  const database = await getPowerSyncDatabase();
  await database.execute(
    `UPDATE diligences
     SET dossier_id = ?, prix_unitaire_centimes = ?, montant_ht_centimes = ?,
         revision = ?, modifie_le = ?
     WHERE id = ?`,
    [
      valeur.dossier_id,
      valeur.prix_unitaire_centimes,
      valeur.montant_ht_centimes,
      valeur.revision,
      new Date().toISOString(),
      entree.diligenceId,
    ],
  );
  return { ok: true };
}
