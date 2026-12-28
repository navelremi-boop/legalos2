import type { CommonPowerSyncDatabase } from "@powersync/common";
import {
  messageSansTauxHoraire,
  resoudreTauxHoraire,
  type EntreeTauxHoraire,
  type ResultatTauxHoraire,
} from "@/facturation/tauxHoraire";

/**
 * Écriture d'une saisie de temps dans la base locale (hors ligne), chemin commun au formulaire de saisie (J8) et à la
 * suggestion tirée d'un mail (J11). Le connecteur du poste porte les lignes à l'API, qui les enregistre : le taux
 * horaire de la saisie est fixé ici, à l'enregistrement, et ne change plus avec les taux paramétrés. La ligne de
 * brouillon de facture sans numéro l'accompagne ; le numéro vient du serveur à la validation.
 */

export type BaseTemps = Pick<CommonPowerSyncDatabase, "getAll" | "writeTransaction">;

/** HT = (minutes × taux_centimes_heure) / 60. Hypothèse F0. */
export function htTempsCentimes(minutes: number, tauxCentimesHeure: number): number {
  return Math.trunc((minutes * tauxCentimesHeure) / 60);
}

/** Affichage d'un taux : 6000 centimes deviennent « 60 », 6050 deviennent « 60,50 ». */
export function eurosDepuisCentimes(centimes: number): string {
  const entier = Math.trunc(centimes / 100);
  const reste = Math.abs(centimes % 100);
  if (reste === 0) return String(entier);
  return `${String(entier)},${String(reste).padStart(2, "0")}`;
}

/** « 60 », « 60,5 » ou « 60.50 » deviennent des centimes. Vide, zéro ou plus de deux décimales : null. */
export function centimesDepuisEuros(texte: string): number | null {
  const propre = texte.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(propre)) return null;
  const [euros, decimales = ""] = propre.split(".");
  const centimes = Number(euros) * 100 + Number(decimales.padEnd(2, "0"));
  return centimes > 0 ? centimes : null;
}

function premierCentimes(lignes: { centimes_par_heure: number }[]): number | null {
  const premier = lignes[0]?.centimes_par_heure;
  return typeof premier === "number" && Number.isInteger(premier) && premier > 0 ? premier : null;
}

/** Dernier taux horaire enregistré pour le cabinet seul (aucune portée) ; null quand il n'y en a aucun. */
export async function tauxHoraireCabinet(base: Pick<CommonPowerSyncDatabase, "getAll">): Promise<number | null> {
  const taux = await base.getAll<{ centimes_par_heure: number }>(
    `SELECT centimes_par_heure FROM taux_horaires
     WHERE (dossier_id IS NULL OR dossier_id = '')
       AND (client_partie_id IS NULL OR client_partie_id = '')
       AND (intervenant_id IS NULL OR intervenant_id = '')
     ORDER BY cree_le DESC LIMIT 1`,
  );
  return premierCentimes(taux);
}

export type ContexteChargementTaux = {
  dossierId: string;
  intervenantId?: string | null;
};

/** Lit les cinq portées de `taux_horaires` pour un dossier et un intervenant (valeurs brutes, sans résolution). */
export async function chargerTauxHorairesScopes(
  base: Pick<CommonPowerSyncDatabase, "getAll">,
  ctx: ContexteChargementTaux,
): Promise<Omit<EntreeTauxHoraire, "saisiCentimes" | "contexte">> {
  const dossierId = ctx.dossierId;
  const intervenantId = ctx.intervenantId && ctx.intervenantId !== "" ? ctx.intervenantId : null;

  let intervenantDossierCentimes: number | null = null;
  if (intervenantId !== null) {
    intervenantDossierCentimes = premierCentimes(
      await base.getAll<{ centimes_par_heure: number }>(
        `SELECT centimes_par_heure FROM taux_horaires
         WHERE dossier_id = ? AND intervenant_id = ?
         ORDER BY cree_le DESC LIMIT 1`,
        [dossierId, intervenantId],
      ),
    );
  }

  const dossierCentimes = premierCentimes(
    await base.getAll<{ centimes_par_heure: number }>(
      `SELECT centimes_par_heure FROM taux_horaires
       WHERE dossier_id = ?
         AND (intervenant_id IS NULL OR intervenant_id = '')
         AND (client_partie_id IS NULL OR client_partie_id = '')
       ORDER BY cree_le DESC LIMIT 1`,
      [dossierId],
    ),
  );

  const clientCentimes = premierCentimes(
    await base.getAll<{ centimes_par_heure: number }>(
      `SELECT t.centimes_par_heure FROM taux_horaires t
       WHERE (t.dossier_id IS NULL OR t.dossier_id = '')
         AND (t.intervenant_id IS NULL OR t.intervenant_id = '')
         AND t.client_partie_id IS NOT NULL AND t.client_partie_id != ''
         AND t.client_partie_id IN (
           SELECT p.id FROM parties p
           WHERE p.contact_id IS NOT NULL AND p.contact_id != ''
             AND p.contact_id IN (
               SELECT i.contact_id FROM dossier_intervenants i
               INNER JOIN qualites q ON q.id = i.qualite_id
               WHERE i.dossier_id = ? AND q.code = 'client'
             )
         )
       ORDER BY t.cree_le DESC LIMIT 1`,
      [dossierId],
    ),
  );

  let intervenantCentimes: number | null = null;
  if (intervenantId !== null) {
    intervenantCentimes = premierCentimes(
      await base.getAll<{ centimes_par_heure: number }>(
        `SELECT centimes_par_heure FROM taux_horaires
         WHERE intervenant_id = ?
           AND (dossier_id IS NULL OR dossier_id = '')
           AND (client_partie_id IS NULL OR client_partie_id = '')
         ORDER BY cree_le DESC LIMIT 1`,
        [intervenantId],
      ),
    );
  }

  return {
    intervenantDossierCentimes,
    dossierCentimes,
    clientCentimes,
    intervenantCentimes,
    cabinetCentimes: await tauxHoraireCabinet(base),
  };
}

/**
 * Taux d'une saisie qui n'a pas de champ de taux (chronomètre, temps tiré d'un mail) : précédence des cinq portées,
 * ou un refus en français quand aucune ne s'applique. Rien n'est supposé.
 */
export async function tauxApplicableSansChamp(
  base: Pick<CommonPowerSyncDatabase, "getAll">,
  ctx?: ContexteChargementTaux,
): Promise<ResultatTauxHoraire> {
  if (ctx === undefined) {
    return resoudreTauxHoraire({ cabinetCentimes: await tauxHoraireCabinet(base), contexte: "automatique" });
  }
  const scopes = await chargerTauxHorairesScopes(base, ctx);
  return resoudreTauxHoraire({ ...scopes, contexte: "automatique" });
}

/** Un temps sans auteur connu n'est jamais attribué à un autre membre du cabinet. */
export const MESSAGE_SANS_UTILISATEUR =
  "L'utilisateur de la session est inconnu : rien n'a été enregistré. Fermez puis rouvrez LEGAL OS.";

export type SaisieTemps = {
  dossierId: string;
  minutes: number;
  libelle: string;
  tauxCentimesHeure: number;
  /** Identifiants des lignes, générés par l'appelant (rejouables) ; par défaut des UUID aléatoires. */
  tempsId?: string;
  factureId?: string;
  /** Intervenant : l'utilisateur de la session (`utilisateurCourant`). Sans lui, la saisie est refusée. */
  intervenantId: string | null;
  /** Instant de l'enregistrement (horloge injectable pour les tests). */
  maintenant?: Date;
};

export type ResultatSaisieTemps =
  | { ok: true; tempsId: string; factureId: string; htCentimes: number }
  | { ok: false; message: string };

export async function enregistrerTemps(base: BaseTemps, saisie: SaisieTemps): Promise<ResultatSaisieTemps> {
  const { dossierId, minutes, libelle, tauxCentimesHeure } = saisie;
  if (!Number.isInteger(minutes) || minutes <= 0 || libelle.trim() === "") {
    return { ok: false, message: "Saisissez une durée et un libellé." };
  }
  if (!Number.isInteger(tauxCentimesHeure) || tauxCentimesHeure <= 0) {
    return { ok: false, message: messageSansTauxHoraire("formulaire") };
  }
  const ht = htTempsCentimes(minutes, tauxCentimesHeure);
  if (ht <= 0) return { ok: false, message: "Montant calculé nul." };

  const cabinets = await base.getAll<{ id: string }>("SELECT id FROM cabinets LIMIT 1");
  const cabinetId = cabinets[0]?.id;
  if (cabinetId === undefined || cabinetId === "") return { ok: false, message: "Aucun cabinet synchronisé." };
  const dossiers = await base.getAll<{ restreint: number }>("SELECT restreint FROM dossiers WHERE id = ?", [dossierId]);
  if (dossiers.length === 0) return { ok: false, message: "Dossier introuvable dans la base locale." };
  const visibilite = dossiers[0]?.restreint ? "restreint" : "public";
  const intervenant = saisie.intervenantId;
  if (intervenant === null || intervenant === "") return { ok: false, message: MESSAGE_SANS_UTILISATEUR };
  const tempsId = saisie.tempsId ?? crypto.randomUUID();
  const factureId = saisie.factureId ?? crypto.randomUUID();
  const creeLe = (saisie.maintenant ?? new Date()).toISOString();

  await base.writeTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO temps_saisis (
        id, cabinet_id, dossier_id, intervenant_id, minutes, libelle,
        taux_centimes_heure, ht_centimes, visibilite, cree_le
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [tempsId, cabinetId, dossierId, intervenant, minutes, libelle, tauxCentimesHeure, ht, visibilite, creeLe],
    );
    await tx.execute(
      `INSERT INTO brouillons_facture (
        id, cabinet_id, dossier_id, temps_id, numero, ht_centimes, libelle,
        intervenant_id, taux_centimes_heure, visibilite, cree_le
      ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      [factureId, cabinetId, dossierId, tempsId, ht, libelle, intervenant, tauxCentimesHeure, visibilite, creeLe],
    );
  });
  return { ok: true, tempsId, factureId, htCentimes: ht };
}
