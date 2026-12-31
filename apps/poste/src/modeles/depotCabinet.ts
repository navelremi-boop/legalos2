import { invoke } from "@tauri-apps/api/core";
import type { Schema } from "@/api/contrat";
import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { loadInstanceUrl } from "@/lib/session/storage";
import { erreurDeDepot, marquerScelle, VersionRefusee } from "@/documents/referencesDocuments";
import { messageErreurHttp } from "@/messagerie/erreursHttp";
import type { GenreModele } from "@/modeles/fusionDocx";

/** Identifiants UUID du cache local des modèles (le cache n'accepte qu'un UUID). */
export const ID_CACHE_MODELE: Record<GenreModele, string> = {
  courrier: "00000000-0000-4000-8000-000000000001",
  convention: "00000000-0000-4000-8000-000000000002",
  acte: "00000000-0000-4000-8000-000000000003",
};

type DepotLien = { url: string; methode?: string; entetes?: Record<string, string> };
type Lecture = { url: string; empreinte: string };

export class DepotDiffere extends Error {
  constructor() {
    super("réseau indisponible");
    this.name = "DepotDiffere";
  }
}

async function session(): Promise<{ jeton: string; base: string }> {
  const jeton = await assurerJetonAcces();
  const base = loadInstanceUrl();
  if (!jeton || !base) throw new DepotDiffere();
  return { jeton, base };
}

async function lireReponse(reponse: Response): Promise<unknown> {
  const texte = await reponse.text();
  if (texte === "") return null;
  return JSON.parse(texte) as unknown;
}

function exigerLien(valeur: unknown): string {
  if (valeur !== null && typeof valeur === "object" && "url" in valeur) {
    const url = (valeur as { url?: unknown }).url;
    if (typeof url === "string" && url !== "") return url;
  }
  throw new Error("lien de dépôt absent");
}

export async function empreinteSha256(octets: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", octets);
  return [...new Uint8Array(digest)].map((octet) => octet.toString(16).padStart(2, "0")).join("");
}

async function deposer(url: string, octets: Uint8Array, entetes: Record<string, string> = {}): Promise<void> {
  try {
    await invoke("deposer_octets_url", {
      url,
      octets: Array.from(octets),
      entetes,
    });
  } catch (erreur) {
    if (erreur instanceof Error && /dépôt HTTP [45]/.test(erreur.message) && !/dépôt HTTP 5/.test(erreur.message)) {
      throw erreur;
    }
    throw new DepotDiffere();
  }
}

/** Envoie le modèle au cabinet. Échoue sans écrire si le réseau ou l'instance ne répond pas. */
export async function envoyerModele(genre: GenreModele, octets: Uint8Array): Promise<void> {
  const { jeton, base } = await session();
  const empreinte = await empreinteSha256(octets);
  let preparation: Response;
  try {
    preparation = await fetch(apiUrl(base, `/modeles-documents/${genre}`), {
      method: "PUT",
      headers: { authorization: `Bearer ${jeton}`, accept: "application/json" },
    });
  } catch {
    throw new DepotDiffere();
  }
  if (!preparation.ok) {
    if (preparation.status >= 500) throw new DepotDiffere();
    throw new Error("préparation du modèle refusée");
  }
  const lien = exigerLien(await lireReponse(preparation));
  await deposer(lien, octets);
  let sceau: Response;
  try {
    sceau = await fetch(apiUrl(base, `/modeles-documents/${genre}/sceller`), {
      method: "POST",
      headers: {
        authorization: `Bearer ${jeton}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        empreinte,
        idempotence_cle: `modele:${genre}:${empreinte}`,
      }),
    });
  } catch {
    throw new DepotDiffere();
  }
  if (!sceau.ok) {
    if (sceau.status >= 500) throw new DepotDiffere();
    throw new Error("scellement du modèle refusé");
  }
}

/** Copie distante, ou null si le cabinet n'a pas remplacé le modèle livré. */
export async function lireModeleDistant(genre: GenreModele): Promise<Uint8Array | null> {
  const { jeton, base } = await session();
  let lecture: Response;
  try {
    lecture = await fetch(apiUrl(base, `/modeles-documents/${genre}`), {
      headers: { authorization: `Bearer ${jeton}`, accept: "application/json" },
    });
  } catch {
    throw new DepotDiffere();
  }
  if (lecture.status === 404) return null;
  if (!lecture.ok) {
    if (lecture.status >= 500) throw new DepotDiffere();
    throw new Error("lecture du modèle refusée");
  }
  const corps = (await lireReponse(lecture)) as Lecture;
  const url = exigerLien(corps);
  try {
    const documentId = ID_CACHE_MODELE[genre];
    await invoke<string>("telecharger_vers_cache", {
      documentId,
      nomFichier: `${genre}.docx`,
      url,
    });
    const octets = await invoke<number[]>("lire_octets_cache", { documentId });
    return Uint8Array.from(octets);
  } catch {
    throw new DepotDiffere();
  }
}

export type LienDepotDocument = {
  url: string;
  entetes: Record<string, string>;
  /** `false` si l'instance a déjà le contenu de la version 1 (409) : elle n'attend que le scellement, ou l'a fait. */
  depotRequis: boolean;
};

export const ETAPE_CREATION = "création du document";
const DELAI_PREPARATION_MS = 20_000;
/** L'instance relit le fichier et en extrait le texte avant de répondre. */
const DELAI_SCELLEMENT_MS = 120_000;

/** Coupure, délai dépassé ou réponse passagère : `DepotDiffere`. Refus que l'instance répétera : `VersionRefusee`. */
async function appelerInstance(etape: string, chemin: string, corps: object, delaiMs: number): Promise<Response> {
  const { jeton, base } = await session();
  let reponse: Response;
  try {
    reponse = await fetch(apiUrl(base, chemin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${jeton}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(corps),
      signal: AbortSignal.timeout(delaiMs),
    });
  } catch {
    throw new DepotDiffere();
  }
  if (reponse.ok) return reponse;
  const json = await lireReponse(reponse).catch(() => null);
  const refus = new VersionRefusee(etape, reponse.status, messageErreurHttp(reponse.status, json));
  if (refus.definitive) throw refus;
  throw new DepotDiffere();
}

/** Le corps d'une réponse coupée en route ne se lit pas : l'issue est inconnue, à reprendre. */
async function corpsRecu(reponse: Response): Promise<unknown> {
  try {
    return await lireReponse(reponse);
  } catch {
    throw new DepotDiffere();
  }
}

/** Crée le document et rend l'URL où déposer sa version 1. */
export async function preparerDocumentVersement(
  documentId: string,
  dossierId: string,
  nom: string,
  repertoireId: string | null,
): Promise<LienDepotDocument> {
  let preparation: Response;
  try {
    preparation = await appelerInstance(
      ETAPE_CREATION,
      "/documents",
      {
        id: documentId,
        dossier_id: dossierId,
        nom,
        idempotence_cle: `fusion:${documentId}`,
        repertoire_id: repertoireId,
      },
      DELAI_PREPARATION_MS,
    );
  } catch (erreur) {
    if (erreur instanceof VersionRefusee && erreur.statut === 409) {
      return { url: "", entetes: {}, depotRequis: false };
    }
    throw erreur;
  }
  const depot = (await corpsRecu(preparation)) as DepotLien;
  return { url: exigerLien(depot), entetes: depot.entetes ?? {}, depotRequis: true };
}

/** Dépose le fichier du cache, s'il a encore cette empreinte. Ses octets ne passent pas par l'interface. */
export async function deposerDocumentCache(
  documentId: string,
  empreinte: string,
  lien: { url: string; entetes: Record<string, string> },
): Promise<void> {
  try {
    await invoke("deposer_document_cache", {
      documentId,
      empreinte,
      url: lien.url,
      entetes: lien.entetes,
    });
  } catch (erreur) {
    throw erreurDeDepot(erreur);
  }
}

/**
 * Scelle la version 1. Si elle l'est déjà, l'instance rend celle qu'elle a, sans regarder `empreinte` : c'est cette
 * réponse qui fait référence, pour qu'un fichier modifié depuis reste à renvoyer.
 */
export async function scellerDocumentVersion(documentId: string, empreinte: string): Promise<void> {
  const sceau = await appelerInstance(
    "scellement",
    `/documents/${documentId}/versions/1/sceller`,
    { empreinte, idempotence_cle: `fusion:${documentId}:sceau` },
    DELAI_SCELLEMENT_MS,
  );
  const scellee = (await corpsRecu(sceau)) as Schema<"VersionScellee">;
  await marquerScelle(documentId, scellee.empreinte, scellee.numero);
}
