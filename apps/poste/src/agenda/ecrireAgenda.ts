import type { LigneAgenda } from "@/agenda/lireAgenda";
import { composantesAffichees, estInstant, instantAgenda } from "@/agenda/fuseauParis";
import { instantsDeSaisie, type SaisieElement } from "@/agenda/saisieElement";
import { changementDeDate, recalcul, titreApresChangement, type ParametresRanges } from "@/delais/echeanceCalculee";
import { getPowerSyncDatabase } from "@/sync/database";

export type TypeAgenda = "audience" | "rendez_vous" | "tache" | "echeance";

type DossierSync = {
  cabinet_id: string;
  visibilite: string | null;
  restreint: number | null;
};

function exigerInstant(quoi: string, valeur: string): string {
  if (!estInstant(valeur)) throw new Error(`${quoi} illisible.`);
  return valeur;
}

/** Un délai calculé, avec tout ce qui permet de le relire et de le refaire. */
export type CalculAInscrire = ParametresRanges & {
  origine_calcul: string;
  jours_calcul: number;
  mois_calcul: number;
  annees_calcul: number;
  augmentation_mois: number;
};

export async function ecrireElementAgenda(saisie: {
  dossierId: string;
  typeElement: TypeAgenda;
  titre: string;
  debut: string;
  rappelLe?: string | null;
  note?: string;
  calcul?: CalculAInscrire;
}): Promise<string> {
  const titre = saisie.titre.trim();
  if (titre === "") throw new Error("Titre requis");
  const debut = instantAgenda(saisie.debut);
  const rappel = saisie.rappelLe ? exigerInstant("Rappel", saisie.rappelLe) : null;
  const database = await getPowerSyncDatabase();
  const dossiers = await database.getAll<DossierSync>(
    "SELECT cabinet_id, visibilite, restreint FROM dossiers WHERE id = ? LIMIT 1",
    [saisie.dossierId],
  );
  const dossier = dossiers[0];
  if (!dossier?.cabinet_id) throw new Error("Dossier introuvable");
  const restreint = dossier.restreint === 1 || dossier.visibilite === "restreint" ? 1 : 0;
  const { calcul } = saisie;
  const id = crypto.randomUUID();
  const creeLe = new Date().toISOString();
  await database.writeTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO agenda_elements (
        id, cabinet_id, dossier_id, type_element, titre, debut, rappel_le, note,
        origine_calcul, jours_calcul, mois_calcul, annees_calcul, augmentation_mois, type_delai_calcul,
        regime_distance_calcul, siege_calcul, departement_siege_calcul, lieu_partie_calcul, departement_partie_calcul,
        role_partie_calcul, date_expedition_calcul, date_remise_calcul, debut_manuel,
        revision, visibilite, restreint, cree_le
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)`,
      [
        id,
        dossier.cabinet_id,
        saisie.dossierId,
        saisie.typeElement,
        titre,
        debut,
        rappel,
        saisie.note?.trim() || null,
        calcul?.origine_calcul ?? null,
        calcul?.jours_calcul ?? null,
        calcul?.mois_calcul ?? null,
        calcul?.annees_calcul ?? null,
        calcul?.augmentation_mois ?? null,
        calcul?.type_delai_calcul ?? null,
        calcul?.regime_distance_calcul ?? null,
        calcul?.siege_calcul ?? null,
        calcul?.departement_siege_calcul ?? null,
        calcul?.lieu_partie_calcul ?? null,
        calcul?.departement_partie_calcul ?? null,
        calcul?.role_partie_calcul ?? null,
        calcul?.date_expedition_calcul ?? null,
        calcul?.date_remise_calcul ?? null,
        restreint === 1 ? "restreint" : "public",
        restreint,
        creeLe,
      ],
    );
  });
  return id;
}

type Colonne =
  | "titre"
  | "debut"
  | "rappel_le"
  | "origine_calcul"
  | "augmentation_mois"
  | "date_expedition_calcul"
  | "date_remise_calcul"
  | "fait_le"
  | "debut_manuel"
  | "type_element"
  | "note";

/** N'écrit que ce qui change : une valeur arrivée entre-temps d'un autre poste n'est pas écrasée par l'ancienne. */
async function changer(id: string, valeurs: Partial<Record<Colonne, string | number | null>>): Promise<void> {
  const colonnes = Object.keys(valeurs) as Colonne[];
  if (colonnes.length === 0) return;
  if (typeof valeurs.debut === "string") exigerInstant("Date", valeurs.debut);
  if (typeof valeurs.rappel_le === "string") exigerInstant("Rappel", valeurs.rappel_le);
  const database = await getPowerSyncDatabase();
  await database.writeTransaction(async (tx) => {
    await tx.execute(`UPDATE agenda_elements SET ${colonnes.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, [
      ...colonnes.map((c) => valeurs[c] ?? null),
      id,
    ]);
  });
}

function differences(ligne: LigneAgenda, valeurs: Partial<Record<Colonne, string | number | null>>) {
  return Object.fromEntries(Object.entries(valeurs).filter(([colonne, valeur]) => ligne[colonne as Colonne] !== valeur));
}

/** Rend le jour de l'élément modifié. */
export async function modifierElementAgenda(ligne: LigneAgenda, saisie: SaisieElement): Promise<string> {
  const { debut, rappelLe } = instantsDeSaisie(saisie, ligne);
  const titre = saisie.titre.trim();
  if (titre === "") throw new Error("Titre requis");
  const changeDeJour = composantesAffichees(ligne.debut)?.jour !== saisie.jour;
  await changer(
    ligne.id,
    differences(ligne, {
      titre: changeDeJour && titre === ligne.titre ? titreApresChangement(titre, saisie.jour) : titre,
      debut,
      rappel_le: rappelLe,
      note: saisie.note.trim() || null,
      ...(ligne.origine_calcul ? { debut_manuel: changementDeDate(ligne, saisie.jour).debutManuel } : {}),
    }),
  );
  return saisie.jour;
}

/** Rend le jour de l'échéance recalculée. */
export async function recalculerEcheance(ligne: LigneAgenda, origine: string): Promise<string> {
  const valeurs = recalcul(ligne, origine);
  await changer(ligne.id, differences(ligne, valeurs));
  return composantesAffichees(valeurs.debut)?.jour ?? "";
}

export async function marquerFait(id: string, fait: boolean): Promise<void> {
  await changer(id, { fait_le: fait ? new Date().toISOString() : null });
}

export async function convertirEnEcheance(id: string, note: string): Promise<void> {
  const texte = note.trim();
  await changer(id, { type_element: "echeance", ...(texte === "" ? {} : { note: texte }) });
}

export async function retirerEcheance(id: string): Promise<void> {
  const database = await getPowerSyncDatabase();
  await database.writeTransaction(async (tx) => {
    await tx.execute("DELETE FROM agenda_elements WHERE id = ?", [id]);
  });
}
