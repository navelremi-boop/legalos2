import { invoke } from "@tauri-apps/api/core";
import { estFichierIgnorePourVersion } from "@/documents/filtreTemporaire";
import { unParDocument } from "@/documents/fileParDocument";
import {
  documentNonRenvoye,
  erreurDeDepot,
  marquerScelle,
  noterEnvoi,
  VersionRefusee,
} from "@/documents/referencesDocuments";
import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { loadInstanceUrl } from "@/lib/session/storage";
import { messageErreurHttp } from "@/messagerie/erreursHttp";

/** Envoi à l'instance du contenu local d'un document, comme nouvelle version. */

type DepotVersion = {
  document_id: string;
  numero: number;
  methode: string;
  url: string;
  entetes: Record<string, string>;
};

type VersionScellee = {
  document_id: string;
  numero: number;
  empreinte: string;
  taille: number;
  parent_numero: number | null;
  divergence: boolean;
};

const DELAI_PREPARATION_MS = 20_000;
/** L'instance relit le fichier et en extrait le texte avant de répondre. */
const DELAI_SCELLEMENT_MS = 120_000;
const EMPREINTE_VIDE = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export async function jetonEtBase(): Promise<{ jeton: string; base: string }> {
  const jeton = await assurerJetonAcces();
  const base = loadInstanceUrl();
  if (!jeton || !base) {
    throw new Error("Session absente");
  }
  return { jeton, base };
}

export async function cheminCacheDocument(documentId: string): Promise<string | null> {
  try {
    return await invoke<string | null>("chemin_cache_document", { documentId });
  } catch {
    return null;
  }
}

/** Envoie le contenu du cache comme version issue de `baseNumero`. `null` : l'instance l'a déjà, ou rien à envoyer. */
export function renvoyerVersionDepuisCache(
  documentId: string,
  baseNumero: number,
): Promise<VersionScellee | null> {
  return unParDocument(documentId, () => envoyerVersion(documentId, baseNumero));
}

/**
 * Envoie la modification locale d'un document, s'il y en a une. La version de départ est celle dont le fichier est
 * issu, tenue par le Rust, jamais la dernière connue : une divergence doit se voir.
 */
export function renvoyerModification(documentId: string): Promise<VersionScellee | null> {
  return unParDocument(documentId, async () => {
    const attente = await documentNonRenvoye(documentId);
    if (attente === null || attente.base_numero === null) return null;
    return envoyerVersion(documentId, attente.base_numero);
  });
}

async function appelerInstance(etape: string, chemin: string, corps: object, delaiMs: number): Promise<unknown> {
  const { jeton, base } = await jetonEtBase();
  const reponse = await fetch(apiUrl(base, chemin), {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify(corps),
    signal: AbortSignal.timeout(delaiMs),
  });
  if (!reponse.ok) {
    const json: unknown = await reponse.json().catch(() => null);
    throw new VersionRefusee(etape, reponse.status, messageErreurHttp(reponse.status, json));
  }
  return reponse.json();
}

async function sceller(documentId: string, numero: number, empreinte: string): Promise<VersionScellee> {
  const resultat = (await appelerInstance(
    "scellement",
    `/documents/${documentId}/versions/${String(numero)}/sceller`,
    { empreinte, idempotence_cle: `${documentId}:v${String(numero)}:${empreinte.slice(0, 12)}` },
    DELAI_SCELLEMENT_MS,
  )) as VersionScellee;
  await marquerScelle(documentId, resultat.empreinte, resultat.numero);
  return resultat;
}

/**
 * Un envoi précédent s'est arrêté avant la réponse au scellement : la même version est redemandée, l'instance la rend si
 * elle l'a scellée. `null` : son contenu n'est jamais arrivé, une nouvelle version est à préparer.
 */
async function reprendreEnvoi(
  documentId: string,
  envoi: { numero: number; empreinte: string },
): Promise<VersionScellee | null> {
  try {
    return await sceller(documentId, envoi.numero, envoi.empreinte);
  } catch (erreur) {
    if (erreur instanceof VersionRefusee && erreur.statut === 400) return null;
    throw erreur;
  }
}

async function envoyerVersion(documentId: string, baseNumero: number): Promise<VersionScellee | null> {
  const attente = await documentNonRenvoye(documentId);
  if (attente === null) return null;
  const chemin = await cheminCacheDocument(documentId);
  if (!chemin) return null;
  const nom = chemin.replace(/^.*[/\\]/, "");
  if (estFichierIgnorePourVersion(nom)) return null;

  let numeroDeBase = baseNumero;
  if (attente.envoi !== null) {
    const reprise = await reprendreEnvoi(documentId, attente.envoi);
    if (reprise !== null) {
      // Le fichier a pu être modifié depuis : la suite part de la version qui vient d'être confirmée.
      if ((await documentNonRenvoye(documentId)) === null) return reprise;
      numeroDeBase = reprise.numero;
    }
  }

  const empreinte = await invoke<string>("empreinte_document_cache", { documentId });
  if (empreinte === EMPREINTE_VIDE) return null;
  const depot = (await appelerInstance(
    "préparation version",
    `/documents/${documentId}/versions`,
    { base_numero: numeroDeBase },
    DELAI_PREPARATION_MS,
  )) as DepotVersion;
  await noterEnvoi(documentId, empreinte, depot.numero);
  try {
    await invoke("deposer_document_cache", { documentId, empreinte, url: depot.url, entetes: depot.entetes });
  } catch (erreur) {
    throw erreurDeDepot(erreur);
  }
  return sceller(documentId, depot.numero, empreinte);
}
