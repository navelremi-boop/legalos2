import type { CorpsRequete, Recu } from "@/api/contrat";
import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { loadInstanceUrl } from "@/lib/session/storage";
import { messageErreurHttp } from "@/messagerie/erreursHttp";

export type ResultatEcritureDocument =
  | {
      ok: true;
      id: string;
      nom: string;
      dossier_id: string;
      repertoire_id: string | null;
      revision: number;
    }
  | { ok: false; message: string };

function lireDocument(json: unknown): ResultatEcritureDocument {
  const corps = json as Recu<"DocumentResponse">;
  if (
    typeof corps.id !== "string" ||
    typeof corps.nom !== "string" ||
    typeof corps.dossier_id !== "string" ||
    typeof corps.revision !== "number"
  ) {
    return { ok: false, message: "Réponse inattendue du serveur." };
  }
  return {
    ok: true,
    id: corps.id,
    nom: corps.nom,
    dossier_id: corps.dossier_id,
    repertoire_id: typeof corps.repertoire_id === "string" ? corps.repertoire_id : null,
    revision: corps.revision,
  };
}

async function appelerJson(
  methode: "POST" | "PATCH",
  chemin: string,
  corps: unknown,
): Promise<ResultatEcritureDocument> {
  const instanceUrl = loadInstanceUrl();
  if (instanceUrl === null || instanceUrl.trim() === "") {
    return { ok: false, message: "Adresse de l'instance inconnue. Reconnectez-vous." };
  }
  const jeton = await assurerJetonAcces();
  if (jeton === null) {
    return { ok: false, message: "La session a expiré. Reconnectez-vous." };
  }
  try {
    const reponse = await fetch(apiUrl(instanceUrl, chemin), {
      method: methode,
      headers: {
        authorization: `Bearer ${jeton}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(corps),
      signal: AbortSignal.timeout(20_000),
    });
    const texte = await reponse.text();
    let json: unknown = null;
    if (texte !== "") {
      try {
        json = JSON.parse(texte) as unknown;
      } catch {
        return { ok: false, message: "Réponse inattendue du serveur." };
      }
    }
    if (!reponse.ok) {
      return { ok: false, message: messageErreurHttp(reponse.status, json) };
    }
    return lireDocument(json);
  } catch {
    return { ok: false, message: "L'instance est injoignable." };
  }
}

/** Déplace un document (`repertoire_id` : null = racine). */
export async function deplacerDocument(params: {
  documentId: string;
  baseRevision: number;
  repertoireId: string | null;
}): Promise<ResultatEcritureDocument> {
  const corps: CorpsRequete<"PatchDocumentRequest"> = {
    base_revision: params.baseRevision,
    idempotence_cle: crypto.randomUUID(),
    repertoire_id: params.repertoireId,
  };
  return appelerJson("PATCH", `/documents/${params.documentId}`, corps);
}
