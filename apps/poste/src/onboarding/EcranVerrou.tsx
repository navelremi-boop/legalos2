import { useEffect, useRef, useState, type SubmitEvent } from "react";
import { fr } from "@/lib/fr";
import { contenuConnexion } from "@/onboarding/etatsConnexion";

type EcranVerrouProps = {
  erreur: string | null;
  enCours: boolean;
  onDeverrouiller: (motDePasse: string) => void;
  onDeconnecter: () => void;
};

/**
 * Application verrouillée : même carte que l'écran de connexion. Ni nom, ni cabinet : la base est fermée, rien de ce
 * qu'elle contient ne s'affiche avant le contrôle du mot de passe.
 */
export function EcranVerrou({ erreur, enCours, onDeverrouiller, onDeconnecter }: EcranVerrouProps) {
  const contenu = contenuConnexion("verrou");
  const champ = useRef<HTMLInputElement>(null);
  const [motDePasse, setMotDePasse] = useState("");
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    // À l'ouverture, puis après chaque essai refusé.
    if (!enCours) champ.current?.focus();
  }, [enCours]);

  const soumettre = (event: SubmitEvent) => {
    event.preventDefault();
    if (enCours) return;
    onDeverrouiller(motDePasse);
    setMotDePasse("");
    setVisible(false);
  };

  return (
    <div
      className="fond-neutre flex min-h-screen flex-col items-center justify-center px-[var(--gouttiere)] py-8"
      data-testid="ecran-connexion"
      data-etat="verrou"
      data-fond="neutre"
    >
      <form className="carte-connexion" onSubmit={soumettre} noValidate>
        <p className="carte-connexion__marque">{fr("LEGAL OS")}</p>
        <h1 className="carte-connexion__titre">{fr(contenu.titre)}</h1>
        <p className="mt-2 text-graphite">{fr(contenu.sousTitre)}</p>
        {erreur !== null ? (
          <p id="verrou-erreur" className="message-erreur mt-4" role="alert" data-testid="verrou-erreur">
            {fr(erreur)}
          </p>
        ) : null}
        <label className="etiquette-champ mt-4" htmlFor="connexion-deverrouiller">
          {fr("Mot de passe")}
        </label>
        <div className="champ-secret">
          <input
            ref={champ}
            id="connexion-deverrouiller"
            type={visible ? "text" : "password"}
            className="champ"
            autoComplete="current-password"
            autoCapitalize="off"
            spellCheck={false}
            value={motDePasse}
            aria-invalid={erreur !== null}
            aria-describedby={erreur !== null ? "verrou-erreur" : undefined}
            onChange={(event) => {
              setMotDePasse(event.target.value);
            }}
          />
          <button
            type="button"
            className="bouton bouton--discret bouton--petit"
            data-testid="verrou-afficher"
            aria-controls="connexion-deverrouiller"
            onClick={() => {
              setVisible((actuel) => !actuel);
              champ.current?.focus();
            }}
          >
            {fr(visible ? "Masquer" : "Afficher")}
          </button>
        </div>
        <button
          type="submit"
          className="bouton bouton--prim mt-6 w-full"
          data-testid="connexion-continuer"
          disabled={enCours}
        >
          {fr(enCours ? "Vérification" : contenu.bouton)}
        </button>
        <p className="mt-4">
          <button type="button" className="lien-action" data-testid="verrou-deconnecter" onClick={onDeconnecter}>
            {fr("Se déconnecter")}
          </button>
        </p>
      </form>
    </div>
  );
}
