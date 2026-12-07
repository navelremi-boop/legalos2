import { getPowerSyncDatabase } from "@/sync/database";
import { lireFacturesCabinet, type FactureCabinet } from "@/facturation/lireFacturesCabinet";
import { compterAClasser } from "@/messagerie/classement";
import {
  synthetiserTableauDeBord,
  type DiligenceTempsLibre,
  type FactureTableau,
  type PeriodeTableau,
  type SyntheseTableau,
} from "@/facturation/tableauDeBord";

type DiligenceLue = {
  dossier_id: string;
  quantite_milli: number | null;
  montant_ht_centimes: number | null;
  code: string | null;
  dossier_nom: string | null;
  dossier_reference: string | null;
};

type MailLue = {
  id: string;
  etat_classement: string | null;
};

export type LectureTableauDeBord = SyntheseTableau & {
  mailsAClasser: number;
  /** Factures validées sans dépôt PA synchronisé (hors avoirs / irrécouvrables). */
  plateformeARegarder: number;
};

function versFactureTableau(f: FactureCabinet): FactureTableau {
  return {
    id: f.id,
    dateEmission: f.dateEmission,
    montantTtcCentimes: f.montantTtcCentimes,
    montantHtCentimes: f.montantHtCentimes,
    encaisseCentimes: f.encaisseCentimes,
    irrecouvrable: f.irrecouvrable,
    clientNom: f.clientNom,
    type: f.type,
    statut: f.statut,
    dossierId: f.dossierId,
    dossierNom: f.dossierNom,
    dossierReference: f.dossierReference,
    dossierChemise: f.dossierChemise,
  };
}

/**
 * Charge les données locales et calcule la synthèse du Tableau de bord.
 * Requêtes hors composants (`docs/tableau-de-bord.md`).
 */
export async function lireTableauDeBord(
  periode: PeriodeTableau,
  aujourdhui: string,
): Promise<LectureTableauDeBord> {
  const database = await getPowerSyncDatabase();
  const [factures, diligencesLues, mails, envois] = await Promise.all([
    lireFacturesCabinet(),
    database.getAll<DiligenceLue>(
      `SELECT d.dossier_id AS dossier_id,
              d.quantite_milli AS quantite_milli,
              d.montant_ht_centimes AS montant_ht_centimes,
              t.code AS code,
              dos.nom AS dossier_nom,
              dos.reference AS dossier_reference
       FROM diligences d
       LEFT JOIN types_diligence t ON t.id = d.type_id
       LEFT JOIN dossiers dos ON dos.id = d.dossier_id
       WHERE d.etat = 'libre' AND d.facturable = 1`,
    ),
    database.getAll<MailLue>(`SELECT id AS id, etat_classement AS etat_classement FROM messages`),
    database.getAll<{ facture_id: string }>(
      `SELECT facture_id AS facture_id FROM envois_plateforme`,
    ),
  ]);

  const diligences: DiligenceTempsLibre[] = diligencesLues.map((d) => ({
    dossierId: d.dossier_id,
    quantiteMilli: d.quantite_milli ?? 0,
    montantHtCentimes: d.montant_ht_centimes ?? 0,
    tempsPasse: (d.code ?? "") === "temps_passe",
    dossierNom: d.dossier_nom,
    dossierReference: d.dossier_reference,
  }));

  const synthese = synthetiserTableauDeBord(
    factures.map(versFactureTableau),
    diligences,
    periode,
    aujourdhui,
  );

  const deposes = new Set(envois.map((e) => e.facture_id));
  const plateformeARegarder = factures.filter((f) => {
    if (f.statut !== "validee" || f.type === "avoir" || f.numero === null || f.irrecouvrable) {
      return false;
    }
    if (f.statutPa === "rejetee") return true;
    if (f.statutPa === "a_deposer") return true;
    return !deposes.has(f.id) && f.statutPa !== "acceptee";
  }).length;

  return {
    ...synthese,
    mailsAClasser: compterAClasser(mails, new Set()),
    plateformeARegarder,
  };
}
