import type { CorpsRequete, Recu } from "@/api/contrat";
import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { loadInstanceUrl, loadSessionTokens } from "@/lib/session/storage";
import { utilisateurIdDepuisJeton } from "@/lib/session/utilisateurCourant";
import { messageErreurHttp } from "@/messagerie/erreursHttp";
import { validerNomClasseur } from "@/documents/classeurLogique";
import {
  creerSousChemiseLocal,
  deplacerSousChemiseLocal,
  mettreEnCorbeilleLocal,
  renommerSousChemiseLocal,
  restaurerDeCorbeilleLocal,
} from "@/documents/ecrireRepertoireLocal";

export type ResultatEcritureRepertoire =
  | {
      ok: true;
      id: string;
      nom: string;
      parent_id: string | null;
      ordre: number;
      revision: number;
      dossier_id: string;
    }
  | { ok: false; message: string };

export type CibleCorbeille = { kind: "repertoire" | "document"; id: string };

export type ResultatCorbeille = { ok: true } | { ok: false; message: string };

function estHorsLigne(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function lireRepertoire(json: unknown): ResultatEcritureRepertoire {
  const corps = json as Recu<"RepertoireResponse">;
  if (
    typeof corps.id !== "string" ||
    typeof corps.nom !== "string" ||
    typeof corps.dossier_id !== "string" ||
    typeof corps.ordre !== "number" ||
    typeof corps.revision !== "number"
  ) {
    return { ok: false, message: "Réponse inattendue du serveur." };
  }
  return {
    ok: true,
    id: corps.id,
    nom: corps.nom,
    parent_id: typeof corps.parent_id === "string" ? corps.parent_id : null,
    ordre: corps.ordre,
    revision: corps.revision,
    dossier_id: corps.dossier_id,
  };
}

async function appelerJson(
  methode: "POST" | "PATCH",
  chemin: string,
  corps: unknown,
): Promise<ResultatEcritureRepertoire> {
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
    return lireRepertoire(json);
  } catch {
    return { ok: false, message: "L'instance est injoignable." };
  }
}

async function appelerCorbeille(
  chemin: string,
  corps: CorpsRequete<"CorbeilleRequest">,
): Promise<ResultatCorbeille> {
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
      method: "POST",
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
    return { ok: true };
  } catch {
    return { ok: false, message: "L'instance est injoignable." };
  }
}

/** Crée une sous-chemise : API en ligne, écriture locale hors ligne. */
export async function creerSousChemise(params: {
  dossierId: string;
  parentId: string | null;
  nom: string;
  id?: string;
}): Promise<ResultatEcritureRepertoire> {
  if (estHorsLigne()) {
    return creerSousChemiseLocal(params);
  }
  const valide = validerNomClasseur(params.nom);
  if (!valide.ok) return valide;
  const id = params.id ?? crypto.randomUUID();
  const corps: CorpsRequete<"CreerRepertoireRequest"> = {
    id,
    dossier_id: params.dossierId,
    nom: valide.nom,
    idempotence_cle: crypto.randomUUID(),
    parent_id: params.parentId,
  };
  const resultat = await appelerJson("POST", "/repertoires", corps);
  if (resultat.ok) return resultat;
  if (resultat.message === "L'instance est injoignable.") {
    return creerSousChemiseLocal({ ...params, id, nom: valide.nom });
  }
  return resultat;
}

/** Renomme une sous-chemise. */
export async function renommerSousChemise(params: {
  repertoireId: string;
  baseRevision: number;
  nom: string;
}): Promise<ResultatEcritureRepertoire> {
  if (estHorsLigne()) {
    return renommerSousChemiseLocal({
      repertoireId: params.repertoireId,
      nom: params.nom,
    });
  }
  const valide = validerNomClasseur(params.nom);
  if (!valide.ok) return valide;
  const corps: CorpsRequete<"PatchRepertoireRequest"> = {
    base_revision: params.baseRevision,
    idempotence_cle: crypto.randomUUID(),
    nom: valide.nom,
  };
  const resultat = await appelerJson("PATCH", `/repertoires/${params.repertoireId}`, corps);
  if (resultat.ok) return resultat;
  if (resultat.message === "L'instance est injoignable.") {
    return renommerSousChemiseLocal({
      repertoireId: params.repertoireId,
      nom: valide.nom,
    });
  }
  return resultat;
}

/** Déplace une sous-chemise (`parent_id` : null = racine). */
export async function deplacerSousChemise(params: {
  repertoireId: string;
  baseRevision: number;
  parentId: string | null;
}): Promise<ResultatEcritureRepertoire> {
  if (estHorsLigne()) {
    return deplacerSousChemiseLocal({
      repertoireId: params.repertoireId,
      parentId: params.parentId,
    });
  }
  const corps: CorpsRequete<"PatchRepertoireRequest"> = {
    base_revision: params.baseRevision,
    idempotence_cle: crypto.randomUUID(),
    parent_id: params.parentId,
  };
  const resultat = await appelerJson("PATCH", `/repertoires/${params.repertoireId}`, corps);
  if (resultat.ok) return resultat;
  if (resultat.message === "L'instance est injoignable.") {
    return deplacerSousChemiseLocal({
      repertoireId: params.repertoireId,
      parentId: params.parentId,
    });
  }
  return resultat;
}

/** Met en corbeille : API en ligne, soft-delete local hors ligne. */
export async function mettreEnCorbeille(cible: CibleCorbeille): Promise<ResultatCorbeille> {
  if (estHorsLigne()) {
    return mettreEnCorbeilleLocal({
      kind: cible.kind,
      id: cible.id,
      auteurId: utilisateurIdDepuisJeton(loadSessionTokens().accessToken),
    });
  }
  const corps: CorpsRequete<"CorbeilleRequest"> = {
    idempotence_cle: crypto.randomUUID(),
  };
  const chemin =
    cible.kind === "repertoire"
      ? `/repertoires/${cible.id}/corbeille`
      : `/documents/${cible.id}/corbeille`;
  const resultat = await appelerCorbeille(chemin, corps);
  if (resultat.ok) return resultat;
  if (resultat.message === "L'instance est injoignable.") {
    return mettreEnCorbeilleLocal({
      kind: cible.kind,
      id: cible.id,
      auteurId: utilisateurIdDepuisJeton(loadSessionTokens().accessToken),
    });
  }
  return resultat;
}

/** Restaure depuis la corbeille. */
export async function restaurerDeCorbeille(cible: CibleCorbeille): Promise<ResultatCorbeille> {
  if (estHorsLigne()) {
    return restaurerDeCorbeilleLocal(cible);
  }
  const corps: CorpsRequete<"CorbeilleRequest"> = {
    idempotence_cle: crypto.randomUUID(),
  };
  const chemin =
    cible.kind === "repertoire"
      ? `/repertoires/${cible.id}/restaurer`
      : `/documents/${cible.id}/restaurer`;
  const resultat = await appelerCorbeille(chemin, corps);
  if (resultat.ok) return resultat;
  if (resultat.message === "L'instance est injoignable.") {
    return restaurerDeCorbeilleLocal(cible);
  }
  return resultat;
}
