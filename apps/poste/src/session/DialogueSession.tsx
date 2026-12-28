import { useEffect, useId, useRef } from "react";
import { fr } from "@/lib/fr";
import {
  DECONNEXION,
  EFFACEMENT,
  TEXTE_CHRONOMETRE,
  TEXTE_COMPTAGE,
  texteAnnexes,
  texteNonEnvoyeesDeconnexion,
  texteNonEnvoyeesEffacement,
  texteOperation,
} from "@/lib/session/textesSession";
import type { DialogueSession as EtatDialogue } from "@/session/controleurSession";

type DialogueSessionProps = {
  dialogue: EtatDialogue;
  chronoEnCours: boolean;
  onConfirmer: () => void;
  onAnnuler: () => void;
};

/**
 * Confirmation d'une déconnexion ou d'un effacement (docs/design.md, Composants). Le reste de la page est `inert`
 * (App). Le focus s'ouvre sur le bouton sans danger ; Échap annule ; Tab reste dans la boîte.
 */
export function DialogueSession({ dialogue, chronoEnCours, onConfirmer, onAnnuler }: DialogueSessionProps) {
  const { genre, comptage, enCours, erreur } = dialogue;
  const textes = genre === "effacement" ? EFFACEMENT : DECONNEXION;
  const carte = useRef<HTMLDivElement>(null);
  const sansDanger = useRef<HTMLButtonElement>(null);
  const annuler = useRef(onAnnuler);
  const idTitre = useId();
  const idTexte = useId();

  useEffect(() => {
    annuler.current = onAnnuler;
  }, [onAnnuler]);

  useEffect(() => {
    const precedent = document.activeElement;
    const surTouche = (event: KeyboardEvent) => {
      // Les raccourcis de la coque ne doivent pas agir derrière la boîte.
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        annuler.current();
        return;
      }
      if (event.key !== "Tab") return;
      event.preventDefault();
      const boutons = [...(carte.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") ?? [])];
      const rang = boutons.findIndex((bouton) => bouton === document.activeElement);
      const pas = event.shiftKey ? -1 : 1;
      const suivant = rang === -1 ? 0 : (rang + pas + boutons.length) % boutons.length;
      (boutons[suivant] ?? carte.current)?.focus();
    };
    window.addEventListener("keydown", surTouche, true);
    return () => {
      window.removeEventListener("keydown", surTouche, true);
      if (precedent instanceof HTMLElement && precedent.isConnected) precedent.focus();
    };
  }, []);

  useEffect(() => {
    (enCours ? carte.current : sansDanger.current)?.focus();
  }, [enCours, genre]);

  const annexes = genre === "effacement" && comptage !== null ? texteAnnexes(comptage.annexes) : null;
  const nombre =
    comptage === null
      ? TEXTE_COMPTAGE
      : genre === "effacement"
        ? texteNonEnvoyeesEffacement(comptage.nonEnvoyees)
        : texteNonEnvoyeesDeconnexion(comptage.nonEnvoyees);

  return (
    <div className="panneau-modal dialogue-session" data-testid="dialogue-session" data-genre={genre}>
      <div
        ref={carte}
        className="panneau-modal__carte"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={idTitre}
        aria-describedby={idTexte}
        aria-busy={enCours}
        tabIndex={-1}
      >
        <h2 id={idTitre} className="dialogue-session__titre">
          {fr(textes.titre)}
        </h2>
        <div id={idTexte} className="dialogue-session__texte">
          <p>{fr(textes.texte)}</p>
          <p data-testid="dialogue-compte" data-lu={comptage === null ? "non" : "oui"} role="status">
            <b>{fr(nombre)}</b>
          </p>
          {annexes !== null ? <p data-testid="dialogue-annexes">{fr(annexes)}</p> : null}
          {comptage?.operations.map((operation) => (
            <p key={operation} data-testid="dialogue-operation">
              {fr(texteOperation(operation, genre))}
            </p>
          ))}
          {chronoEnCours ? <p data-testid="dialogue-chronometre">{fr(TEXTE_CHRONOMETRE)}</p> : null}
        </div>
        {erreur !== null ? (
          <p className="message-erreur" role="alert" data-testid="dialogue-erreur">
            {fr(erreur)}
          </p>
        ) : null}
        <div className="dialogue-session__actions">
          <button
            ref={sansDanger}
            type="button"
            className="bouton"
            data-testid="dialogue-annuler"
            disabled={enCours}
            onClick={onAnnuler}
          >
            {fr(textes.annuler)}
          </button>
          <button
            type="button"
            className={genre === "effacement" ? "bouton bouton--danger" : "bouton bouton--prim"}
            data-testid="dialogue-confirmer"
            disabled={enCours || comptage === null}
            onClick={onConfirmer}
          >
            {fr(enCours ? textes.enCours : textes.confirmer)}
          </button>
        </div>
      </div>
    </div>
  );
}
