export type PhaseChrono = "arrete" | "en-cours" | "pause" | "confirmation";

/** Instants en millisecondes. */
export type Interruption = { debut: number; fin: number };

export type EtatChrono = {
  phase: PhaseChrono;
  /** Premier départ : le temps porte ce jour-là, même enregistré plus tard. */
  commenceLe: number;
  /** Temps acquis avant `departLe`. */
  accumuleMs: number;
  /** Début du compte en cours. Lu seulement en marche. */
  departLe: number;
  /** Dernière heure lue, jamais avant `departLe`. */
  battementLe: number;
  /** Comptées d'abord ; chacune attend la réponse de l'utilisateur, la plus ancienne en premier. */
  interruptions: readonly Interruption[];
  dossierId: string | null;
  libelle: string;
};

/** Passage d'un état au suivant, à l'heure lue. */
export type TransitionChrono = (etat: EtatChrono, maintenant: number) => EtatChrono;

/** Plus long entre deux battements : le poste était en veille, la page ralentie ou l'application fermée. */
export const SEUIL_INTERRUPTION_MS = 5 * 60_000;

/** Un seul libellé par phase : « en pause » et « en cours » ne sont jamais ensemble. */
export function libellePhaseChrono(phase: PhaseChrono): string {
  if (phase === "pause") return "Chronomètre en pause";
  if (phase === "en-cours") return "Chronomètre en cours";
  if (phase === "confirmation") return "Chronomètre, à confirmer";
  return "Chronomètre";
}

export function chronoArrete(): EtatChrono {
  return { phase: "arrete", commenceLe: 0, accumuleMs: 0, departLe: 0, battementLe: 0, interruptions: [], dossierId: null, libelle: "" };
}

export function demarrerChrono(dossierId: string | null): TransitionChrono {
  return (_etat, maintenant) => ({
    ...chronoArrete(),
    phase: "en-cours",
    commenceLe: maintenant,
    departLe: maintenant,
    battementLe: maintenant,
    dossierId,
  });
}

function dureeMs(etat: EtatChrono): number {
  return etat.accumuleMs + (etat.phase === "en-cours" ? etat.battementLe - etat.departLe : 0);
}

/** Durée à la dernière heure lue. */
export function secondesChrono(etat: EtatChrono): number {
  return Math.floor(dureeMs(etat) / 1_000);
}

/**
 * Lit l'heure. La durée se mesure entre deux heures, jamais en comptant les battements. Une horloge reculée garde le
 * temps mesuré jusque-là et repart de la nouvelle heure.
 */
export const avancerChrono: TransitionChrono = (etat, maintenant) => {
  if (etat.phase !== "en-cours") return etat;
  const ecart = maintenant - etat.battementLe;
  if (ecart < 0) return { ...etat, accumuleMs: dureeMs(etat), departLe: maintenant, battementLe: maintenant };
  const lu = { ...etat, battementLe: maintenant };
  if (ecart <= SEUIL_INTERRUPTION_MS) return lu;
  return { ...lu, interruptions: [...etat.interruptions, { debut: etat.battementLe, fin: maintenant }] };
};

function figer(etat: EtatChrono, maintenant: number, phase: PhaseChrono): EtatChrono {
  const lu = avancerChrono(etat, maintenant);
  return { ...lu, accumuleMs: dureeMs(lu), phase };
}

function repartir(etat: EtatChrono, maintenant: number): EtatChrono {
  return { ...etat, phase: "en-cours", departLe: maintenant, battementLe: maintenant };
}

export const mettreEnPause: TransitionChrono = (etat, maintenant) =>
  etat.phase === "en-cours" || etat.phase === "confirmation" ? figer(etat, maintenant, "pause") : etat;

export const basculerPause: TransitionChrono = (etat, maintenant) => {
  if (etat.phase === "pause") return repartir(etat, maintenant);
  return etat.phase === "en-cours" ? mettreEnPause(etat, maintenant) : etat;
};

export const demanderArret: TransitionChrono = (etat, maintenant) =>
  etat.phase === "en-cours" || etat.phase === "pause" ? figer(etat, maintenant, "confirmation") : etat;

export const reprendreChrono: TransitionChrono = (etat, maintenant) =>
  etat.phase === "confirmation" ? repartir(etat, maintenant) : etat;

/** Réponse à la plus ancienne interruption. Seul « Ne pas la compter » retire du temps, et seulement elle. */
export function repondreInterruption(compter: boolean): TransitionChrono {
  return (etat, maintenant) => {
    const premiere = etat.interruptions[0];
    if (premiere === undefined) return etat;
    const lu = avancerChrono(etat, maintenant);
    const suite = { ...lu, interruptions: lu.interruptions.slice(1) };
    return compter ? suite : { ...suite, accumuleMs: suite.accumuleMs - (premiere.fin - premiere.debut) };
  };
}

/** Plus court : le temps de l'écriture elle-même. */
const RESTE_NEGLIGEABLE_MS = 10_000;

/** Le temps `ecrit` est enregistré : seul reste ce qui a couru pendant une écriture lente. */
export function retirerEnregistre(ecrit: EtatChrono): TransitionChrono {
  return (etat, maintenant) => {
    // Arrêté ou reparti de zéro entre-temps : ce n'est plus le temps enregistré.
    if (etat.phase === "arrete" || etat.commenceLe !== ecrit.commenceLe) return etat;
    const lu = avancerChrono(etat, maintenant);
    const reste = dureeMs(lu) - dureeMs(ecrit);
    if (reste <= RESTE_NEGLIGEABLE_MS) return chronoArrete();
    return { ...lu, commenceLe: maintenant - reste, accumuleMs: reste, departLe: lu.battementLe };
  };
}

export function choisirDossierChrono(dossierId: string): TransitionChrono {
  return (etat) => ({ ...etat, dossierId });
}

/** L'arrêt confirmé s'enregistre en minutes, au moins une. */
export function minutesConfirmees(etat: EtatChrono): number {
  return Math.max(1, Math.round(secondesChrono(etat) / 60));
}

const estNombre = (valeur: unknown): valeur is number => typeof valeur === "number" && Number.isFinite(valeur);

/** État relu du poste. `null` s'il n'a pas été écrit par le chronomètre. */
export function lireEtatChrono(texte: string): EtatChrono | null {
  let lu: Partial<Record<keyof EtatChrono, unknown>> | null;
  try {
    lu = JSON.parse(texte) as typeof lu;
  } catch {
    return null;
  }
  if (lu === null || typeof lu !== "object") return null;
  const { phase, commenceLe, accumuleMs, departLe, battementLe, interruptions, dossierId, libelle } = lu;
  if (phase !== "en-cours" && phase !== "pause" && phase !== "confirmation") return null;
  if (!estNombre(accumuleMs) || !estNombre(departLe) || !estNombre(battementLe)) return null;
  if (!Array.isArray(interruptions) || typeof libelle !== "string") return null;
  return {
    phase,
    commenceLe: estNombre(commenceLe) ? commenceLe : departLe,
    accumuleMs,
    departLe,
    battementLe: Math.max(departLe, battementLe),
    interruptions: (interruptions as Interruption[]).filter(({ debut, fin }) => estNombre(debut) && estNombre(fin)),
    dossierId: typeof dossierId === "string" ? dossierId : null,
    libelle,
  };
}
