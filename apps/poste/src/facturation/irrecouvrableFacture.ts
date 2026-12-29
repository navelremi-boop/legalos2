import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces, refusSansJeton } from "@/lib/session/rafraichir";

export type ResultatIrrecouvrable =
  | { ok: true }
  | { ok: false; message: string };

/**
 * Pose une créance irrécouvrable sur une facture validée (motif + date), hors encours et relances.
 */
export async function poserIrrecouvrable(params: {
  instanceUrl: string;
  factureId: string;
  motif: string;
  date?: string;
}): Promise<ResultatIrrecouvrable> {
  const motif = params.motif.trim();
  if (motif.length === 0) {
    return { ok: false, message: "Indiquez un motif." };
  }
  return appeler(params.instanceUrl, `/factures/${params.factureId}/irrecouvrable`, {
    motif,
    date: params.date ?? null,
  });
}

/** Lève la créance irrécouvrable : la facture revient dans l'encours. */
export async function leverIrrecouvrable(params: {
  instanceUrl: string;
  factureId: string;
}): Promise<ResultatIrrecouvrable> {
  return appeler(params.instanceUrl, `/factures/${params.factureId}/irrecouvrable/lever`, null);
}

async function appeler(
  instanceUrl: string,
  chemin: string,
  corps: Record<string, unknown> | null,
): Promise<ResultatIrrecouvrable> {
  const jeton = await assurerJetonAcces();
  if (!jeton) {
    return { ok: false, message: refusSansJeton().message };
  }
  try {
    const reponse = await fetch(apiUrl(instanceUrl, chemin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${jeton}`,
        "content-type": "application/json",
      },
      body: corps === null ? undefined : JSON.stringify(corps),
    });
    if (!reponse.ok) {
      const lu = (await reponse.json().catch(() => null)) as { message?: string } | null;
      return {
        ok: false,
        message: lu?.message?.trim() || "La créance irrécouvrable n'a pas pu être enregistrée.",
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, message: "Réseau indisponible." };
  }
}
