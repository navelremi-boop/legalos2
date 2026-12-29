import { useEffect, useState } from "react";
import { LectureEnEchec } from "@/coque/LectureEnEchec";
import { PanneauLateral } from "@/coque/PanneauLateral";
import { detacherElement, rattacherElement } from "@/dossiers/ecrireIntercalaire";
import {
  choixElements,
  lignesIntercalaire,
  LIBELLES_TYPE,
  type ElementDossier,
  type LienIntercalaire,
} from "@/dossiers/elementsChrono";
import { lireElementsDossier } from "@/dossiers/lireElementsDossier";
import { formatDateActe } from "@/lib/format";
import { fr } from "@/lib/fr";

type ElementsIntercalaireProps = {
  intercalaireId: string;
  dossierId: string;
  /** `null` : lecture en échec. */
  liens: readonly LienIntercalaire[] | null;
};

function TitreElement({ element }: { element: ElementDossier }) {
  return (
    <span className="min-w-0">
      <b className="block break-words">{fr(element.titre)}</b>
      <span className="text-graphite">
        {fr(`${LIBELLES_TYPE[element.type]}, ${element.jour === null ? "sans date" : formatDateActe(element.jour)}`)}
      </span>
    </span>
  );
}

/** Contenu d'un intercalaire personnalisé : des éléments du chrono, choisis et montrés par leur titre et leur date. */
export function ElementsIntercalaire({ intercalaireId, dossierId, liens }: ElementsIntercalaireProps) {
  /** `undefined` : pas encore lus ; `null` : lecture en échec. */
  const [elements, setElements] = useState<ElementDossier[] | null | undefined>(undefined);
  const [tour, setTour] = useState(0);
  const [ouvert, setOuvert] = useState(false);
  const [recherche, setRecherche] = useState("");
  const [erreur, setErreur] = useState("");

  useEffect(() => {
    let stop = false;
    const lire = () => {
      lireElementsDossier(dossierId).then(
        (lus) => {
          if (!stop) setElements(lus);
        },
        () => {
          if (!stop) setElements(null);
        },
      );
    };
    lire();
    const timer = window.setInterval(lire, 1_500);
    return () => {
      stop = true;
      window.clearInterval(timer);
    };
  }, [dossierId, tour]);

  const ecrire = (ecriture: Promise<void>, phrase: string) => {
    setErreur("");
    ecriture.catch(() => {
      setErreur(phrase);
    });
  };
  const relire = () => {
    setTour((n) => n + 1);
  };
  const messageErreur =
    erreur === "" ? null : (
      <p className="message-erreur mb-4" role="alert" data-testid="intercalaire-erreur">
        {fr(erreur)}
      </p>
    );
  const proposes = choixElements(elements ?? [], liens ?? [], recherche);

  return (
    <>
      {ouvert ? null : messageErreur}
      {elements === null || liens === null ? <LectureEnEchec texte="Éléments du dossier non lus" onReessayer={relire} /> : null}
      <ul className="mb-4 space-y-2" data-testid="intercalaire-elements">
        {liens?.length === 0 ? <li className="text-graphite">{fr("Aucun élément rattaché.")}</li> : null}
        {elements && liens
          ? lignesIntercalaire(liens, elements).map((ligne) => (
              <li
                key={ligne.id}
                className="liste-element liste-element--action"
                data-testid="intercalaire-element"
                data-element-id={ligne.element_id}
                data-type={ligne.type_element}
              >
                {ligne.element === null ? <span className="text-graphite">{fr("Élément supprimé")}</span> : <TitreElement element={ligne.element} />}
                <button
                  type="button"
                  className="bouton bouton--discret bouton--petit"
                  data-testid="intercalaire-detacher"
                  aria-label={fr(`Retirer de l'intercalaire : ${ligne.element?.titre ?? "élément supprimé"}`)}
                  onClick={() => {
                    ecrire(detacherElement(ligne.id), "L'élément n'a pas pu être retiré de l'intercalaire.");
                  }}
                >
                  {fr("Retirer")}
                </button>
              </li>
            ))
          : null}
      </ul>
      <button
        type="button"
        className="bouton"
        data-testid="intercalaire-ajouter-element"
        onClick={() => {
          setErreur("");
          setRecherche("");
          setOuvert(true);
        }}
      >
        {fr("Ajouter un élément du chrono")}
      </button>
      <PanneauLateral
        ouvert={ouvert}
        titre="Ajouter un élément du chrono"
        sousTitre="Mails, documents et factures de ce dossier. L'élément reste aussi dans le chrono."
        testId="panneau-elements-chrono"
        onFermer={() => {
          setOuvert(false);
        }}
      >
        <input
          type="search"
          className="champ mb-4"
          aria-label={fr("Rechercher un élément")}
          placeholder={fr("Rechercher par titre")}
          data-testid="choix-element-recherche"
          value={recherche}
          onChange={(event) => {
            setRecherche(event.target.value);
          }}
        />
        {ouvert ? messageErreur : null}
        {elements === null ? (
          <LectureEnEchec texte="Éléments du dossier non lus" onReessayer={relire} />
        ) : elements !== undefined && proposes.length === 0 ? (
          <p className="etat-vide">
            {fr(recherche.trim() === "" ? "Aucun mail, document ni facture dans ce dossier." : "Aucun élément ne correspond.")}
          </p>
        ) : null}
        <ul className="space-y-2">
          {proposes.map((element) => (
            <li
              key={`${element.type}-${element.id}`}
              className="liste-element liste-element--action"
              data-testid="choix-element"
              data-element-id={element.id}
            >
              <TitreElement element={element} />
              {element.dejaPresent ? (
                <span className="shrink-0 text-graphite">{fr("Déjà présent")}</span>
              ) : (
                <button
                  type="button"
                  className="bouton bouton--petit"
                  aria-label={fr(`Ajouter : ${element.titre}`)}
                  onClick={() => {
                    ecrire(
                      rattacherElement({ intercalaireId, dossierId, typeElement: element.type, elementId: element.id }),
                      "L'élément n'a pas pu être ajouté à l'intercalaire.",
                    );
                  }}
                >
                  {fr("Ajouter")}
                </button>
              )}
            </li>
          ))}
        </ul>
      </PanneauLateral>
    </>
  );
}
