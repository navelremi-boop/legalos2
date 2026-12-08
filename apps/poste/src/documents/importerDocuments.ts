import { invoke } from "@tauri-apps/api/core";
import {
  nomLibreAvecSuffixe,
  type DocumentClasseur,
  type RepertoireClasseur,
} from "@/documents/classeurLogique";
import { memoriserAttente } from "@/modeles/attenteDepot";
import { DepotDiffere, empreinteSha256, verserDocument } from "@/modeles/depotCabinet";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { loadInstanceUrl } from "@/lib/session/storage";

export type FichierAImporter = {
  nom: string;
  octets: Uint8Array;
};

export type ResultatImport =
  | { ok: true; documentId: string; nom: string; enAttente: boolean }
  | { ok: false; message: string };

export type ResultatImportOk = Extract<ResultatImport, { ok: true }>;

export type BilanImport = {
  reussis: ResultatImportOk[];
  echecs: { nom: string; message: string }[];
  message: string;
};

function sessionDisponible(): boolean {
  const base = loadInstanceUrl();
  return base !== null && base.trim() !== "";
}

/**
 * Importe un fichier : crée le document, dépose les octets (hors webview) et scelle la version 1.
 * Hors ligne sans jeton/instance : message clair. Coupure après écriture cache : file
 * `attenteDepot` existante (fusion), avec `repertoireId`.
 */
export async function importerUnFichier(params: {
  dossierId: string;
  repertoireId: string | null;
  fichier: FichierAImporter;
  repertoires: readonly RepertoireClasseur[];
  documents: readonly DocumentClasseur[];
  stock?: Storage;
}): Promise<ResultatImport> {
  const stock = params.stock ?? localStorage;
  const nomFichier = params.fichier.nom.replace(/^.*[/\\]/, "").trim();
  if (nomFichier === "") {
    return { ok: false, message: "Nom de fichier invalide." };
  }
  const nom = nomLibreAvecSuffixe(nomFichier, params.repertoireId, {
    repertoires: params.repertoires,
    documents: params.documents,
  });
  const octets = params.fichier.octets;
  if (octets.length === 0) {
    return { ok: false, message: `« ${nomFichier} » est vide.` };
  }

  if (!sessionDisponible()) {
    return {
      ok: false,
      message: "Import indisponible hors ligne : reconnectez-vous à l'instance.",
    };
  }
  const jeton = await assurerJetonAcces();
  if (jeton === null) {
    return {
      ok: false,
      message: "Import indisponible hors ligne : la session a expiré. Reconnectez-vous.",
    };
  }

  const documentId = crypto.randomUUID();
  const empreinte = await empreinteSha256(octets);
  let chemin: string;
  try {
    chemin = await invoke<string>("ecrire_cache_document", {
      documentId,
      nomFichier: nom,
      octets: Array.from(octets),
    });
  } catch {
    return { ok: false, message: `Impossible d'enregistrer « ${nom} » sur ce poste.` };
  }

  try {
    await verserDocument(
      documentId,
      params.dossierId,
      nom,
      octets,
      empreinte,
      params.repertoireId,
      `import:${documentId}`,
    );
    return { ok: true, documentId, nom, enAttente: false };
  } catch (erreur) {
    if (erreur instanceof DepotDiffere) {
      memoriserAttente(stock, {
        documentId,
        dossierId: params.dossierId,
        nom,
        empreinte,
        chemin,
        repertoireId: params.repertoireId,
      });
      return { ok: true, documentId, nom, enAttente: true };
    }
    const message = erreur instanceof Error ? erreur.message : "Import refusé.";
    return { ok: false, message };
  }
}

export async function importerPlusieursFichiers(params: {
  dossierId: string;
  repertoireId: string | null;
  fichiers: readonly FichierAImporter[];
  repertoires: readonly RepertoireClasseur[];
  documents: readonly DocumentClasseur[];
}): Promise<BilanImport> {
  const reussis: ResultatImportOk[] = [];
  const echecs: { nom: string; message: string }[] = [];
  const documentsLocaux = [...params.documents];
  for (const fichier of params.fichiers) {
    const resultat = await importerUnFichier({
      dossierId: params.dossierId,
      repertoireId: params.repertoireId,
      fichier,
      repertoires: params.repertoires,
      documents: documentsLocaux,
    });
    if (resultat.ok) {
      reussis.push(resultat);
      documentsLocaux.push({
        id: resultat.documentId,
        nom: resultat.nom,
        repertoire_id: params.repertoireId,
        cree_le: new Date().toISOString(),
        revision: 1,
        supprime_le: null,
        supprime_par: null,
        parent_avant: null,
        taille: fichier.octets.length,
        modifie_le: null,
        auteur_id: null,
        versions_count: 0,
      });
    } else {
      echecs.push({ nom: fichier.nom.replace(/^.*[/\\]/, ""), message: resultat.message });
    }
  }
  const message = composerMessageBilan(reussis, echecs, params.repertoireId, params.repertoires);
  return { reussis, echecs, message };
}

function composerMessageBilan(
  reussis: readonly ResultatImportOk[],
  echecs: readonly { nom: string; message: string }[],
  repertoireId: string | null,
  repertoires: readonly RepertoireClasseur[],
): string {
  const lieu =
    repertoireId === null
      ? "Documents"
      : (repertoires.find((r) => r.id === repertoireId)?.nom ?? "Documents");
  const parties: string[] = [];
  if (reussis.length > 0) {
    const attente = reussis.filter((r) => r.enAttente).length;
    const scelles = reussis.length - attente;
    if (scelles > 0) {
      parties.push(
        `${String(scelles)} fichier${scelles > 1 ? "s" : ""} importé${scelles > 1 ? "s" : ""} dans « ${lieu} », version 1 scellée.`,
      );
    }
    if (attente > 0) {
      parties.push(
        `${String(attente)} fichier${attente > 1 ? "s" : ""} en attente d'envoi (reprise à la reconnexion).`,
      );
    }
  }
  if (echecs.length === 1) {
    const premier = echecs[0];
    if (premier !== undefined) parties.push(premier.message);
  } else if (echecs.length > 1) {
    parties.push(`${String(echecs.length)} fichiers n'ont pas pu être importés.`);
  }
  return parties.join(" ") || "Aucun fichier importé.";
}

/** Lit un chemin OS côté Rust ; la webview ne construit jamais l'URL de dépôt avec ce chemin. */
export async function lireFichierDepuisChemin(chemin: string): Promise<FichierAImporter | null> {
  try {
    const lu = await invoke<{ nom: string; octets: number[] }>("lire_octets_chemin", { chemin });
    return { nom: lu.nom, octets: Uint8Array.from(lu.octets) };
  } catch {
    return null;
  }
}

export async function lireFichiersDepuisChemins(chemins: readonly string[]): Promise<{
  fichiers: FichierAImporter[];
  ignores: string[];
}> {
  const fichiers: FichierAImporter[] = [];
  const ignores: string[] = [];
  for (const chemin of chemins) {
    const lu = await lireFichierDepuisChemin(chemin);
    if (lu === null) {
      ignores.push(chemin.replace(/^.*[/\\]/, "") || chemin);
      continue;
    }
    fichiers.push(lu);
  }
  return { fichiers, ignores };
}

export async function fichiersDepuisInput(liste: FileList | File[]): Promise<FichierAImporter[]> {
  const fichiers: FichierAImporter[] = [];
  const items = Array.from(liste);
  for (const file of items) {
    const buffer = await file.arrayBuffer();
    fichiers.push({ nom: file.name, octets: new Uint8Array(buffer) });
  }
  return fichiers;
}
