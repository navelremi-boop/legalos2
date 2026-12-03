import { controlerExcedent, messageExcedent, type EtatCapital, type Participation } from "@/contacts/capital";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { getPowerSyncDatabase } from "@/sync/database";

type EtatAEcrire = {
  id: string;
  societeId: string;
  dateEffet: string;
  montantCentimes: number;
  monnaie: string;
  capitalVariable: boolean;
  natureTitres: "parts_sociales" | "actions";
  source: string | null;
  categories: { id: string; libelle: string; nombreTitres: number; voixParTitre: number }[];
};

type ParticipationAEcrire = {
  id: string;
  societeId: string;
  detenteurId: string;
  categorieLibelle: string;
  nombreTitres: number;
  mode: Participation["mode"];
  groupeId: string | null;
  dateEntree: string;
  dateSortie: string | null;
  origine: string;
  source: string | null;
  note: string | null;
};

async function cabinetCourant(): Promise<string> {
  const database = await getPowerSyncDatabase();
  const cabinets = await database.getAll<{ id: string }>("SELECT id FROM cabinets LIMIT 1");
  const id = cabinets[0]?.id;
  if (!id) throw new Error("Aucun cabinet synchronisé");
  return id;
}

/** Écrit un état du capital en local (hors ligne). */
export async function ecrireEtatCapitalLocal(etat: EtatAEcrire): Promise<void> {
  const database = await getPowerSyncDatabase();
  const cabinetId = await cabinetCourant();
  const creeLe = new Date().toISOString();
  await database.writeTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO capital_etats (
         id, cabinet_id, societe_id, date_effet, montant_centimes, monnaie,
         capital_variable, nature_titres, source, revision, cree_le
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        etat.id,
        cabinetId,
        etat.societeId,
        etat.dateEffet,
        etat.montantCentimes,
        etat.monnaie,
        etat.capitalVariable ? 1 : 0,
        etat.natureTitres,
        etat.source,
        creeLe,
      ],
    );
    for (const cat of etat.categories) {
      await tx.execute(
        `INSERT INTO categories_titres (
           id, cabinet_id, capital_etat_id, libelle, nombre_titres, voix_par_titre, revision, cree_le
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
        [cat.id, cabinetId, etat.id, cat.libelle, cat.nombreTitres, cat.voixParTitre, creeLe],
      );
    }
  });
}

/** Écrit une participation en local après contrôle d'excédent. */
export async function ecrireParticipationLocal(entree: {
  participation: ParticipationAEcrire;
  etat: EtatCapital;
  participationsExistantes: readonly Participation[];
  groupes: Parameters<typeof controlerExcedent>[0]["groupes"];
}): Promise<void> {
  const p = entree.participation;
  if (p.societeId === p.detenteurId) {
    throw new Error("Un détenteur ne détient pas de titres de lui-même");
  }
  if (p.dateSortie !== null && p.dateSortie <= p.dateEntree) {
    throw new Error("La date de sortie doit être postérieure à la date d'entrée");
  }
  const projetee: Participation = {
    id: p.id,
    societeId: p.societeId,
    detenteurId: p.detenteurId,
    categorieId: p.categorieLibelle,
    nombreTitres: p.nombreTitres,
    mode: p.mode,
    groupeId: p.groupeId,
    dateEntree: p.dateEntree,
    dateSortie: p.dateSortie,
  };
  const excedents = controlerExcedent({
    etat: entree.etat,
    participations: [...entree.participationsExistantes, projetee],
    groupes: entree.groupes,
    aDate: p.dateEntree,
  });
  if (excedents[0]) throw new Error(messageExcedent(excedents[0]));

  const database = await getPowerSyncDatabase();
  const cabinetId = await cabinetCourant();
  const creeLe = new Date().toISOString();
  await database.writeTransaction(async (tx) => {
    await tx.execute(
      `INSERT INTO participations (
         id, cabinet_id, societe_id, detenteur_id, categorie_libelle, nombre_titres,
         mode, groupe_id, date_entree, date_sortie, origine, source, note, revision, cree_le
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        p.id,
        cabinetId,
        p.societeId,
        p.detenteurId,
        p.categorieLibelle,
        p.nombreTitres,
        p.mode,
        p.groupeId,
        p.dateEntree,
        p.dateSortie,
        p.origine,
        p.source,
        p.note,
        creeLe,
      ],
    );
  });
}

/** Envoie un état du capital à l'API (en ligne). */
export async function envoyerEtatCapital(
  instanceUrl: string,
  societeId: string,
  etat: EtatAEcrire,
): Promise<void> {
  const jeton = await assurerJetonAcces();
  if (jeton === null) throw new Error("La session a expiré. Reconnectez-vous.");
  const base = instanceUrl.replace(/\/$/, "");
  const reponse = await fetch(`${base}/api/contacts/${societeId}/capital-etats`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify({
      id: etat.id,
      idempotence_cle: crypto.randomUUID(),
      date_effet: etat.dateEffet,
      montant_centimes: etat.montantCentimes,
      monnaie: etat.monnaie,
      capital_variable: etat.capitalVariable,
      nature_titres: etat.natureTitres,
      source: etat.source,
      categories: etat.categories.map((c) => ({
        id: c.id,
        libelle: c.libelle,
        nombre_titres: c.nombreTitres,
        voix_par_titre: c.voixParTitre,
      })),
    }),
  });
  if (!reponse.ok) {
    const texte = await reponse.text();
    throw new Error(texte.slice(0, 300) || "Enregistrement de l'état refusé");
  }
}

/** Envoie une participation à l'API (en ligne) ; le refus d'excédent revient en message lisible. */
export async function envoyerParticipation(
  instanceUrl: string,
  societeId: string,
  p: ParticipationAEcrire,
): Promise<void> {
  const jeton = await assurerJetonAcces();
  if (jeton === null) throw new Error("La session a expiré. Reconnectez-vous.");
  const base = instanceUrl.replace(/\/$/, "");
  const reponse = await fetch(`${base}/api/contacts/${societeId}/participations`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify({
      id: p.id,
      idempotence_cle: crypto.randomUUID(),
      detenteur_id: p.detenteurId,
      categorie_libelle: p.categorieLibelle,
      nombre_titres: p.nombreTitres,
      mode: p.mode,
      groupe_id: p.groupeId,
      date_entree: p.dateEntree,
      date_sortie: p.dateSortie,
      origine: p.origine,
      source: p.source,
      note: p.note,
    }),
  });
  if (!reponse.ok) {
    let message = await reponse.text();
    try {
      const corps = JSON.parse(message) as { message?: string };
      if (corps.message) message = corps.message;
    } catch {
      /* garde le texte brut */
    }
    throw new Error(message.slice(0, 400) || "Enregistrement de la participation refusé");
  }
}
