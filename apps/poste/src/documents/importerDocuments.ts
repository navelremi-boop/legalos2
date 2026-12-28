import { invoke } from "@tauri-apps/api/core";
import {
  nomLibreAvecSuffixe,
  type DocumentClasseur,
  type RepertoireClasseur,
} from "@/documents/classeurLogique";
import { creerSousChemise } from "@/documents/ecrireRepertoire";
import {
  composerMessageBilan,
  documentAVenir,
  verserLot,
  type BilanImport,
  type EchecImport,
  type FichierAImporter,
  type FichierRange,
} from "@/documents/importerLot";
import { mettreEnAttente } from "@/documents/versement";
import { apiUrl } from "@/lib/auth/client";
import { codeErreur } from "@/lib/session/commandes";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { loadInstanceUrl } from "@/lib/session/storage";
import { formatTaille } from "@/messagerie/piecesRedaction";

/** Sélecteur HTML (`<input type=file>`) : objet File, sans chemin OS. */
export async function fichiersDepuisInput(liste: readonly File[]): Promise<FichierAImporter[]> {
  const fichiers: FichierAImporter[] = [];
  for (const file of liste) {
    const buffer = await file.arrayBuffer();
    fichiers.push({ nom: file.name, octets: new Uint8Array(buffer) });
  }
  return fichiers;
}

/** Métadonnées d'un dépôt OS (événement Rust `depot-pret`) — jamais de chemin absolu. */
export type MetaNoeudDepot = {
  nom: string;
  relatif: string;
  est_dossier: boolean;
  taille: number | null;
};

export type BilanImportArbre = BilanImport & {
  repertoiresCrees: number;
};

/** Issue d'un fichier du dépôt dans le cache (`import_depot.rs`). */
type ResultatFichierDepot = {
  document_id: string;
  range: { empreinte: string; chemin_cache: string } | null;
  erreur: string | null;
};

/** Limite par défaut alignée sur l'API (100 Mio) si `/cabinets/me` n'expose pas encore le champ. */
export const TAILLE_MAX_DOCUMENT_DEFAUT = 104_857_600;

/**
 * Lit la limite instance (`document_taille_max_octets` sur `/cabinets/me`) et la pousse à Rust.
 * Si le champ est absent du contrat généré / de la réponse, conserve la valeur par défaut.
 */
export async function synchroniserLimiteTailleDocument(): Promise<number> {
  let limite = TAILLE_MAX_DOCUMENT_DEFAUT;
  try {
    const jeton = await assurerJetonAcces();
    const base = loadInstanceUrl();
    if (jeton !== null && base !== null && base.trim() !== "") {
      const reponse = await fetch(apiUrl(base, "/cabinets/me"), {
        headers: { authorization: `Bearer ${jeton}`, accept: "application/json" },
      });
      if (reponse.ok) {
        const corps = (await reponse.json()) as { document_taille_max_octets?: unknown };
        if (
          typeof corps.document_taille_max_octets === "number" &&
          Number.isFinite(corps.document_taille_max_octets) &&
          corps.document_taille_max_octets > 0
        ) {
          limite = Math.floor(corps.document_taille_max_octets);
        }
      }
    }
  } catch {
    /* hors ligne : défaut */
  }
  try {
    await invoke("fixer_limite_taille_document", { tailleMaxOctets: limite });
  } catch {
    /* hors shell Tauri (tests web) */
  }
  return limite;
}

function messageDepasseLimite(nom: string, limite: number): string {
  return `« ${nom} » dépasse la limite de l'instance (${formatTaille(limite)}).`;
}

async function abandonnerDepot(identifiant: string): Promise<void> {
  try {
    await invoke("abandonner_depot", { identifiant });
  } catch {
    /* déjà consommé, ou hors de l'app */
  }
}

/**
 * Import depuis un dépôt OS (identifiant Tauri) : crée les sous-chemises, puis `importer_depot` copie tous les fichiers
 * dans le cache hors IPC. Ils sont tous mis en attente avant le premier envoi.
 */
export async function importerDepuisDepot(params: {
  identifiant: string;
  noeuds: readonly MetaNoeudDepot[];
  dossierId: string;
  parentId: string | null;
  repertoires: readonly RepertoireClasseur[];
  documents: readonly DocumentClasseur[];
  stock?: Storage;
  tailleMaxOctets?: number;
}): Promise<BilanImportArbre> {
  const { identifiant, dossierId, parentId, stock = localStorage } = params;
  const limite = params.tailleMaxOctets ?? (await synchroniserLimiteTailleDocument());
  const parRelatif = new Map<string, string | null>([["", parentId]]);
  const repertoires: RepertoireClasseur[] = params.repertoires.map((r) => ({ ...r }));
  const documents: DocumentClasseur[] = params.documents.map((d) => ({ ...d }));
  const echecs: EchecImport[] = [];
  let repertoiresCrees = 0;

  const parentDe = (relatif: string): string | null => {
    const segments = relatif.split("/").filter((s) => s !== "");
    const cle = segments.slice(0, -1).join("/");
    return parRelatif.has(cle) ? (parRelatif.get(cle) ?? null) : parentId;
  };
  const bilan = (reussis: BilanImport["reussis"]): BilanImportArbre => {
    const pluriel = repertoiresCrees > 1 ? "s" : "";
    const prefixe =
      repertoiresCrees > 0 ? `${String(repertoiresCrees)} sous-chemise${pluriel} créée${pluriel}. ` : "";
    return {
      reussis,
      echecs,
      message: `${prefixe}${composerMessageBilan(reussis, echecs, parentId, repertoires)}`,
      repertoiresCrees,
    };
  };

  for (const noeud of params.noeuds) {
    if (!noeud.est_dossier || noeud.relatif.split("/").every((s) => s === "")) continue;
    const creation = await creerSousChemise({ dossierId, parentId: parentDe(noeud.relatif), nom: noeud.nom });
    if (!creation.ok) {
      await abandonnerDepot(identifiant);
      echecs.push({
        nom: noeud.nom,
        message: `La sous-chemise « ${noeud.nom} » n'a pas pu être créée, aucun fichier n'a été importé. ${creation.message}`,
      });
      return bilan([]);
    }
    parRelatif.set(noeud.relatif, creation.id);
    repertoires.push({
      id: creation.id,
      parent_id: creation.parent_id,
      nom: creation.nom,
      ordre: creation.ordre,
      revision: creation.revision,
      cree_le: new Date().toISOString(),
      supprime_le: null,
      supprime_par: null,
      parent_avant: null,
    });
    repertoiresCrees += 1;
  }

  const prevus: (FichierRange & { relatif: string; repertoireId: string | null })[] = [];
  for (const noeud of params.noeuds) {
    if (noeud.est_dossier) continue;
    const taille = noeud.taille ?? 0;
    if (taille === 0) {
      echecs.push({ nom: noeud.nom, message: `« ${noeud.nom} » est vide.` });
      continue;
    }
    if (taille > limite) {
      echecs.push({ nom: noeud.nom, message: messageDepasseLimite(noeud.nom, limite) });
      continue;
    }
    const repertoireId = parentDe(noeud.relatif);
    const nom = nomLibreAvecSuffixe(noeud.nom, repertoireId, { repertoires, documents });
    const documentId = crypto.randomUUID();
    prevus.push({ documentId, nom, relatif: noeud.relatif, repertoireId });
    documents.push(documentAVenir(documentId, repertoireId, nom, taille));
  }
  if (prevus.length === 0) {
    await abandonnerDepot(identifiant);
    return bilan([]);
  }

  let resultats: ResultatFichierDepot[];
  try {
    resultats = await invoke<ResultatFichierDepot[]>("importer_depot", {
      identifiant,
      plans: prevus.map((p) => ({ relatif: p.relatif, document_id: p.documentId, nom_fichier: p.nom })),
      tailleMaxOctets: limite,
    });
  } catch (erreur) {
    await abandonnerDepot(identifiant);
    const cause = codeErreur(erreur);
    echecs.push({ nom: "dépôt", message: cause === "" ? "Import du dépôt impossible." : cause });
    return bilan([]);
  }

  const ranges: FichierRange[] = [];
  for (const { documentId, nom, repertoireId } of prevus) {
    const resultat = resultats.find((r) => r.document_id === documentId);
    if (!resultat?.range) {
      echecs.push({ nom, message: resultat?.erreur ?? `Impossible d'enregistrer « ${nom} » sur ce poste.` });
      continue;
    }
    const { empreinte, chemin_cache: chemin } = resultat.range;
    mettreEnAttente({ documentId, dossierId, nom, empreinte, chemin, repertoireId }, stock);
    ranges.push({ documentId, nom });
  }
  const verses = await verserLot(ranges, stock);
  echecs.push(...verses.echecs);
  return bilan(verses.reussis);
}
