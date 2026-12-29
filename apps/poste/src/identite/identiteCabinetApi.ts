import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces, refusSansJeton } from "@/lib/session/rafraichir";
import {
  corpsModificationIdentite,
  identiteDepuisJson,
  messageErreurIdentite,
  validerIdentite,
  type IdentiteCabinet,
  type IdentiteLue,
} from "@/identite/identiteCabinet";

/**
 * Identité du cabinet : appels HTTP en ligne avec le jeton, jamais la file d'envoi ni la base locale
 * (l'IBAN et le SIREN ne descendent pas sur les postes ; une écriture refusée doit répondre tout de suite).
 */

export type ResultatIdentite = { ok: true; lue: IdentiteLue } | { ok: false; message: string };

type Reponse = { statut: number; json: unknown };

async function appeler(instanceUrl: string, methode: "GET" | "PATCH", corps?: unknown): Promise<Reponse> {
  const jeton = await assurerJetonAcces();
  if (jeton === null) return { statut: refusSansJeton().statut, json: null };
  try {
    const reponse = await fetch(apiUrl(instanceUrl, "/cabinet/identite"), {
      method: methode,
      headers:
        corps === undefined
          ? { authorization: `Bearer ${jeton}` }
          : { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
      body: corps === undefined ? undefined : JSON.stringify(corps),
      signal: AbortSignal.timeout(12_000),
    });
    const json: unknown = await reponse.json().catch(() => null);
    return { statut: reponse.status, json };
  } catch {
    return { statut: 0, json: null };
  }
}

function resultat(reponse: Reponse): ResultatIdentite {
  if (reponse.statut < 200 || reponse.statut >= 300) {
    return { ok: false, message: messageErreurIdentite(reponse.statut, reponse.json) };
  }
  const lue = identiteDepuisJson(reponse.json);
  return lue === null ? { ok: false, message: "La réponse du serveur est illisible." } : { ok: true, lue };
}

export async function lireIdentiteCabinet(instanceUrl: string): Promise<ResultatIdentite> {
  return resultat(await appeler(instanceUrl, "GET"));
}

/** Enregistre l'identité. Contrôles du poste d'abord ; rien ne part quand rien ne change. */
export async function enregistrerIdentiteCabinet(
  instanceUrl: string,
  lue: IdentiteLue,
  saisie: IdentiteCabinet,
): Promise<ResultatIdentite> {
  const premiere = Object.values(validerIdentite(saisie))[0];
  if (premiere !== undefined) return { ok: false, message: premiere };
  const corps = corpsModificationIdentite(lue, saisie, crypto.randomUUID());
  if (corps === null) return { ok: true, lue };
  return resultat(await appeler(instanceUrl, "PATCH", corps));
}
