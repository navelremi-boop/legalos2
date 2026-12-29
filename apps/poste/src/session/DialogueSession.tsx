import { useEffect, useId, useRef, useState } from "react";
import { secondesChrono, type EtatChrono } from "@/facturation/chronoTemps";
import { QuestionInterruption } from "@/facturation/QuestionInterruption";
import { fr } from "@/lib/fr";
import {
  DECONNEXION,
  EFFACEMENT,
  TEXTE_COMPTAGE,
  TEXTE_SAISIE,
  TEXTE_TEMPS_ENREGISTRE,
  TEXTE_TEMPS_GARDE,
  texteAnnexes,
  texteNonEnvoyeesDeconnexion,
  texteNonEnvoyeesEffacement,
  texteOperation,
  texteTempsEffaces,
  texteTempsEnCours,
  VERROUILLAGE,
} from "@/lib/session/textesSession";
import type { DialogueSession as EtatDialogue } from "@/session/controleurSession";

const TEXTES = { deconnexion: DECONNEXION, effacement: EFFACEMENT, verrouillage: VERROUILLAGE } as const;

type DialogueSessionProps = {
  dialogue: EtatDialogue;
  chrono: EtatChrono;
  /** Temps gardés sur ce poste, tous comptes confondus : l'effacement les supprime. */
  tempsGardes: number;
  /** La base est ouverte : le temps peut y être enregistré. */
  baseOuverte: boolean;
  onRepondreInterruption: (compter: boolean) => void;
  onConfirmer: (enregistrerTemps: boolean) => void;
  onAnnuler: () => void;
};

/**
 * Confirmation d'une déconnexion, d'un effacement ou d'un verrou qui perdrait une saisie (docs/design.md, Composants). Le reste de la page est `inert`
 * (App). Le focus s'ouvre sur le bouton sans danger ; Échap annule ; Tab reste dans la boîte.
 */
export function DialogueSession({
  dialogue,
  chrono,
  tempsGardes,
  baseOuverte,
  onRepondreInterruption,
  onConfirmer,
  onAnnuler,
}: DialogueSessionProps) {
  const { genre, saisie, comptage, enCours, erreur } = dialogue;
  const textes = TEXTES[genre];
  const [enregistrerTemps, setEnregistrerTemps] = useState(false);
  const interruption = enregistrerTemps ? chrono.interruptions[0] : undefined;
  const perteTemps = genre === "effacement" ? texteTempsEffaces(tempsGardes) : null;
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
  const attente = genre !== "verrouillage" && comptage === null;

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
          {genre === "verrouillage" ? null : (
            <p data-testid="dialogue-compte" data-lu={comptage === null ? "non" : "oui"} role="status">
              <b>{fr(nombre)}</b>
            </p>
          )}
          {annexes !== null ? <p data-testid="dialogue-annexes">{fr(annexes)}</p> : null}
          {comptage?.operations.map((operation) => (
            <p key={operation} data-testid="dialogue-operation">
              {fr(texteOperation(operation, genre === "effacement" ? genre : "deconnexion"))}
            </p>
          ))}
          {saisie && genre !== "verrouillage" ? <p data-testid="dialogue-saisie">{fr(TEXTE_SAISIE)}</p> : null}
          {perteTemps !== null ? <p data-testid="dialogue-chronometre">{fr(perteTemps)}</p> : null}
          {genre === "deconnexion" && chrono.phase !== "arrete" ? (
            <div className="dialogue-session__temps" data-testid="dialogue-chronometre">
              <p>{fr(texteTempsEnCours(secondesChrono(chrono)))}</p>
              {baseOuverte ? (
                <div className="segment" role="group" aria-label={fr("Temps du chronomètre")}>
                  <button
                    type="button"
                    aria-pressed={!enregistrerTemps}
                    data-testid="dialogue-temps-garder"
                    disabled={enCours}
                    onClick={() => {
                      setEnregistrerTemps(false);
                    }}
                  >
                    {fr("Le garder")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={enregistrerTemps}
                    data-testid="dialogue-temps-enregistrer"
                    disabled={enCours}
                    onClick={() => {
                      setEnregistrerTemps(true);
                    }}
                  >
                    {fr("Enregistrer ce temps")}
                  </button>
                </div>
              ) : null}
              <p>{fr(enregistrerTemps ? TEXTE_TEMPS_ENREGISTRE : TEXTE_TEMPS_GARDE)}</p>
              {interruption !== undefined ? (
                <QuestionInterruption interruption={interruption} onRepondre={onRepondreInterruption} />
              ) : null}
            </div>
          ) : null}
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
            className={genre === "deconnexion" ? "bouton bouton--prim" : "bouton bouton--danger"}
            data-testid="dialogue-confirmer"
            disabled={enCours || attente || interruption !== undefined}
            onClick={() => {
              onConfirmer(enregistrerTemps);
            }}
          >
            {fr(enCours ? textes.enCours : textes.confirmer)}
          </button>
        </div>
      </div>
    </div>
  );
}
