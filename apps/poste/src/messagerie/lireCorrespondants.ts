import { correspondantsDuDossier, type Correspondant } from "@/messagerie/correspondants";
import { getPowerSyncDatabase } from "@/sync/database";

export async function lireCorrespondants(dossierId: string): Promise<Correspondant[]> {
  const database = await getPowerSyncDatabase();
  const [parties, intervenants, adresses] = await Promise.all([
    database.getAll<{ role: string; nom: string; contact_id: string | null }>(
      "SELECT role, nom, contact_id FROM parties WHERE dossier_id = ? ORDER BY cree_le, id",
      [dossierId],
    ),
    database.getAll<{
      id: string;
      contact_id: string;
      rattache_a: string | null;
      code: string;
      libelle: string;
      prenoms: string | null;
      nom: string;
      accord: string | null;
    }>(
      `SELECT i.id, i.contact_id, i.rattache_a, q.code, q.libelle, c.prenoms, c.nom, c.accord
       FROM dossier_intervenants i
       JOIN qualites q ON q.id = i.qualite_id
       JOIN contacts c ON c.id = i.contact_id
       WHERE i.dossier_id = ? ORDER BY i.cree_le, i.id`,
      [dossierId],
    ),
    database.getAll<{ contact_id: string; valeur: string; principale: number | null }>(
      `SELECT contact_id, valeur, principale FROM contact_coordonnees
       WHERE genre = 'email' AND (
         contact_id IN (SELECT contact_id FROM dossier_intervenants WHERE dossier_id = ?)
         OR contact_id IN (SELECT contact_id FROM parties WHERE dossier_id = ?))
       ORDER BY cree_le, id`,
      [dossierId, dossierId],
    ),
  ]);
  return correspondantsDuDossier(
    parties.map((ligne) => ({ role: ligne.role, nom: ligne.nom, contactId: ligne.contact_id })),
    intervenants.map((ligne) => ({
      id: ligne.id,
      contactId: ligne.contact_id,
      codeQualite: ligne.code,
      libelleQualite: ligne.libelle,
      prenoms: ligne.prenoms,
      nom: ligne.nom,
      accord: ligne.accord === "masculin" || ligne.accord === "feminin" ? ligne.accord : null,
      rattacheA: ligne.rattache_a,
    })),
    adresses.map((ligne) => ({ contactId: ligne.contact_id, valeur: ligne.valeur, principale: ligne.principale === 1 })),
  );
}
