import type { ReactNode } from "react";
import { contenuConnexion, type EtatConnexion } from "@/onboarding/etatsConnexion";
import { fr } from "@/lib/fr";

type EcranConnexionProps = {
  etat: EtatConnexion;
  /** Reprendre sans effacer les données locales. */
  onContinuer: () => void;
  /** Champs figés de la galerie : la saisie réelle est dans `FirstLaunchFlow`, `EcranVerrou` et `InitialSyncScreen`. */
  saisieFixe?: ReactNode;
};

/** Présentation des onze états de la maquette ; le parcours réel montre ainsi le poste révoqué. */
export function EcranConnexion({ etat, onContinuer, saisieFixe }: EcranConnexionProps) {
  const contenu = contenuConnexion(etat);
  return (
    <div
      className="fond-neutre flex h-full min-h-0 flex-col items-center justify-center px-[var(--gouttiere)] py-8"
      data-testid="ecran-connexion"
      data-etat={etat}
      data-fond="neutre"
    >
      <div className="carte-connexion">
        <p className="carte-connexion__marque">{fr("LEGAL OS")}</p>
        <h1 className="carte-connexion__titre">{fr(contenu.titre)}</h1>
        <p className="mt-2 text-graphite">{fr(contenu.sousTitre)}</p>
        {contenu.alerte ? (
          <p className="message-erreur mt-4 block" role="alert" data-testid="connexion-alerte">
            <b>{fr(contenu.alerte.titre)}</b> {fr(contenu.alerte.texte)}
          </p>
        ) : null}
        {saisieFixe}
        {contenu.info ? (
          <p className="message-info mt-4" data-testid="connexion-info">
            <b>{fr(contenu.info.titre)}</b> {fr(contenu.info.texte)}
          </p>
        ) : null}
        <p className="mt-6">
          <button
            type="button"
            className="bouton bouton--prim w-full"
            data-testid="connexion-continuer"
            onClick={onContinuer}
          >
            {fr(contenu.bouton)}
          </button>
        </p>
      </div>
    </div>
  );
}
