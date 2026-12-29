import { useEffect, useState } from "react";
import { aSurveiller, estEcheance, estFait, libelleEcart } from "@/agenda/aSurveiller";
import {
  convertirEnEcheance,
  marquerFait,
  modifierElementAgenda,
  recalculerEcheance,
  retirerEcheance,
} from "@/agenda/ecrireAgenda";
import { FormulaireElement } from "@/agenda/FormulaireElement";
import { composantesAffichees } from "@/agenda/fuseauParis";
import { libelleQuand, libelleType } from "@/agenda/libellesAgenda";
import type { LigneAgenda } from "@/agenda/lireAgenda";
import { libelleRappel, saisieDe, type SaisieElement } from "@/agenda/saisieElement";
import {
  AUGMENTATIONS,
  augmentationRetenue,
  changementDeDate,
  dureeEnLettres,
  etatCalcul,
  moisEnLettres,
} from "@/delais/echeanceCalculee";
import { formatDateActe, formatDateLongue } from "@/lib/format";
import { fr } from "@/lib/fr";
import { libelleReferenceDossier } from "@/lib/referenceDossier";

type Mode = "lire" | "modifier" | "recalculer" | "convertir" | "supprimer";

type FicheElementProps = {
  ligne: LigneAgenda;
  dossier?: { nom: string; reference: string | null };
  aujourdhui: string;
  onOuvrirDossier?: () => void;
  /** Une saisie est ouverte dans la fiche : l'agenda la garde affichée, même si l'élément change de jour. */
  onSaisie?: (ouverte: boolean) => void;
  /** L'élément a changé de jour : l'agenda le suit. */
  onJour: (jour: string) => void;
  /** L'élément vient d'être écrit ; phrase à annoncer. */
  onChange: (texte: string) => void;
};

/** « mercredi 30 décembre », avec l'année si ce n'est pas l'année en cours. */
function dateLongue(jour: string, aujourdhui: string): string {
  const annee = jour.slice(0, 4);
  return annee === aujourdhui.slice(0, 4) ? formatDateLongue(jour) : `${formatDateLongue(jour)} ${annee}`;
}

/** Détail d'un élément et ses commandes : le seul endroit où l'on agit sur lui. */
export function FicheElement({ ligne, dossier, aujourdhui, onOuvrirDossier, onSaisie, onJour, onChange }: FicheElementProps) {
  const [mode, setMode] = useState<Mode>("lire");
  const enSaisie = mode !== "lire";
  useEffect(() => {
    onSaisie?.(enSaisie);
    return () => onSaisie?.(false);
  }, [enSaisie, onSaisie]);
  const [calculOuvert, setCalculOuvert] = useState(false);
  const [erreur, setErreur] = useState("");
  const echeance = estEcheance(ligne);
  const calculee = (ligne.origine_calcul ?? "") !== "";
  const faite = estFait(ligne);
  const mur = composantesAffichees(ligne.debut);
  const surveille = aSurveiller([ligne], aujourdhui)[0];
  const calcul = calculee ? etatCalcul(ligne) : null;
  const rappel = libelleRappel(ligne.debut, ligne.rappel_le, Number(aujourdhui.slice(0, 4)));

  function agir(action: Promise<void>, message: string) {
    setErreur("");
    action.then(
      () => {
        setMode("lire");
        onChange(message);
      },
      (err: unknown) => {
        setErreur(err instanceof Error ? err.message : "Modification impossible.");
      },
    );
  }

  function phraseAConfirmer(saisie: SaisieElement): string | null {
    if (!changementDeDate(ligne, saisie.jour).aConfirmer) return null;
    if (augmentationRetenue(ligne) === null) {
      return "Cette date vient d'un calcul dont l'augmentation pour distance n'a pas été enregistrée : l'application ne peut pas vérifier que la nouvelle date y correspond.";
    }
    const ancienne = mur === null ? "illisible" : dateLongue(mur.jour, aujourdhui);
    return `Cette date vient d'un calcul. Ancienne date : ${ancienne}. Nouvelle date : ${dateLongue(saisie.jour, aujourdhui)}. Elle ne correspondra plus au calcul.`;
  }

  if (mode === "modifier") {
    const note = echeance && !calculee ? `, note : ${ligne.note ?? "aucune"}` : "";
    const enregistre = `« ${ligne.titre} », ${libelleQuand(ligne.debut, aujourdhui)}, rappel : ${(rappel ?? "aucun").toLowerCase()}${note}`;
    return (
      <div data-testid="agenda-fiche" data-id={ligne.id}>
        <h2 className="feuille-titre mb-3">{fr("Modifier l'élément")}</h2>
        <FormulaireElement
          prefixe="agenda-mod"
          initiale={saisieDe(ligne)}
          avecNote={echeance && !calculee}
          rappelGarde={rappel}
          libelleEnvoi="Enregistrer"
          aConfirmer={phraseAConfirmer}
          enregistre={enregistre}
          onEnregistrer={async (saisie) => {
            onJour(await modifierElementAgenda(ligne, saisie));
            setMode("lire");
            onChange("Élément modifié.");
          }}
          onAnnuler={() => {
            setMode("lire");
          }}
        />
      </div>
    );
  }

  const chips = [calculee ? "Calculée" : "", faite ? "Faite" : ""].filter((chip) => chip !== "");
  return (
    <div data-testid="agenda-fiche" data-id={ligne.id}>
      <p className="mb-1 flex flex-wrap items-center gap-y-1 text-[length:var(--font-size-dense)] font-bold text-graphite">
        {fr(libelleType(ligne))}
        {chips.map((chip) => (
          <span key={chip} className="pastille-calcule">
            {fr(chip)}
          </span>
        ))}
      </p>
      <h2 className="feuille-titre">{fr(ligne.titre)}</h2>
      {mur === null ? (
        <p className="message-erreur my-3">{fr("Date illisible, à corriger")}</p>
      ) : (
        <p className="agenda-fiche__quand" data-testid="agenda-fiche-quand">
          {fr(libelleQuand(ligne.debut, aujourdhui))}
        </p>
      )}
      {surveille ? (
        <p
          className="texte-ecart mb-3 font-bold"
          data-testid="agenda-fiche-ecart"
          data-urgent={surveille.urgent ? "true" : "false"}
        >
          {fr(libelleEcart(surveille.jours))}
        </p>
      ) : null}
      <dl className="fiche-infos my-3">
        {dossier ? (
          <div>
            <dt>{fr("Dossier")}</dt>
            <dd>
              {fr(dossier.nom)}{" "}
              {dossier.reference ? (
                <span className="chiffres-reference whitespace-nowrap">{fr(libelleReferenceDossier(dossier.reference))}</span>
              ) : null}
            </dd>
          </div>
        ) : null}
        <div>
          <dt>{fr("Rappel")}</dt>
          <dd data-testid="agenda-rappel-affiche">{fr(rappel ?? "Aucun")}</dd>
        </div>
      </dl>

      {calcul?.etat === "perimee" ? (
        <p className="message-erreur mb-3" role="status" data-testid="echeance-perimee">
          {fr(
            calcul.attendue === null
              ? "Échéance périmée : elle ne correspond pas à son calcul."
              : `Échéance périmée, attendue le ${dateLongue(calcul.attendue, aujourdhui)}.`,
          )}
        </p>
      ) : null}
      {calcul?.etat === "manuelle" ? (
        <p className="message-attention mb-3" role="status" data-testid="echeance-date-modifiee">
          {fr("Date modifiée, ne correspond plus au calcul")}
        </p>
      ) : null}

      {calcul ? (
        <section className="agenda-carte mb-3">
          <h3 className="agenda-carte__titre">{fr("Calculée par le moteur de délais")}</h3>
          <p className="flex flex-wrap gap-x-4 gap-y-1">
            <button
              type="button"
              className="lien-action"
              data-testid="echeance-voir-calcul"
              aria-expanded={calculOuvert}
              onClick={() => {
                setCalculOuvert((actuel) => !actuel);
              }}
            >
              {fr(calculOuvert ? "Masquer le calcul" : "Voir le calcul")}
            </button>
            {mode === "recalculer" ? null : (
              <button
                type="button"
                className="lien-action"
                data-testid="echeance-recalculer"
                onClick={() => {
                  setMode("recalculer");
                }}
              >
                {fr("Recalculer")}
              </button>
            )}
          </p>
          {calculOuvert ? <Calcul ligne={ligne} attendue={calcul.attendue} aujourdhui={aujourdhui} /> : null}
          {mode === "recalculer" ? (
            <Recalcul
              ligne={ligne}
              onRecalculer={(origine, augmentation) => {
                agir(recalculerEcheance(ligne, origine, augmentation).then(onJour), "Échéance recalculée.");
              }}
              onAnnuler={() => {
                setMode("lire");
                setErreur("");
              }}
            />
          ) : null}
        </section>
      ) : null}
      {echeance && !calculee ? (
        <section className="agenda-carte mb-3" data-testid="echeance-saisie">
          <h3 className="agenda-carte__titre">{fr("Échéance saisie à la main")}</h3>
          {ligne.note ? <p className="whitespace-pre-line">{fr(ligne.note)}</p> : null}
        </section>
      ) : null}
      {mode === "convertir" ? (
        <Conversion
          onConvertir={(note) => {
            agir(convertirEnEcheance(ligne.id, note), "La tâche est devenue une échéance.");
          }}
          onAnnuler={() => {
            setMode("lire");
          }}
        />
      ) : null}
      {erreur !== "" ? (
        <p className="message-erreur mb-3" role="alert" data-testid="agenda-fiche-erreur">
          {fr(erreur)}
        </p>
      ) : null}

      {mode === "supprimer" ? (
        <div className="message-attention flex-col" data-testid="agenda-suppression">
          <b>{fr(echeance ? "Supprimer cette échéance ?" : "Supprimer cet élément ?")}</b>
          {calculee ? (
            <p>
              {fr(
                "Elle a été calculée par le moteur de délais. La supprimer ne supprime pas le délai légal : la suppression est consignée avec votre nom et l'heure.",
              )}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="bouton bouton--danger"
              data-testid="agenda-supprimer-confirmer"
              onClick={() => {
                agir(retirerEcheance(ligne.id), "Élément supprimé.");
              }}
            >
              {fr("Confirmer la suppression")}
            </button>
            <button
              type="button"
              className="bouton"
              onClick={() => {
                setMode("lire");
              }}
            >
              {fr("Garder")}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-4 flex flex-wrap gap-2">
          {echeance || ligne.type_element === "tache" ? (
            <button
              type="button"
              className="bouton bouton--prim"
              data-testid="agenda-fait"
              onClick={() => {
                agir(marquerFait(ligne.id, !faite), faite ? "Remise à faire." : "Marquée comme faite.");
              }}
            >
              {fr(faite ? "Remettre à faire" : "Marquer comme faite")}
            </button>
          ) : null}
          {onOuvrirDossier ? (
            <button type="button" className="bouton" onClick={onOuvrirDossier}>
              {fr("Ouvrir le dossier")}
            </button>
          ) : null}
          <button
            type="button"
            className="bouton"
            data-testid="agenda-modifier"
            onClick={() => {
              setMode("modifier");
            }}
          >
            {fr("Modifier")}
          </button>
          {ligne.type_element === "tache" && !echeance && !faite && mode !== "convertir" ? (
            <button
              type="button"
              className="bouton"
              data-testid="agenda-en-faire-echeance"
              onClick={() => {
                setMode("convertir");
              }}
            >
              {fr("En faire une échéance")}
            </button>
          ) : null}
          <button
            type="button"
            className="bouton"
            data-testid="agenda-fiche-supprimer"
            onClick={() => {
              setMode("supprimer");
            }}
          >
            {fr("Supprimer")}
          </button>
        </div>
      )}
    </div>
  );
}

function Calcul({ ligne, attendue, aujourdhui }: { ligne: LigneAgenda; attendue: string | null; aujourdhui: string }) {
  const augmentation = augmentationRetenue(ligne);
  const lignes = [
    ["Point de départ", formatDateActe(ligne.origine_calcul ?? "")],
    ["Délai", dureeEnLettres(ligne)],
    ...(augmentation === 0 ? [] : [["Pour la distance", augmentation === null ? "non enregistrée" : `${moisEnLettres(augmentation)} de plus`]]),
    ...(attendue === null ? [] : [["Échéance", dateLongue(attendue, aujourdhui)]]),
  ];
  return (
    <dl className="fiche-infos mt-2" data-testid="echeance-calcul">
      {lignes.map(([libelle, valeur]) => (
        <div key={libelle}>
          <dt>{fr(libelle ?? "")}</dt>
          <dd>{fr(valeur ?? "")}</dd>
        </div>
      ))}
    </dl>
  );
}

function Recalcul({
  ligne,
  onRecalculer,
  onAnnuler,
}: {
  ligne: LigneAgenda;
  onRecalculer: (origine: string, augmentation: number) => void;
  onAnnuler: () => void;
}) {
  const [reprise, setReprise] = useState<string | null>(null);
  const origine = reprise ?? ligne.origine_calcul ?? "";
  const connue = augmentationRetenue(ligne);
  const [choisie, setChoisie] = useState("");
  return (
    <form
      className="mt-3"
      onSubmit={(event) => {
        event.preventDefault();
        onRecalculer(origine, connue ?? Number(choisie));
      }}
    >
      <label className="etiquette-champ" htmlFor="echeance-origine">
        {fr("Point de départ")}
      </label>
      <input
        id="echeance-origine"
        type="date"
        required
        className="champ mb-3"
        value={origine}
        onChange={(event) => {
          setReprise(event.target.value);
        }}
      />
      {connue === null ? (
        <>
          <label className="etiquette-champ" htmlFor="echeance-augmentation">
            {fr("Augmentation pour distance")}
          </label>
          <select
            id="echeance-augmentation"
            required
            className="champ mb-3"
            value={choisie}
            onChange={(event) => {
              setChoisie(event.target.value);
            }}
          >
            <option value="">{fr("Choisir : elle n'a pas été enregistrée")}</option>
            {AUGMENTATIONS.map((mois) => (
              <option key={mois} value={String(mois)}>
                {fr(mois === 0 ? "Aucune" : `${moisEnLettres(mois)} de plus`)}
              </option>
            ))}
          </select>
        </>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="bouton bouton--prim" data-testid="echeance-recalcul-valider">
          {fr("Recalculer l'échéance")}
        </button>
        <button type="button" className="bouton" onClick={onAnnuler}>
          {fr("Annuler")}
        </button>
      </div>
    </form>
  );
}

function Conversion({ onConvertir, onAnnuler }: { onConvertir: (note: string) => void; onAnnuler: () => void }) {
  const [note, setNote] = useState("");
  return (
    <form
      className="agenda-carte mb-3"
      onSubmit={(event) => {
        event.preventDefault();
        onConvertir(note);
      }}
    >
      <h3 className="agenda-carte__titre">{fr("En faire une échéance")}</h3>
      <label className="etiquette-champ" htmlFor="agenda-conversion-note">
        {fr("Note, facultative")}
      </label>
      <textarea
        id="agenda-conversion-note"
        rows={2}
        className="champ mb-3"
        placeholder={fr("Calendrier de procédure du 8 septembre 2026")}
        value={note}
        onChange={(event) => {
          setNote(event.target.value);
        }}
      />
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="bouton bouton--prim" data-testid="agenda-convertir">
          {fr("Convertir")}
        </button>
        <button type="button" className="bouton" onClick={onAnnuler}>
          {fr("Annuler")}
        </button>
      </div>
    </form>
  );
}
