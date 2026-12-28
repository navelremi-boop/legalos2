import { decalerJour } from "@/agenda/navigationAgenda";
import { calculerNonFacture, estNonFacturee } from "@/facturation/nonFacture";
import type { ChemiseId } from "@/lib/chemise";

export type FiltreSaisie = "toutes" | "non-facturees" | "facturees";
export type PerimetreSaisie = "cabinet" | "moi";

export type SaisieTemps = {
  id: string;
  jour: string;
  minutes: number;
  libelle: string;
  dossierId: string;
  dossierNom: string;
  reference?: string | null;
  chemise?: ChemiseId;
  intervenantId: string;
  intervenantNom?: string;
  tauxCentimesHeure: number;
  htCentimes: number;
  etat: string;
  facturable: boolean;
};

export type GroupeJour = {
  jour: string;
  minutes: number;
  saisies: SaisieTemps[];
};

export type EtatSaisie = "facture" | "reserve" | "a-facturer" | "non-facturable";

/** État affiché : la couleur d'attente ne va qu'à « a-facturer », ce que le total non facturé compte. */
export function etatSaisie(ligne: Pick<SaisieTemps, "etat" | "facturable">): EtatSaisie {
  if (ligne.etat === "facturee") return "facture";
  if (ligne.etat === "reservee") return "reserve";
  return estNonFacturee(ligne) ? "a-facturer" : "non-facturable";
}

const LIBELLES_ETAT: Record<EtatSaisie, string> = {
  facture: "Facturé",
  reserve: "Réservé",
  "a-facturer": "Non facturé",
  "non-facturable": "Non facturable",
};

export function libelleStatutSaisie(ligne: Pick<SaisieTemps, "etat" | "facturable">): string {
  return LIBELLES_ETAT[etatSaisie(ligne)];
}

export function filtrerSaisies(
  lignes: readonly SaisieTemps[],
  filtre: FiltreSaisie,
  perimetre: PerimetreSaisie,
  moiId: string | null,
): SaisieTemps[] {
  return lignes.filter((ligne) => {
    if (perimetre === "moi" && ligne.intervenantId !== moiId) return false;
    if (filtre === "non-facturees") return estNonFacturee(ligne);
    if (filtre === "facturees") return ligne.etat === "facturee";
    return true;
  });
}

export function grouperParJour(lignes: readonly SaisieTemps[]): GroupeJour[] {
  const ordre: string[] = [];
  const parJour = new Map<string, SaisieTemps[]>();
  const triees = [...lignes].sort((a, b) => b.jour.localeCompare(a.jour) || a.id.localeCompare(b.id));
  for (const ligne of triees) {
    const groupe = parJour.get(ligne.jour);
    if (groupe) groupe.push(ligne);
    else {
      ordre.push(ligne.jour);
      parJour.set(ligne.jour, [ligne]);
    }
  }
  return ordre.map((jour) => {
    const saisies = parJour.get(jour) ?? [];
    return {
      jour,
      minutes: saisies.reduce((total, ligne) => total + ligne.minutes, 0),
      saisies,
    };
  });
}

export type VoletTemps = {
  nonFactureMinutes: number;
  nonFactureCentimes: number;
  jours: { jour: string; minutes: number }[];
  dossiers: {
    id: string;
    nom: string;
    reference: string | null;
    chemise?: ChemiseId;
    minutes: number;
    centimes: number;
  }[];
};

/** Colonne de droite : non facturé, sept jours, total par dossier. */
export function voletTemps(lignes: readonly SaisieTemps[], aujourdhui: string): VoletTemps {
  const jours = Array.from({ length: 7 }, (_, index) => ({
    jour: decalerJour(aujourdhui, index - 6),
    minutes: 0,
  }));
  const nonFacture = calculerNonFacture(lignes).total;
  const parDossier = new Map<
    string,
    { id: string; nom: string; reference: string | null; chemise?: ChemiseId; minutes: number; centimes: number }
  >();
  for (const ligne of lignes) {
    const cellule = jours.find((jour) => jour.jour === ligne.jour);
    if (cellule) cellule.minutes += ligne.minutes;
    if (!estNonFacturee(ligne)) continue;
    const deja = parDossier.get(ligne.dossierId) ?? {
      id: ligne.dossierId,
      nom: ligne.dossierNom === "" ? "Sans dossier" : ligne.dossierNom,
      reference: ligne.reference ?? null,
      chemise: ligne.chemise,
      minutes: 0,
      centimes: 0,
    };
    deja.minutes += ligne.minutes;
    deja.centimes += ligne.htCentimes;
    parDossier.set(ligne.dossierId, deja);
  }
  const dossiers = [...parDossier.values()].sort(
    (a, b) => b.minutes - a.minutes || a.nom.localeCompare(b.nom, "fr"),
  );
  return { nonFactureMinutes: nonFacture.minutes, nonFactureCentimes: nonFacture.htCentimes, jours, dossiers };
}

export function resumeTemps(
  lignes: readonly SaisieTemps[],
  aujourdhui: string,
): { nonFactureMinutes: number; septJoursMinutes: number } {
  const debut = decalerJour(aujourdhui, -6);
  let septJoursMinutes = 0;
  for (const ligne of lignes) {
    if (ligne.jour >= debut && ligne.jour <= aujourdhui) septJoursMinutes += ligne.minutes;
  }
  return { nonFactureMinutes: calculerNonFacture(lignes).total.minutes, septJoursMinutes };
}
