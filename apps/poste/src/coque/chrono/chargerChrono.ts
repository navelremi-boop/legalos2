import {
  assemblerChrono,
  DEBUT_MAIL,
  type LigneBrouillon,
  type LigneFacture,
  type LigneMail,
  type LignePiece,
} from "@/coque/chrono/assemblerChrono";
import type { ChronoItem } from "@/coque/chrono/types";
import { getPowerSyncDatabase } from "@/sync/database";

/** Chrono d'un dossier : mails classés, pièces, brouillons de facture et factures validées de la base locale. */
export async function chargerChrono(dossierId: string): Promise<ChronoItem[]> {
  const database = await getPowerSyncDatabase();
  const [mails, comptes, pieces, brouillons, factures] = await Promise.all([
    database.getAll<LigneMail>(
      `SELECT id, objet, expediteur, destinataires_texte, pieces_texte, dossier_imap, cree_le,
              substr(COALESCE(NULLIF(texte_brut, ''), extrait_texte), 1, ${String(DEBUT_MAIL)}) AS debut_texte
       FROM messages
       WHERE dossier_id = ? AND etat_classement = 'classe'`,
      [dossierId],
    ),
    database.getAll<{ adresse: string }>("SELECT adresse FROM comptes_mail WHERE adresse IS NOT NULL"),
    database.getAll<LignePiece>(
      `SELECT id, nom, cree_le FROM documents
       WHERE dossier_id = ? AND (supprime_le IS NULL OR supprime_le = '')`,
      [dossierId],
    ),
    database.getAll<LigneBrouillon>(
      `SELECT id, libelle, ht_centimes, cree_le FROM brouillons_facture
       WHERE dossier_id = ? AND id NOT IN (SELECT id FROM factures WHERE statut = 'validee')`,
      [dossierId],
    ),
    database.getAll<LigneFacture>(
      `SELECT f.id AS id, f.numero AS numero, f.type AS type, f.statut AS statut, f.objet AS objet,
              f.montant_ttc_centimes AS montant_ttc_centimes, f.irrecouvrable AS irrecouvrable,
              f.date_emission AS date_emission, f.date_echeance AS date_echeance,
              (SELECT COALESCE(SUM(e.montant_centimes), 0) FROM facture_encaissements e
               WHERE e.facture_id = f.id) AS encaisse_centimes
       FROM factures f
       WHERE f.dossier_id = ? AND f.statut = 'validee' AND f.numero IS NOT NULL`,
      [dossierId],
    ),
  ]);
  return assemblerChrono({ mails, adresses: comptes.map(({ adresse }) => adresse), pieces, brouillons, factures }, new Date());
}
