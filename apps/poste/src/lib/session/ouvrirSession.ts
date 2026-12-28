import { codeErreur, type FichierAnnexe, type Ouverture } from "@/lib/session/commandes";
import { texteAutreCompte, texteAutreCompteAnnexes, texteErreurSession } from "@/lib/session/textesSession";

/**
 * Ouvre la session de ce poste après une connexion acceptée par l'instance. Le Rust contrôle le compte ; ici, on décide
 * de la suite quand les données du poste sont à un autre compte : tout est envoyé et rien d'autre ne serait perdu, elles
 * sont effacées puis la session s'ouvre ; sinon la connexion est refusée et rien n'est touché.
 */

export type DependancesOuverture = {
  ouvrir: () => Promise<Ouverture>;
  fermer: () => Promise<void>;
  annexes: () => Promise<readonly FichierAnnexe[]>;
  effacer: () => Promise<void>;
  /** Range l'adresse et l'e-mail pour la prochaine connexion. Appelé après l'ouverture seulement. */
  ranger: () => void;
  /** Un effacement a été demandé depuis le chargement de la page : sa mémoire peut en garder les données. */
  memoirePerimee: () => boolean;
  /** Vide la mémoire de la page. Toujours en dernier. */
  recharger: () => void;
};

export type ResultatOuverture =
  | { ok: true; rechargee: boolean }
  /**
   * `effacementOffert` : personne ne peut envoyer ces données, leur compte n'est pas connu. L'effacement confirmé est la
   * seule issue. Un propriétaire connu garde les siennes : rien n'est alors proposé.
   */
  | { ok: false; message: string; effacementOffert: boolean };

function refuser(message: string, effacementOffert = false): ResultatOuverture {
  return { ok: false, message, effacementOffert };
}

function terminer(deps: DependancesOuverture, effacementAcheve: boolean): ResultatOuverture {
  deps.ranger();
  if (!effacementAcheve && !deps.memoirePerimee()) return { ok: true, rechargee: false };
  deps.recharger();
  return { ok: true, rechargee: true };
}

/** Une entrée du trousseau lisible mais sans session utilisable bloque l'ouverture : elle est fermée d'abord. */
async function ouvrirApresFermeture(deps: DependancesOuverture): Promise<Ouverture> {
  try {
    return await deps.ouvrir();
  } catch (erreur) {
    if (codeErreur(erreur) !== "session_existante") throw erreur;
    await deps.fermer();
    return deps.ouvrir();
  }
}

export async function ouvrirSession(deps: DependancesOuverture): Promise<ResultatOuverture> {
  try {
    const premiere = await ouvrirApresFermeture(deps);
    if (premiere.resultat === "ouverte") return terminer(deps, premiere.effacement_acheve);
    const { connu, non_envoyees: nonEnvoyees } = premiere;
    if (nonEnvoyees !== 0) return refuser(texteAutreCompte({ connu, nonEnvoyees }), !connu);
    const annexes = await deps.annexes().then(
      (liste) => liste.length,
      () => null,
    );
    if (annexes !== 0) return refuser(texteAutreCompteAnnexes({ connu, annexes }), !connu);
  } catch (erreur) {
    return refuser(texteErreurSession(codeErreur(erreur)));
  }

  try {
    await deps.effacer();
  } catch (erreur) {
    // L'effacement rend une phrase, pas un code.
    const phrase = codeErreur(erreur);
    return refuser(phrase === "" ? texteErreurSession("") : phrase);
  }
  try {
    const seconde = await deps.ouvrir();
    if (seconde.resultat !== "ouverte") {
      return refuser(texteAutreCompte({ connu: seconde.connu, nonEnvoyees: null }), !seconde.connu);
    }
  } catch (erreur) {
    return refuser(texteErreurSession(codeErreur(erreur)));
  }
  return terminer(deps, true);
}
