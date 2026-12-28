import { alerteConventionActive, type LeveeAlerte, type MotifLevee } from "@/conventions/alerteConvention";
import { getPowerSyncDatabase } from "@/sync/database";

export const MODES_CONVENTION = ["temps", "forfait", "resultat"] as const;
export type ModeConvention = (typeof MODES_CONVENTION)[number];
export const STATUTS_CONVENTION = ["brouillon", "envoyee", "signee"] as const;
export type StatutConvention = (typeof STATUTS_CONVENTION)[number];

export type ConventionDossier = {
  id: string;
  dossierId: string;
  statut: StatutConvention;
  mode: ModeConvention;
  documentId: string | null;
  signeNom: string | null;
  motifLevee: MotifLevee | null;
  leveeLe: string | null;
  dateHorsApplication: string | null;
  revision: number;
};

type Ligne = {
  id: string;
  dossier_id: string;
  statut: string;
  mode: string;
  document_id: string | null;
  signe_nom: string | null;
  motif_levee: string | null;
  levee_le: string | null;
  date_hors_application: string | null;
  revision: number | null;
};

function estStatut(valeur: string): valeur is StatutConvention {
  return (STATUTS_CONVENTION as readonly string[]).includes(valeur);
}

function estMode(valeur: string): valeur is ModeConvention {
  return (MODES_CONVENTION as readonly string[]).includes(valeur);
}

function estMotif(valeur: string | null): valeur is MotifLevee | null {
  return (
    valeur === null ||
    valeur === "urgence" ||
    valeur === "hors_application" ||
    valeur === "aide_juridictionnelle" ||
    valeur === "premier_rendez_vous" ||
    valeur === "dossier_interne"
  );
}

function versConvention(ligne: Ligne): ConventionDossier | null {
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

/** Une fois : constate l'absence ou le volume de l'ancienne table locale hors schéma sync. */
let repriseConstatee = false;
export async function constaterRepriseLocale(): Promise<{ legacy: number; message: string }> {
  const database = await getPowerSyncDatabase();
  try {
    const cols = await database.getAll<{ name: string }>("PRAGMA table_info(conventions_honoraires)");
    const noms = new Set(cols.map((c) => c.name));
    if (!noms.has("cabinet_id") && noms.has("dossier_id")) {
      const rows = await database.getAll<{ n: number }>(
        "SELECT COUNT(*) AS n FROM conventions_honoraires",
      );
      const n = rows[0]?.n ?? 0;
      return {
        legacy: n,
        message: `reprise conventions : ${String(n)} ligne(s) locale(s) hors sync à migrer`,
      };
    }
    if (!repriseConstatee) {
      repriseConstatee = true;
      return { legacy: 0, message: "reprise conventions : aucune table locale hors sync (0 ligne)" };
    }
    return { legacy: 0, message: "reprise conventions : déjà constatée" };
  } catch {
    return { legacy: 0, message: "reprise conventions : aucune table locale hors sync (0 ligne)" };
  }
}

export async function lireConventions(dossierId: string): Promise<ConventionDossier[]> {
  const database = await getPowerSyncDatabase();
  const lignes = await database.getAll<Ligne>(
    `SELECT id, dossier_id, statut, mode, document_id, signe_nom, motif_levee, levee_le,
            date_hors_application, revision
     FROM conventions_honoraires WHERE dossier_id = ? ORDER BY cree_le`,
    [dossierId],
  );
  return lignes.flatMap((ligne) => {
    const convention = versConvention(ligne);
    return convention ? [convention] : [];
  });
}

export function alerteDuDossier(conventions: readonly ConventionDossier[], aujourdhui: string): boolean {
  if (conventions.some((convention) => convention.statut === "signee")) return false;
  const levee = conventions.find((convention) => convention.motifLevee && convention.leveeLe);
  const leveeAlerte: LeveeAlerte | null =
    levee?.motifLevee && levee.leveeLe
      ? {
          motif: levee.motifLevee,
          le: levee.leveeLe,
          dateHorsApplication: levee.dateHorsApplication ?? undefined,
        }
      : null;
  return alerteConventionActive({ signee: false, levee: leveeAlerte, aujourdhui });
}

async function cabinetEtVisibilite(dossierId: string): Promise<{ cabinetId: string; visibilite: string }> {
  const database = await getPowerSyncDatabase();
  const cabinets = await database.getAll<{ id: string }>("SELECT id FROM cabinets LIMIT 1");
  const cabinetId = cabinets[0]?.id;
  if (!cabinetId) throw new Error("Aucun cabinet synchronisé.");
  const dossiers = await database.getAll<{ visibilite: string }>(
    "SELECT visibilite FROM dossiers WHERE id = ?",
    [dossierId],
  );
  if (dossiers.length === 0) throw new Error("Dossier introuvable dans la base locale.");
  const visibilite = dossiers[0]?.visibilite === "restreint" ? "restreint" : "public";
  return { cabinetId, visibilite };
}

export async function creerConvention(dossierId: string, mode: ModeConvention, documentId: string): Promise<string> {
  const database = await getPowerSyncDatabase();
  const { cabinetId, visibilite } = await cabinetEtVisibilite(dossierId);
  const id = crypto.randomUUID();
  const maintenant = new Date().toISOString();
  await database.execute(
    `INSERT INTO conventions_honoraires (
       id, cabinet_id, dossier_id, statut, mode, document_id, visibilite, revision, cree_le, modifie_le
     ) VALUES (?, ?, ?, 'brouillon', ?, ?, ?, 1, ?, ?)`,
    [id, cabinetId, dossierId, mode, documentId, visibilite, maintenant, maintenant],
  );
  return id;
}

/** La révision est celle de l'instance : l'avancer ici ferait refuser l'envoi (« Version de base postérieure au serveur »). */
export async function marquerEnvoyee(id: string): Promise<void> {
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<{ statut: string }>(
    "SELECT statut FROM conventions_honoraires WHERE id = ?",
    [id],
  );
  const ligne = rows[0];
  if (!ligne || ligne.statut !== "brouillon") return;
  await database.execute(
    "UPDATE conventions_honoraires SET statut = 'envoyee', modifie_le = ? WHERE id = ?",
    [new Date().toISOString(), id],
  );
}

export async function deposerSigne(id: string, nom: string): Promise<void> {
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<{ statut: string }>(
    "SELECT statut FROM conventions_honoraires WHERE id = ?",
    [id],
  );
  const ligne = rows[0];
  if (!ligne || ligne.statut !== "envoyee") return;
  await database.execute(
    "UPDATE conventions_honoraires SET statut = 'signee', signe_nom = ?, modifie_le = ? WHERE id = ?",
    [nom, new Date().toISOString(), id],
  );
}

export async function leverAlerte(
  dossierId: string,
  motif: MotifLevee,
  le: string,
  dateHorsApplication: string | null,
): Promise<void> {
  const database = await getPowerSyncDatabase();
  const { cabinetId, visibilite } = await cabinetEtVisibilite(dossierId);
  const id = crypto.randomUUID();
  const maintenant = new Date().toISOString();
  await database.execute(
    `INSERT INTO conventions_honoraires (
       id, cabinet_id, dossier_id, statut, mode, motif_levee, levee_le, date_hors_application,
       visibilite, revision, cree_le, modifie_le
     ) VALUES (?, ?, ?, 'brouillon', 'temps', ?, ?, ?, ?, 1, ?, ?)`,
    [id, cabinetId, dossierId, motif, le, dateHorsApplication, visibilite, maintenant, maintenant],
  );
}
