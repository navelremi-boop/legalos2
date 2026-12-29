import { minutesConfirmees, type EtatChrono } from "@/facturation/chronoTemps";
import { chronometreDuPoste, type ResultatEnregistrement } from "@/facturation/chronometre";
import { tauxApplicableSansChamp, type BaseTemps } from "@/facturation/ecrireTemps";
import { enregistrerTempsRegistre } from "@/facturation/enregistrerTempsRegistre";
import { jourParis } from "@/lib/jourParis";
import { utilisateurCourant } from "@/lib/session/utilisateurCourant";
import { getPowerSyncDatabase } from "@/sync/database";
import { avantFermeture } from "@/sync/ecrituresEnCours";

/** Écrit le temps du chronomètre dans la base du poste, avec sa diligence. Un refus dit quoi faire. */
export async function ecrireChronometre(
  base: BaseTemps,
  etat: EtatChrono,
  intervenantId: string | null,
): Promise<ResultatEnregistrement> {
  const { dossierId } = etat;
  if (etat.interruptions.length > 0) return { ok: false, message: "Dites d'abord s'il faut compter l'interruption." };
  if (dossierId === null) return { ok: false, message: "Choisissez un dossier pour enregistrer le chronomètre." };
  if ((await base.getAll("SELECT id FROM dossiers WHERE id = ?", [dossierId])).length === 0) {
    return { ok: false, message: "Le dossier de ce temps n'est plus accessible. Choisissez-en un autre dans Temps." };
  }
  const taux = await tauxApplicableSansChamp(base, { dossierId, intervenantId });
  if (!taux.ok) return taux;
  const ecrit = await enregistrerTempsRegistre(base, {
    dossierId,
    minutes: minutesConfirmees(etat),
    libelle: etat.libelle.trim() === "" ? "Chronomètre" : etat.libelle.trim(),
    tauxCentimesHeure: taux.centimes,
    intervenantId,
    origine: "chronometre",
    jour: jourParis(new Date(etat.commenceLe)),
  });
  return ecrit.ok ? { ok: true } : ecrit;
}

export async function enregistrerChronometre(): Promise<ResultatEnregistrement> {
  const travail = chronometreDuPoste
    .enregistrer(async (etat) => ecrireChronometre(await getPowerSyncDatabase(), etat, utilisateurCourant()))
    .catch((): ResultatEnregistrement => ({ ok: false, message: "La base de ce poste ne répond pas." }));
  // Un verrou pendant l'écriture attend sa fin avant de fermer la base.
  const retirer = avantFermeture(() => travail.then(() => undefined));
  try {
    return await travail;
  } finally {
    retirer();
  }
}
