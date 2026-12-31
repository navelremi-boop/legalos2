import type { CorpsRequete, Recu } from "@/api/contrat";
import { apiUrl } from "@/lib/auth/client";
import { aujourdhuiParis } from "@/lib/jourParis";
import { assurerJetonAcces, refusSansJeton } from "@/lib/session/rafraichir";

export type ResultatEncaissement =
  | { ok: true }
  | { ok: false; message: string };

/** Ouverture du formulaire d'encaissement : le règlement porte sa date, même renvoyé après minuit. */
export type SaisieEncaissement = { id: string; date: string };

export function ouvrirSaisieEncaissement(horloge?: () => Date): SaisieEncaissement {
  return { id: crypto.randomUUID(), date: aujourdhuiParis(horloge) };
}

/**
 * Enregistre un règlement sur une facture validée. Renvoyer le même montant depuis la même saisie n'ajoute rien, même si
 * la première réponse s'est perdue.
 */
export async function encaisserFacture(params: {
  instanceUrl: string;
  factureId: string;
  montantCentimes: number;
  saisie: SaisieEncaissement;
}): Promise<ResultatEncaissement> {
  if (params.montantCentimes <= 0) {
    return { ok: false, message: "Indiquez un montant reçu supérieur à zéro." };
  }
  const jeton = await assurerJetonAcces();
  if (!jeton) {
    return { ok: false, message: refusSansJeton().message };
  }
  const corps: CorpsRequete<"EncaisserRequest"> = {
    montant_centimes: params.montantCentimes,
    date_reglement: params.saisie.date,
    cle_idempotence: `enc-${params.saisie.id}-${String(params.montantCentimes)}`,
  };
  try {
    const reponse = await fetch(apiUrl(params.instanceUrl, `/factures/${params.factureId}/encaissements`), {
      method: "POST",
      headers: {
        authorization: `Bearer ${jeton}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(corps),
    });
    if (!reponse.ok) {
      const erreur = (await reponse.json().catch(() => null)) as Recu<"ApiErrorBody"> | null;
      const message = typeof erreur?.message === "string" ? erreur.message.trim() : "";
      return { ok: false, message: message || "L'encaissement n'a pas pu être enregistré." };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      message: "Pas de réponse de l'instance. Réessayez : l'encaissement ne sera pas compté deux fois.",
    };
  }
}
