import { invoke } from "@tauri-apps/api/core";
import {
  nomLibreAvecSuffixe,
  type DocumentClasseur,
  type RepertoireClasseur,
} from "@/documents/classeurLogique";
import { mettreEnAttente, verserEnAttente } from "@/documents/versement";
import { empreinteSha256 } from "@/modeles/depotCabinet";

/**
 * Import de fichiers dans un dossier, en deux temps : tous sont rangés dans le cache et mis en attente, puis versés un
 * par un. Rien n'exige la session ni la base dans le premier temps : un verrou ou une déconnexion en cours d'import
 * laisse chaque fichier sur le poste, compté, et le rejeu l'envoie.
 */

export type FichierAImporter = {
  nom: string;
  octets: Uint8Array;
};

export type ResultatImportOk = { ok: true; documentId: string; nom: string; enAttente: boolean };
export type EchecImport = { nom: string; message: string };

export type BilanImport = {
  reussis: ResultatImportOk[];
  echecs: EchecImport[];
  message: string;
};

export type FichierRange = { documentId: string; nom: string };

/** Verse des documents déjà en attente. Une coupure les laisse en attente ; un refus porte sa cause. */
export async function verserLot(
  ranges: readonly FichierRange[],
  stock: Storage = localStorage,
): Promise<{ reussis: ResultatImportOk[]; echecs: EchecImport[] }> {
  const reussis: ResultatImportOk[] = [];
  const echecs: EchecImport[] = [];
  for (const { documentId, nom } of ranges) {
    const issue = await verserEnAttente(documentId, stock);
    if (issue.etat === "refuse") {
      echecs.push({ nom, message: `« ${nom} » reste sur ce poste, l'instance l'a refusé : ${issue.cause}` });
    } else {
      reussis.push({ ok: true, documentId, nom, enAttente: issue.etat === "differe" });
    }
  }
  return { reussis, echecs };
}

export async function importerPlusieursFichiers(params: {
  dossierId: string;
  repertoireId: string | null;
  fichiers: readonly FichierAImporter[];
  repertoires: readonly RepertoireClasseur[];
  documents: readonly DocumentClasseur[];
  stock?: Storage;
}): Promise<BilanImport> {
  const { dossierId, repertoireId, repertoires, stock = localStorage } = params;
  const documents = [...params.documents];
  const ranges: FichierRange[] = [];
  const echecs: EchecImport[] = [];
  for (const { nom: brut, octets } of params.fichiers) {
    const nomFichier = brut.replace(/^.*[/\\]/, "").trim();
    if (nomFichier === "") {
      echecs.push({ nom: brut, message: "Nom de fichier invalide." });
      continue;
    }
    if (octets.length === 0) {
      echecs.push({ nom: nomFichier, message: `« ${nomFichier} » est vide.` });
      continue;
    }
    const nom = nomLibreAvecSuffixe(nomFichier, repertoireId, { repertoires, documents });
    const documentId = crypto.randomUUID();
    try {
      const empreinte = await empreinteSha256(octets);
      const chemin = await invoke<string>("ecrire_cache_document", {
        documentId,
        nomFichier: nom,
        octets: Array.from(octets),
      });
      mettreEnAttente({ documentId, dossierId, nom, empreinte, chemin, repertoireId }, stock);
    } catch {
      echecs.push({ nom, message: `Impossible d'enregistrer « ${nom} » sur ce poste.` });
      continue;
    }
    ranges.push({ documentId, nom });
    documents.push(documentAVenir(documentId, repertoireId, nom, octets.length));
  }
  const verses = await verserLot(ranges, stock);
  echecs.push(...verses.echecs);
  return {
    reussis: verses.reussis,
    echecs,
    message: composerMessageBilan(verses.reussis, echecs, repertoireId, repertoires),
  };
}

/** Le document tel que le classeur le montrera : il réserve son nom pour les fichiers suivants. */
export function documentAVenir(
  id: string,
  repertoireId: string | null,
  nom: string,
  taille: number,
): DocumentClasseur {
  return {
    id,
    nom,
    repertoire_id: repertoireId,
    cree_le: new Date().toISOString(),
    revision: 1,
    supprime_le: null,
    supprime_par: null,
    parent_avant: null,
    taille,
    modifie_le: null,
    auteur_id: null,
    versions_count: 0,
  };
}

export function composerMessageBilan(
  reussis: readonly ResultatImportOk[],
  echecs: readonly EchecImport[],
  repertoireId: string | null,
  repertoires: readonly RepertoireClasseur[],
): string {
  const lieu =
    repertoireId === null
      ? "Documents"
      : (repertoires.find((r) => r.id === repertoireId)?.nom ?? "Documents");
  const parties: string[] = [];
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
  const premier = echecs[0];
  if (echecs.length === 1 && premier !== undefined) parties.push(premier.message);
  else if (echecs.length > 1) {
    const noms = echecs.map((echec) => `« ${echec.nom} »`).join(", ");
    parties.push(`${String(echecs.length)} fichiers n'ont pas pu être importés : ${noms}.`);
  }
  return parties.join(" ") || "Aucun fichier importé.";
}
