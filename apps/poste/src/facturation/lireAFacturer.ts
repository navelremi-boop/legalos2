import { type MotifLevee, MOTIFS_LEVEE } from "@/conventions/alerteConvention";
import {
  alerteDuDossier,
  type ConventionDossier,
  type ModeConvention,
  MODES_CONVENTION,
  type StatutConvention,
  STATUTS_CONVENTION,
} from "@/conventions/stockConvention";
import {
  lignesAFacturer,
  type DiligenceLibreFacturable,
  type DossierAFacturerBase,
  type LigneAFacturer,
} from "@/facturation/aFacturer";
import { aujourdhuiParis } from "@/lib/jourParis";
import { getPowerSyncDatabase } from "@/sync/database";

type DiligenceLue = {
  dossier_id: string;
  montant_ht_centimes: number | null;
};

type DossierLu = {
  id: string;
  nom: string;
  reference: string | null;
  chemise: string | null;
};

type PartieLue = {
  dossier_id: string;
  nom: string | null;
  role: string | null;
};

type ConventionLue = {
  id: string;
  dossier_id: string;
  statut: string | null;
  mode: string | null;
  document_id: string | null;
  signe_nom: string | null;
  motif_levee: string | null;
  levee_le: string | null;
  date_hors_application: string | null;
  revision: number | null;
};

function estStatut(valeur: string | null): valeur is StatutConvention {
  return valeur !== null && (STATUTS_CONVENTION as readonly string[]).includes(valeur);
}

function estMode(valeur: string | null): valeur is ModeConvention {
  return valeur !== null && (MODES_CONVENTION as readonly string[]).includes(valeur);
}

function estMotif(valeur: string | null): valeur is MotifLevee | null {
  return valeur === null || (MOTIFS_LEVEE as readonly string[]).includes(valeur);
}

function versConventionLocale(ligne: ConventionLue): ConventionDossier | null {
  if (!estStatut(ligne.statut) || !estMode(ligne.mode) || !estMotif(ligne.motif_levee)) return null;
  return {
    id: ligne.id,
    dossierId: ligne.dossier_id,
    statut: ligne.statut,
    mode: ligne.mode,
    documentId: ligne.document_id,
    signeNom: ligne.signe_nom,
    motifLevee: ligne.motif_levee,
    leveeLe: ligne.levee_le,
    dateHorsApplication: ligne.date_hors_application,
    revision: ligne.revision ?? 1,
  };
}

/**
 * Dossiers ayant des diligences libres et facturables, montant HT agrégé, alerte convention si applicable.
 */
export async function lireAFacturerLocal(): Promise<LigneAFacturer[]> {
  const database = await getPowerSyncDatabase();
  const [diligences, dossiers, parties, conventions] = await Promise.all([
    database.getAll<DiligenceLue>(
      `SELECT dossier_id, montant_ht_centimes FROM diligences
       WHERE etat = 'libre' AND facturable = 1`,
    ),
    database.getAll<DossierLu>(`SELECT id, nom, reference, chemise FROM dossiers`),
    database.getAll<PartieLue>(`SELECT dossier_id, nom, role FROM parties`),
    database.getAll<ConventionLue>(
      `SELECT id, dossier_id, statut, mode, document_id, signe_nom, motif_levee, levee_le,
              date_hors_application, revision
       FROM conventions_honoraires`,
    ),
  ]);

  const clientParDossier = new Map<string, string>();
  for (const partie of parties) {
    if (partie.role !== "client") continue;
    const nom = partie.nom?.trim() ?? "";
    if (nom === "" || clientParDossier.has(partie.dossier_id)) continue;
    clientParDossier.set(partie.dossier_id, nom);
  }
  for (const partie of parties) {
    if (partie.role !== "demandeur") continue;
    const nom = partie.nom?.trim() ?? "";
    if (nom === "" || clientParDossier.has(partie.dossier_id)) continue;
    clientParDossier.set(partie.dossier_id, nom);
  }

  const conventionsParDossier = new Map<string, ConventionDossier[]>();
  for (const ligne of conventions) {
    const convention = versConventionLocale(ligne);
    if (!convention) continue;
    const liste = conventionsParDossier.get(convention.dossierId) ?? [];
    liste.push(convention);
    conventionsParDossier.set(convention.dossierId, liste);
  }

  const aujourdhui = aujourdhuiParis();
  const bases: DossierAFacturerBase[] = dossiers.map((dossier) => ({
    id: dossier.id,
    nom: dossier.nom,
    reference: dossier.reference,
    chemise: dossier.chemise,
    client: clientParDossier.get(dossier.id) ?? null,
    conventionManquante: alerteDuDossier(conventionsParDossier.get(dossier.id) ?? [], aujourdhui),
  }));

  const libres: DiligenceLibreFacturable[] = diligences.map((ligne) => ({
    dossierId: ligne.dossier_id,
    montantHtCentimes: ligne.montant_ht_centimes ?? 0,
  }));

  return lignesAFacturer(libres, bases);
}
