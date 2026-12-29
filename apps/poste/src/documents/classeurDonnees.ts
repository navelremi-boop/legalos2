import { getPowerSyncDatabase } from "@/sync/database";
import {
  texteOuNull,
  type AuteurLocal,
  type DocumentClasseur,
  type JeuClasseur,
  type RepertoireClasseur,
  type VersionDocumentClasseur,
} from "@/documents/classeurLogique";

export * from "@/documents/classeurLogique";

type RepertoireRow = {
  id: string;
  parent_id: string | null;
  nom: string;
  ordre: number | null;
  revision: number | null;
  cree_le: string;
  supprime_le: string | null;
  supprime_par: string | null;
  parent_avant: string | null;
};

type DocumentRow = {
  id: string;
  nom: string;
  repertoire_id: string | null;
  cree_le: string;
  revision: number | null;
  supprime_le: string | null;
  supprime_par: string | null;
  parent_avant: string | null;
  taille: number | null;
  modifie_le: string | null;
  auteur_id: string | null;
  divergent: number | null;
};

/** Charge le classeur d'un dossier depuis PowerSync. */
export async function chargerClasseur(dossierId: string): Promise<JeuClasseur> {
  const database = await getPowerSyncDatabase();
  const reps = await database.getAll<RepertoireRow>(
    `SELECT id, parent_id, nom, ordre, revision, cree_le,
            supprime_le, supprime_par, parent_avant
     FROM repertoires
     WHERE dossier_id = ?
     ORDER BY ordre, nom COLLATE NOCASE`,
    [dossierId],
  );
  // Métadonnées de version : une seule sous-requête corrélée (row) + COUNT.
  // Les 4 sous-requêtes d'origine coûtaient trop cher à 2 000 documents.
  const docs = await database.getAll<DocumentRow>(
    `SELECT d.id, d.nom, d.repertoire_id, d.cree_le, d.revision,
            d.supprime_le, d.supprime_par, d.parent_avant,
            (
              SELECT v.taille FROM document_versions v
              WHERE v.document_id = d.id
              ORDER BY v.numero DESC LIMIT 1
            ) AS taille,
            (
              SELECT v.cree_le FROM document_versions v
              WHERE v.document_id = d.id
              ORDER BY v.numero DESC LIMIT 1
            ) AS modifie_le,
            (
              SELECT v.auteur_id FROM document_versions v
              WHERE v.document_id = d.id
              ORDER BY v.numero DESC LIMIT 1
            ) AS auteur_id,
            (
              SELECT COUNT(v.parent_numero) > COUNT(DISTINCT v.parent_numero)
              FROM document_versions v WHERE v.document_id = d.id
            ) AS divergent
     FROM documents d
     WHERE d.dossier_id = ?
     ORDER BY d.nom COLLATE NOCASE`,
    [dossierId],
  );
  const auteursRows = await database.getAll<AuteurLocal>(`SELECT id, prenom, nom FROM utilisateurs`);
  const auteurs = new Map<string, AuteurLocal>();
  for (const a of auteursRows) {
    auteurs.set(a.id, a);
  }
  return {
    repertoires: reps.map(
      (r): RepertoireClasseur => ({
        id: r.id,
        parent_id: texteOuNull(r.parent_id),
        nom: r.nom,
        ordre: r.ordre ?? 0,
        revision: r.revision ?? 1,
        cree_le: r.cree_le,
        supprime_le: texteOuNull(r.supprime_le),
        supprime_par: texteOuNull(r.supprime_par),
        parent_avant: texteOuNull(r.parent_avant),
      }),
    ),
    documents: docs.map(
      (d): DocumentClasseur => ({
        id: d.id,
        nom: d.nom,
        repertoire_id: texteOuNull(d.repertoire_id),
        cree_le: d.cree_le,
        revision: d.revision ?? 1,
        supprime_le: texteOuNull(d.supprime_le),
        supprime_par: texteOuNull(d.supprime_par),
        parent_avant: texteOuNull(d.parent_avant),
        taille: d.taille,
        modifie_le: texteOuNull(d.modifie_le),
        auteur_id: texteOuNull(d.auteur_id),
        divergent: d.divergent === 1,
      }),
    ),
    auteurs,
  };
}

/** Versions d'un document, de la plus récente à la plus ancienne. */
export async function chargerVersionsDocument(documentId: string): Promise<VersionDocumentClasseur[]> {
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<VersionDocumentClasseur>(
    `SELECT numero, taille, auteur_id, cree_le
     FROM document_versions
     WHERE document_id = ?
     ORDER BY numero DESC`,
    [documentId],
  );
  return rows.map((v) => ({
    ...v,
    auteur_id: texteOuNull(v.auteur_id),
  }));
}
