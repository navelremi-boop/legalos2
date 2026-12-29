import { composantesAffichees } from "@/agenda/fuseauParis";
import { titreFacture, type ElementDossier } from "@/dossiers/elementsChrono";
import { jourParisDeTexte } from "@/lib/jourParis";
import { getPowerSyncDatabase } from "@/sync/database";

const MAILS = "FROM messages WHERE dossier_id = ? AND etat_classement = 'classe'";
const DOCUMENTS = "FROM documents WHERE dossier_id = ? AND (supprime_le IS NULL OR supprime_le = '')";
const FACTURES = "FROM factures WHERE dossier_id = ?";
const AUDIENCES = "FROM agenda_elements WHERE dossier_id = ? AND type_element = 'audience'";
const A_FACTURER = "FROM diligences WHERE dossier_id = ? AND etat = 'libre' AND facturable = 1";

/** Mails classés, documents hors corbeille, factures et audiences du dossier. */
export async function lireElementsDossier(dossierId: string): Promise<ElementDossier[]> {
  const database = await getPowerSyncDatabase();
  const [mails, documents, factures, audiences] = await Promise.all([
    database.getAll<{ id: string; objet: string | null; date_entete: string | null; cree_le: string | null }>(
      `SELECT id, objet, date_entete, cree_le ${MAILS}`,
      [dossierId],
    ),
    database.getAll<{ id: string; nom: string | null; cree_le: string | null }>(`SELECT id, nom, cree_le ${DOCUMENTS}`, [dossierId]),
    database.getAll<{ id: string; numero: string | null; type: string | null; objet: string | null; date_emission: string | null }>(
      `SELECT id, numero, type, objet, date_emission ${FACTURES}`,
      [dossierId],
    ),
    database.getAll<{ id: string; titre: string; debut: string }>(`SELECT id, titre, debut ${AUDIENCES}`, [dossierId]),
  ]);
  return [
    ...mails.map((ligne): ElementDossier => ({
      type: "mail",
      id: ligne.id,
      titre: ligne.objet?.trim() || "(sans objet)",
      jour: jourParisDeTexte(ligne.date_entete) ?? jourParisDeTexte(ligne.cree_le),
    })),
    ...documents.map((ligne): ElementDossier => ({
      type: "piece",
      id: ligne.id,
      titre: ligne.nom?.trim() || "(document sans nom)",
      jour: jourParisDeTexte(ligne.cree_le),
    })),
    ...factures.map((ligne): ElementDossier => ({
      type: "facture",
      id: ligne.id,
      titre: titreFacture(ligne),
      jour: jourParisDeTexte(ligne.date_emission),
    })),
    ...audiences.map((ligne): ElementDossier => ({
      type: "audience",
      id: ligne.id,
      titre: ligne.titre,
      jour: composantesAffichees(ligne.debut)?.jour ?? null,
    })),
  ];
}

/** Nombre à montrer sur l'intercalaire ; absent : la lecture a échoué, et rien ne s'affiche. */
export type CompteursDossier = Partial<Record<"documents" | "mails" | "diligences" | "factures", number>>;

/** Chaque nombre se lit seul : une table illisible n'efface pas les autres. */
export async function compterElementsDossier(dossierId: string): Promise<CompteursDossier> {
  const compter = async (source: string): Promise<number | undefined> => {
    try {
      const database = await getPowerSyncDatabase();
      return (await database.getAll<{ n: number }>(`SELECT COUNT(*) AS n ${source}`, [dossierId]))[0]?.n;
    } catch {
      return undefined;
    }
  };
  const [documents, mails, diligences, factures] = await Promise.all([DOCUMENTS, MAILS, A_FACTURER, FACTURES].map(compter));
  return { documents, mails, diligences, factures };
}
