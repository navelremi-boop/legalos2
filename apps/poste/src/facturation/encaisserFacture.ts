import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces } from "@/lib/session/rafraichir";

export type ResultatEncaissement =
  | { ok: true }
  | { ok: false; message: string };

/**
 * Enregistre un encaissement sur une facture validée (API, clé d'idempotence).
 * Le montant est en centimes entiers.
 */
export async function encaisserFacture(params: {
  instanceUrl: string;
  factureId: string;
  montantCentimes: number;
}): Promise<ResultatEncaissement> {
  if (params.montantCentimes <= 0) {
    return { ok: false, message: "Indiquez un montant reçu supérieur à zéro." };
  }
  const jeton = await assurerJetonAcces();
  if (!jeton) {
    return { ok: false, message: "Connexion requise pour enregistrer un encaissement." };
  }
  const cle = `enc-${params.factureId}-${String(params.montantCentimes)}-${String(Date.now())}`;
  try {
    const reponse = await fetch(apiUrl(params.instanceUrl, `/factures/${params.factureId}/encaissements`), {
      method: "POST",
      headers: {
        authorization: `Bearer ${jeton}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        montant_centimes: params.montantCentimes,
        cle_idempotence: cle,
      }),
    });
    if (!reponse.ok) {
      const corps = (await reponse.json().catch(() => null)) as { message?: string } | null;
      return {
        ok: false,
        message: corps?.message?.trim() || "L'encaissement n'a pas pu être enregistré.",
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, message: "Réseau indisponible : l'encaissement n'a pas été envoyé." };
  }
}
