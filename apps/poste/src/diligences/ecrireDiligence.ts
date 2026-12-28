import {
  enregistrerDiligence,
  montantPourCode,
  type BaseDiligence,
  type ResultatSaisieDiligence,
  type SaisieDiligence,
} from "@/diligences/enregistrerDiligence";
import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { loadInstanceUrl } from "@/lib/session/storage";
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

async function messageErreurHttp(reponse: Response, repli: string): Promise<string> {
  let message = await reponse.text();
  try {
    const corps = JSON.parse(message) as { message?: string };
    if (corps.message) message = corps.message;
  } catch {
    /* texte brut */
  }
  return message.slice(0, 400) || repli;
}

/** Prépare un brouillon de facture en ligne à partir des diligences libres facturables. */
export async function preparerFactureEnLigne(entree: {
  dossierId: string;
  diligenceIds?: string[];
  releveDetaille?: boolean;
}): Promise<ResultatPreparerFacture> {
  const instanceUrl = loadInstanceUrl();
  if (instanceUrl === null) {
    return { ok: false, message: "Préparer une facture demande une connexion à l'instance." };
  }
  const jeton = await assurerJetonAcces();
  if (jeton === null) {
    return { ok: false, message: "La session a expiré. Reconnectez-vous." };
  }
  const reponse = await fetch(apiUrl(instanceUrl, "/diligences/preparer-facture"), {
    method: "POST",
    headers: {
      authorization: `Bearer ${jeton}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      id: crypto.randomUUID(),
      dossier_id: entree.dossierId,
      idempotence_cle: crypto.randomUUID(),
      diligence_ids: entree.diligenceIds,
      releve_detaille: entree.releveDetaille ?? false,
    }),
  });
  if (!reponse.ok) {
    return {
      ok: false,
      message: await messageErreurHttp(reponse, "Préparation de la facture refusée."),
    };
  }
  const corps = (await reponse.json()) as {
    facture_id: string;
    diligences_reservees: number;
    non_facturables_ecartees: number;
    montant_ht_centimes: number;
    montant_tva_centimes: number;
    montant_ttc_centimes: number;
  };
  return {
    ok: true,
    factureId: corps.facture_id,
    diligencesReservees: corps.diligences_reservees,
    nonFacturablesEcartees: corps.non_facturables_ecartees,
    montantHtCentimes: corps.montant_ht_centimes,
    montantTvaCentimes: corps.montant_tva_centimes,
    montantTtcCentimes: corps.montant_ttc_centimes,
  };
}

export type ResultatActionDiligence = { ok: true } | { ok: false; message: string };

/** Supprime une diligence libre via l'API, puis en local. */
export async function supprimerDiligenceEnLigne(
  diligenceId: string,
): Promise<ResultatActionDiligence> {
  const instanceUrl = loadInstanceUrl();
  if (instanceUrl === null) {
    return { ok: false, message: "Supprimer une diligence demande une connexion à l'instance." };
  }
  const jeton = await assurerJetonAcces();
  if (jeton === null) {
    return { ok: false, message: "La session a expiré. Reconnectez-vous." };
  }
  const reponse = await fetch(apiUrl(instanceUrl, `/diligences/${diligenceId}`), {
    method: "DELETE",
    headers: { authorization: `Bearer ${jeton}` },
  });
  if (!reponse.ok) {
    return {
      ok: false,
      message: await messageErreurHttp(reponse, "Suppression refusée."),
    };
  }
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
  const instanceUrl = loadInstanceUrl();
  if (instanceUrl === null) {
    return { ok: false, message: "Déplacer une diligence demande une connexion à l'instance." };
  }
  const jeton = await assurerJetonAcces();
  if (jeton === null) {
    return { ok: false, message: "La session a expiré. Reconnectez-vous." };
  }
  const reponse = await fetch(
    apiUrl(instanceUrl, `/diligences/${entree.diligenceId}/deplacer`),
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${jeton}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        dossier_cible_id: entree.dossierCibleId,
        base_revision: entree.baseRevision,
        idempotence_cle: crypto.randomUUID(),
      }),
    },
  );
  if (!reponse.ok) {
    return {
      ok: false,
      message: await messageErreurHttp(reponse, "Déplacement refusé."),
    };
  }
  const corps = (await reponse.json()) as {
    dossier_id: string;
    prix_unitaire_centimes: number;
    montant_ht_centimes: number;
    revision: number;
  };
  const database = await getPowerSyncDatabase();
  const maintenant = new Date().toISOString();
  await database.execute(
    `UPDATE diligences
     SET dossier_id = ?, prix_unitaire_centimes = ?, montant_ht_centimes = ?,
         revision = ?, modifie_le = ?
     WHERE id = ?`,
    [
      corps.dossier_id,
      corps.prix_unitaire_centimes,
      corps.montant_ht_centimes,
      corps.revision,
      maintenant,
      entree.diligenceId,
    ],
  );
  return { ok: true };
}
