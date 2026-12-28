import type { EtatSession } from "@/lib/session/commandes";

/**
 * Écran à montrer. L'état rendu par le Rust en décide seul : la coque ne s'affiche que pour une session ouverte dont le
 * cabinet est déjà dans la base. L'état du seau PowerSync (historique compacté ou non) ne la retient pas.
 */

export type EcranPoste = "attente" | "connexion" | "verrou" | "sync-initiale" | "coque";

export function ecranDuPoste(etat: {
  /** `null` : pas encore lu. */
  session: EtatSession["etat"] | null;
  /** `null` : pas encore lu dans la base. */
  baseSynchronisee: boolean | null;
  /** Un effacement demande la base : la coque est démontée jusqu'à sa réponse. */
  baseSuspendue: boolean;
}): EcranPoste {
  if (etat.session === null) return "attente";
  if (etat.session === "verrouillee") return "verrou";
  if (etat.session !== "ouverte") return "connexion";
  if (etat.baseSuspendue || etat.baseSynchronisee === null) return "attente";
  return etat.baseSynchronisee ? "coque" : "sync-initiale";
}

/** Écrans qui lisent la base : elle ne se ferme qu'une fois qu'ils ne sont plus montés. */
export function litLaBase(ecran: EcranPoste): boolean {
  return ecran === "coque" || ecran === "sync-initiale";
}
