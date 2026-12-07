import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces } from "@/lib/session/rafraichir";

export type ApercuRelance = {
  niveau: number;
  destinataire: string;
  objet: string;
  corps_html: string;
  modele_id: string;
  modele_nom: string;
};

export type ResultatRelance =
  | { ok: true; niveau: number }
  | { ok: false; message: string };

type CorpsErreur = { message?: string } | null;

async function jetonOuErreur(): Promise<{ jeton: string } | { ok: false; message: string }> {
  const jeton = await assurerJetonAcces();
  if (!jeton) return { ok: false, message: "Connexion requise pour envoyer une relance." };
  return { jeton };
}

async function lireErreur(reponse: Response, repli: string): Promise<string> {
  const corps = (await reponse.json().catch(() => null)) as CorpsErreur;
  return corps?.message?.trim() || repli;
}

/** Aperçu du prochain rappel (sans écriture). */
export async function apercuRelance(params: {
  instanceUrl: string;
  factureId: string;
}): Promise<{ ok: true; apercu: ApercuRelance } | { ok: false; message: string }> {
  const auth = await jetonOuErreur();
  if ("ok" in auth) return auth;
  try {
    const reponse = await fetch(
      apiUrl(params.instanceUrl, `/factures/${params.factureId}/relances/apercu`),
      {
        method: "POST",
        headers: { authorization: `Bearer ${auth.jeton}` },
      },
    );
    if (!reponse.ok) {
      return { ok: false, message: await lireErreur(reponse, "Impossible de préparer la relance.") };
    }
    const apercu = (await reponse.json()) as ApercuRelance;
    return { ok: true, apercu };
  } catch {
    return { ok: false, message: "Réseau indisponible." };
  }
}

/**
 * Envoie la relance : file d'envoi (brouillon → attente) puis historique facture.
 * L'utilisateur a déjà validé l'aperçu.
 */
export async function envoyerRelance(params: {
  instanceUrl: string;
  factureId: string;
  dossierId: string | null;
  apercu: ApercuRelance;
}): Promise<ResultatRelance> {
  const auth = await jetonOuErreur();
  if ("ok" in auth) return auth;
  const envoiId = crypto.randomUUID();
  const cle = `rel-${params.factureId}-${String(params.apercu.niveau)}-${envoiId}`;
  try {
    const creer = await fetch(apiUrl(params.instanceUrl, "/messagerie/file-envoi"), {
      method: "POST",
      headers: {
        authorization: `Bearer ${auth.jeton}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: envoiId,
        idempotence_cle: cle,
        dossier_id: params.dossierId,
        a: [params.apercu.destinataire],
        objet: params.apercu.objet,
        corps_html: params.apercu.corps_html,
        genre: "nouveau",
      }),
    });
    if (!creer.ok) {
      return { ok: false, message: await lireErreur(creer, "La file d'envoi a refusé le message.") };
    }
    const attente = await fetch(
      apiUrl(params.instanceUrl, `/messagerie/file-envoi/${envoiId}/mettre-en-attente`),
      {
        method: "POST",
        headers: { authorization: `Bearer ${auth.jeton}` },
      },
    );
    if (!attente.ok) {
      return {
        ok: false,
        message: await lireErreur(attente, "Impossible de mettre la relance en attente d'envoi."),
      };
    }
    const histo = await fetch(apiUrl(params.instanceUrl, `/factures/${params.factureId}/relances`), {
      method: "POST",
      headers: {
        authorization: `Bearer ${auth.jeton}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ idempotence_cle: cle, envoi_id: envoiId }),
    });
    if (!histo.ok) {
      return {
        ok: false,
        message: await lireErreur(histo, "La relance n'a pas pu être enregistrée."),
      };
    }
    return { ok: true, niveau: params.apercu.niveau };
  } catch {
    return { ok: false, message: "Réseau indisponible : la relance n'a pas été envoyée." };
  }
}
