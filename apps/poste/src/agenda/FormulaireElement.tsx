import { useState, type SubmitEvent } from "react";
import type { TypeAgenda } from "@/agenda/ecrireAgenda";
import {
  abandonner,
  champsDevances,
  DELAIS_RAPPEL,
  EDITION_VIDE,
  RAPPEL_GARDE,
  saisieEnCours,
  toucher,
  type SaisieElement,
} from "@/agenda/saisieElement";
import { ChoixDossier } from "@/dossiers/ChoixDossier";
import type { DossierChoix } from "@/dossiers/rechercheDossier";
import { fr } from "@/lib/fr";

const TYPES: { id: TypeAgenda; libelle: string; exemple: string }[] = [
  { id: "audience", libelle: "Audience", exemple: "Audience de mise en état" },
  { id: "rendez_vous", libelle: "Rendez-vous", exemple: "Rendez-vous avec le client" },
  { id: "tache", libelle: "Tâche", exemple: "Relire le projet d'acte" },
  { id: "echeance", libelle: "Échéance", exemple: "Conclusions en réplique" },
];

export type ElementSaisi = SaisieElement & { type: TypeAgenda; dossierId: string };

type FormulaireElementProps = {
  /** Préfixe des identifiants : le formulaire de création et celui de la fiche peuvent être ensemble dans la page. */
  prefixe: "agenda" | "agenda-mod";
  /** Valeurs de l'élément, relues pendant la saisie : un champ non repris suit ce qui arrive d'un autre poste. */
  initiale: SaisieElement;
  /** Création seulement : le type et le dossier d'un élément existant ne se changent pas ici. */
  dossiers?: DossierChoix[];
  avecNote?: boolean;
  /** Rappel hors de la liste, montré tel quel. */
  rappelGarde?: string | null;
  libelleEnvoi: string;
  /** Phrase à confirmer avant d'enregistrer ; `null` : rien à confirmer. */
  aConfirmer?: (saisie: SaisieElement) => string | null;
  /** Valeurs enregistrées entre-temps par un autre poste, en clair. */
  enregistre?: string;
  onEnregistrer: (saisi: ElementSaisi) => Promise<void>;
  onAnnuler?: () => void;
};

/** Saisie d'un élément d'agenda : la même pour « Nouvel élément » et « Modifier ». Date et heure sont celles de Paris. */
export function FormulaireElement({
  prefixe,
  initiale,
  dossiers,
  avecNote = false,
  rappelGarde,
  libelleEnvoi,
  aConfirmer,
  enregistre = "",
  onEnregistrer,
  onAnnuler,
}: FormulaireElementProps) {
  const [rattachement, setRattachement] = useState<{ type: TypeAgenda; dossierId: string }>({ type: "audience", dossierId: "" });
  const [edition, setEdition] = useState(EDITION_VIDE);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [erreur, setErreur] = useState("");
  const [enCours, setEnCours] = useState(false);
  const creation = dossiers !== undefined;
  const id = (champ: string) => `${prefixe}-${champ}`;
  const saisi: ElementSaisi = { ...saisieEnCours(edition, initiale), ...rattachement };
  const devances = champsDevances(edition, initiale);
  const oublierReponses = () => {
    setConfirmation(null);
    setErreur("");
  };
  const poser = (champs: Partial<SaisieElement>) => {
    setEdition((actuelle) => toucher(actuelle, initiale, champs));
    oublierReponses();
  };
  const rattacher = (champs: Partial<typeof rattachement>) => {
    setRattachement((actuel) => ({ ...actuel, ...champs }));
    oublierReponses();
  };

  async function enregistrer() {
    setEnCours(true);
    try {
      await onEnregistrer(saisi);
    } catch (err) {
      setErreur(err instanceof Error ? err.message : "Enregistrement impossible.");
    } finally {
      setEnCours(false);
    }
  }

  function soumettre(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creation && saisi.dossierId === "") {
      setErreur("Choisissez un dossier.");
      return;
    }
    const phrase = aConfirmer?.(saisi) ?? null;
    if (phrase !== null) setConfirmation(phrase);
    else void enregistrer();
  }

  return (
    <form data-testid={creation ? "agenda-panneau-creation" : "agenda-modifier-form"} onSubmit={soumettre}>
      {creation ? (
        <>
          <label className="etiquette-champ" htmlFor={id("type")}>
            {fr("Type")}
          </label>
          <select
            id={id("type")}
            className="champ mb-4"
            value={saisi.type}
            onChange={(event) => {
              const type = TYPES.find((t) => t.id === event.target.value)?.id;
              if (type !== undefined) rattacher({ type });
            }}
          >
            {TYPES.map((type) => (
              <option key={type.id} value={type.id}>
                {fr(type.libelle)}
              </option>
            ))}
          </select>
          <label className="etiquette-champ" htmlFor={`${id("dossier")}-recherche`}>
            {fr("Dossier")}
          </label>
          <div className="mb-4">
            <ChoixDossier
              id={id("dossier")}
              name="dossier_id"
              testId={id("dossier")}
              support="champ"
              dossiers={dossiers}
              valeur={saisi.dossierId}
              onChange={(dossierId) => {
                rattacher({ dossierId });
              }}
            />
          </div>
        </>
      ) : null}
      <label className="etiquette-champ" htmlFor={id("titre")}>
        {fr("Titre")}
      </label>
      <input
        id={id("titre")}
        required
        placeholder={creation ? fr(`Exemple : ${TYPES.find((t) => t.id === saisi.type)?.exemple ?? ""}`) : undefined}
        className="champ mb-4"
        value={saisi.titre}
        onChange={(event) => {
          poser({ titre: event.target.value });
        }}
      />
      <div className="mb-4 grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-2">
        <div>
          <label className="etiquette-champ" htmlFor={id("date")}>
            {fr("Date")}
          </label>
          <input
            id={id("date")}
            type="date"
            required
            className="champ"
            value={saisi.jour}
            onChange={(event) => {
              poser({ jour: event.target.value });
            }}
          />
        </div>
        <div>
          <label className="etiquette-champ" htmlFor={id("heure")}>
            {fr("Heure")}
          </label>
          <input
            id={id("heure")}
            type="time"
            required
            className="champ"
            value={saisi.heure}
            onChange={(event) => {
              poser({ heure: event.target.value });
            }}
          />
        </div>
      </div>
      <label className="etiquette-champ" htmlFor={id("rappel")}>
        {fr("Rappel")}
      </label>
      <select
        id={id("rappel")}
        className="champ mb-4"
        value={saisi.rappel}
        onChange={(event) => {
          poser({ rappel: event.target.value });
        }}
      >
        {initiale.rappel === RAPPEL_GARDE || saisi.rappel === RAPPEL_GARDE ? <option value={RAPPEL_GARDE}>{fr(rappelGarde ?? "")}</option> : null}
        {DELAIS_RAPPEL.map((delai) => (
          <option key={delai.id} value={delai.id}>
            {fr(delai.libelle)}
          </option>
        ))}
      </select>
      {avecNote || (creation && saisi.type === "echeance") ? (
        <>
          <label className="etiquette-champ" htmlFor={id("note")}>
            {fr("Note, facultative")}
          </label>
          <textarea
            id={id("note")}
            rows={2}
            className="champ mb-4"
            placeholder={fr("Calendrier de procédure du 8 septembre 2026")}
            value={saisi.note}
            onChange={(event) => {
              poser({ note: event.target.value });
            }}
          />
        </>
      ) : null}
      {creation ? (
        <p className="mb-4 text-[length:var(--font-size-meta)] text-graphite">
          {fr("Une échéance de procédure se calcule avec « Calculer un délai », pour garder le lien vers son calcul.")}
        </p>
      ) : null}
      {devances.length > 0 ? (
        <div className="message-attention mb-4 flex-col" role="alert" data-testid={id("devance")}>
          <p>{fr(`Modifié entre-temps sur un autre poste. Valeurs enregistrées : ${enregistre}.`)}</p>
          <button
            type="button"
            className="bouton"
            data-testid={id("reprendre")}
            onClick={() => {
              setEdition(abandonner(edition, devances));
              oublierReponses();
            }}
          >
            {fr("Reprendre ces valeurs")}
          </button>
        </div>
      ) : null}
      {erreur !== "" ? (
        <p className="message-erreur mb-4" role="alert" data-testid={id("erreur")}>
          {fr(erreur)}
        </p>
      ) : null}
      {confirmation !== null ? (
        <div className="message-attention mb-4 flex-col" role="alert" data-testid={id("confirmation")}>
          <p>{fr(confirmation)}</p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="bouton bouton--prim"
              data-testid={id("confirmer")}
              disabled={enCours}
              onClick={() => void enregistrer()}
            >
              {fr("Changer la date")}
            </button>
            <button
              type="button"
              className="bouton"
              data-testid={id("garder")}
              onClick={() => {
                setEdition(abandonner(edition, ["jour"]));
                oublierReponses();
              }}
            >
              {fr("Garder l'ancienne")}
            </button>
          </div>
        </div>
      ) : (
        <div className="formulaire-actions">
          <button type="submit" className="bouton bouton--prim" data-testid={id(creation ? "ajouter" : "enregistrer")} disabled={enCours}>
            {fr(libelleEnvoi)}
          </button>
          {onAnnuler ? (
            <button type="button" className="bouton" onClick={onAnnuler}>
              {fr("Annuler")}
            </button>
          ) : null}
        </div>
      )}
    </form>
  );
}
