import { aSurveiller, delaisJournee, estEcheance, estFait, libelleDate, type Surveille } from "@/agenda/aSurveiller";
import { composantesAffichees } from "@/agenda/fuseauParis";
import type { LigneAgenda } from "@/agenda/lireAgenda";
import type { ChemiseId } from "@/lib/chemise";
import { formatDuree } from "@/lib/format";
import type { DonneesJournee, LigneJournee } from "@/screens/typesJournee";

export type LigneAssemblee = {
  id: string;
  titre: string;
  meta: string;
  dossier?: { nom: string; chemise: ChemiseId; reference?: string | null };
  classer?: { messageId: string; dossierId: string };
  /** Extrait du message, seulement s'il est renseigné. */
  extrait?: string;
  saisir?: { minutes: number };
};

export type MailSource = {
  id: string;
  objet: string;
  expediteur: string;
  suggestionDossierId: string | null;
  extrait?: string | null;
  dossierNom?: string;
  chemise?: ChemiseId;
  reference?: string | null;
};

export type TempsSource = {
  id: string;
  libelle: string;
  minutes: number;
  origine: "mail" | "agenda";
  dossierNom?: string;
  chemise?: ChemiseId;
  reference?: string | null;
};

/** « 9 h 30 », heure sans zéro de tête. */
export function libelleHeure(heure: number, minute: number): string {
  return `${String(heure)} h ${String(minute).padStart(2, "0")}`;
}

/** Minutes murales d'un libellé « 9 h 30 ». */
export function minutesDepuisLibelle(heure: string): number | null {
  const lu = /^(\d{1,2}) h (\d{2})$/.exec(heure);
  const heures = lu?.[1];
  const minutes = lu?.[2];
  if (heures === undefined || minutes === undefined) return null;
  return Number(heures) * 60 + Number(minutes);
}

/** Pastille de l'en-tête : le prochain rendez-vous encore devant, sinon la fin de journée. */
export function libelleProchainRendezVous(maintenantMinutes: number, heures: readonly number[]): string {
  const prochain = [...heures].filter((minute) => minute >= maintenantMinutes).sort((a, b) => a - b)[0];
  if (prochain === undefined) return "Plus de rendez-vous aujourd'hui";
  const ecart = prochain - maintenantMinutes;
  return `Prochain rendez-vous dans ${formatDuree(ecart * 60)}`;
}

/**
 * Part du cercle dessinée : plus le délai est proche, plus l'arc est plein.
 * Plancher 0,1 pour qu'un délai lointain reste visible.
 */
export function partAnneau(jours: number): number {
  return Math.max(0.1, Math.min(1, 1 - jours / 60));
}

function dossier(nom?: string, chemise?: ChemiseId, reference?: string | null): LigneAssemblee["dossier"] {
  if (!nom || !chemise) return undefined;
  return { nom, chemise, reference };
}

/** Un délai du moteur porte la mention « Calculé ». L'écart en jours alimente l'anneau. */
export function ligneDelai(
  { ligne, jour, jours, urgent }: Surveille<LigneAgenda>,
  dossierDeLaLigne: LigneJournee["dossier"],
): LigneJournee {
  return {
    id: ligne.id,
    titre: ligne.titre,
    meta: libelleDate(ligne, jour),
    calcule: Boolean(ligne.origine_calcul),
    calcul: ligne,
    jours,
    urgent,
    jour,
    dossier: dossierDeLaLigne,
  };
}

/** « Aujourd'hui » et « Délais », depuis l'agenda. Une échéance du jour est un délai, pas une tâche du jour. */
export function assemblerAgenda(
  lignes: readonly LigneAgenda[],
  dossierDe: (dossierId: string) => LigneJournee["dossier"],
  aujourdhui: string,
): Pick<DonneesJournee, "audiences" | "delais" | "autresDelais"> {
  const surveilles = aSurveiller(lignes, aujourdhui);
  const { affiches, autres } = delaisJournee(surveilles);
  const urgents = new Set(surveilles.filter(({ urgent }) => urgent).map(({ ligne }) => ligne.id));
  const audiences = lignes.flatMap((ligne) => {
    const quand = composantesAffichees(ligne.debut);
    if (quand?.jour !== aujourdhui || estEcheance(ligne)) return [];
    const tache = ligne.type_element === "tache";
    const minutes = quand.heure === null || quand.minute === null ? null : quand.heure * 60 + quand.minute;
    return [
      {
        minutes: minutes ?? -1,
        ligne: {
          id: ligne.id,
          titre: ligne.titre,
          meta: tache ? "À faire aujourd'hui" : "",
          heure: tache || minutes === null ? undefined : libelleHeure(Math.floor(minutes / 60), minutes % 60),
          tache,
          faite: estFait(ligne),
          urgent: urgents.has(ligne.id),
          jour: quand.jour,
          dossier: dossierDe(ligne.dossier_id),
        },
      },
    ];
  });
  return {
    audiences: audiences.sort((a, b) => a.minutes - b.minutes || a.ligne.id.localeCompare(b.ligne.id)).map(({ ligne }) => ligne),
    delais: affiches.map((surveille) => ligneDelai(surveille, dossierDe(surveille.ligne.dossier_id))),
    autresDelais: autres,
  };
}

/** Classement en un clic seulement quand une suggestion de dossier existe. */
export function ligneMail(source: MailSource): LigneAssemblee {
  const extrait = source.extrait?.trim() ?? "";
  return {
    id: source.id,
    titre: source.objet,
    meta: source.expediteur,
    extrait: extrait === "" ? undefined : extrait,
    dossier: dossier(source.dossierNom, source.chemise, source.reference),
    classer:
      source.suggestionDossierId && source.suggestionDossierId !== ""
        ? { messageId: source.id, dossierId: source.suggestionDossierId }
        : undefined,
  };
}

export function ligneTemps(source: TempsSource): LigneAssemblee {
  return {
    id: source.id,
    titre: source.libelle,
    meta: source.origine === "mail" ? "Relevé sur vos mails" : "Relevé sur votre agenda",
    dossier: dossier(source.dossierNom, source.chemise, source.reference),
    saisir: { minutes: source.minutes },
  };
}
