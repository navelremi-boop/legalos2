import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { openPath } from "@tauri-apps/plugin-opener";
import { apiUrl } from "@/lib/auth/client";
import { estFichierIgnorePourVersion } from "@/documents/filtreTemporaire";
import { reprendrePlusTard } from "@/documents/programmeRejeu";
import { documentNonRenvoye } from "@/documents/referencesDocuments";
import { jetonEtBase, renvoyerModification } from "@/documents/renvoyerDocument";
import { getPowerSyncDatabase } from "@/sync/database";

type LectureDocument = { url: string };

const ecoutes = new Map<string, UnlistenFn>();
const debounces = new Map<string, number>();

async function derniereVersion(documentId: string): Promise<{
  numero: number;
  nom: string;
}> {
  const database = await getPowerSyncDatabase();
  const docs = await database.getAll<{ nom: string }>(
    "SELECT nom FROM documents WHERE id = ? LIMIT 1",
    [documentId],
  );
  const nom = docs[0]?.nom ?? "document.bin";
  const rows = await database.getAll<{ numero: number }>(
    `SELECT numero FROM document_versions
     WHERE document_id = ? ORDER BY numero DESC LIMIT 1`,
    [documentId],
  );
  const premiere = rows[0];
  if (!premiere) {
    throw new Error("Aucune version locale");
  }
  return { numero: premiere.numero, nom };
}

function planifierRenvoi(documentId: string, chemin: string): void {
  const nom = chemin.replace(/^.*[/\\]/, "");
  if (estFichierIgnorePourVersion(nom)) return;
  const deja = debounces.get(documentId);
  if (deja !== undefined) window.clearTimeout(deja);
  debounces.set(
    documentId,
    window.setTimeout(() => {
      void (async () => {
        // Réseau coupé, session verrouillée, refus ou version d'origine inconnue : le document reste compté non envoyé.
        // Le rejeu le reprend, ou dit pourquoi il ne part pas.
        const reste = await renvoyerModification(documentId)
          .then(async (envoyee) => envoyee === null && (await documentNonRenvoye(documentId)) !== null)
          .catch(() => true);
        if (reste) reprendrePlusTard();
      })();
    }, 600),
  );
}

/**
 * Télécharge la dernière version dans le cache local (ou garde la copie locale si elle porte une modification pas
 * encore renvoyée), ouvre avec l'éditeur par défaut du système (`plugin-opener`, jamais un binaire codé en dur), et
 * surveille le fichier (`notify`) pour renvoyer une version.
 */
export async function ouvrirDocument(documentId: string): Promise<string> {
  const { numero, nom } = await derniereVersion(documentId);
  const { jeton, base } = await jetonEtBase();
  const lecture = await fetch(apiUrl(base, `/documents/${documentId}/versions/${String(numero)}`), {
    headers: { authorization: `Bearer ${jeton}` },
  });
  if (!lecture.ok) {
    throw new Error(`lecture version ${String(lecture.status)}`);
  }
  const { url } = (await lecture.json()) as LectureDocument;
  const chemin = await invoke<string>("telecharger_vers_cache", {
    documentId,
    nomFichier: nom,
    url,
  });
  const precedent = ecoutes.get(documentId);
  if (precedent) {
    precedent();
    ecoutes.delete(documentId);
  }
  await invoke("surveiller_cache_document", { documentId });
  const stop = await listen<{ document_id: string; chemin: string }>(
    "document-cache-modifie",
    (event) => {
      if (event.payload.document_id !== documentId) return;
      planifierRenvoi(documentId, event.payload.chemin || chemin);
    },
  );
  ecoutes.set(documentId, stop);
  // La copie locale a pu être gardée : sa modification part sans attendre un nouvel enregistrement.
  planifierRenvoi(documentId, chemin);

  try {
    await openPath(chemin);
  } catch {
    // Éditeur absent en CI / poste sans association : le cache et notify restent actifs.
  }
  return chemin;
}

export async function documentADivergence(documentId: string): Promise<boolean> {
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<{ parent_numero: number | null; n: number }>(
    `SELECT parent_numero, COUNT(*) AS n
     FROM document_versions
     WHERE document_id = ? AND parent_numero IS NOT NULL
     GROUP BY parent_numero
     HAVING COUNT(*) > 1`,
    [documentId],
  );
  return rows.length > 0;
}
