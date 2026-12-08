import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  IconChevronRight,
  IconFileImport,
  IconFolder,
  IconFolderPlus,
  IconSearch,
  IconFileDescription,
  IconTrash,
} from "@tabler/icons-react";
import {
  categorieFormat,
  chargerClasseur,
  chargerVersionsDocument,
  compterDocumentsSous,
  documentsDuRepertoire,
  elementsCorbeille,
  enfantsRepertoires,
  filEmplacement,
  formatExtension,
  libelleAuteur,
  lignesContenu,
  nomDejaPris,
  rechercherDansClasseur,
  validerNomClasseur,
  type DocumentClasseur,
  type JeuClasseur,
  type LigneContenu,
  type TriClasseur,
  type VersionDocumentClasseur,
} from "@/documents/classeurDonnees";
import {
  creerSousChemise,
  mettreEnCorbeille,
  renommerSousChemise,
  restaurerDeCorbeille,
} from "@/documents/ecrireRepertoire";
import { ouvrirDocument } from "@/documents/ouvrirDocument";
import { fr } from "@/lib/fr";
import { formatDateActe, formatDateCourte } from "@/lib/format";
import { formatTaille } from "@/messagerie/piecesRedaction";

type ClasseurDocumentsProps = {
  dossierId: string;
};

type Selection =
  | { kind: "racine" }
  | { kind: "corbeille" }
  | { kind: "repertoire"; id: string }
  | { kind: "document"; id: string };

type Edition =
  | { kind: "creation"; parentId: string | null }
  | { kind: "renommage"; repertoireId: string; lieu: "arbre" | "contenu" };

const JEU_VIDE: JeuClasseur = { repertoires: [], documents: [], auteurs: new Map() };

function repertoireCourant(sel: Selection): string | null {
  if (sel.kind === "repertoire") return sel.id;
  if (sel.kind === "racine") return null;
  return null;
}

export function ClasseurDocuments({ dossierId }: ClasseurDocumentsProps) {
  const [jeu, setJeu] = useState<JeuClasseur>(JEU_VIDE);
  const [selection, setSelection] = useState<Selection>({ kind: "racine" });
  const [ouverts, setOuverts] = useState<Set<string>>(() => new Set());
  const [tri, setTri] = useState<TriClasseur>("nom");
  const [recherche, setRecherche] = useState("");
  const [edition, setEdition] = useState<Edition | null>(null);
  const [saisie, setSaisie] = useState("");
  const [erreurSaisie, setErreurSaisie] = useState("");
  const [message, setMessage] = useState("");
  const [versions, setVersions] = useState<VersionDocumentClasseur[]>([]);
  const [versionsOuvertes, setVersionsOuvertes] = useState(false);
  const inputRenRef = useRef<HTMLInputElement>(null);

  const recharger = useCallback(() => {
    void chargerClasseur(dossierId)
      .then(setJeu)
      .catch(() => {
        setJeu(JEU_VIDE);
      });
  }, [dossierId]);

  useEffect(() => {
    recharger();
    const timer = window.setInterval(recharger, 1_500);
    return () => {
      window.clearInterval(timer);
    };
  }, [recharger]);

  useEffect(() => {
    if (edition !== null) {
      window.requestAnimationFrame(() => {
        inputRenRef.current?.focus();
        inputRenRef.current?.select();
      });
    }
  }, [edition]);

  const documentSelectionne = useMemo(() => {
    if (selection.kind !== "document") return null;
    return jeu.documents.find((d) => d.id === selection.id) ?? null;
  }, [jeu.documents, selection]);

  const documentIdSelectionne = documentSelectionne?.id ?? null;

  useEffect(() => {
    if (documentIdSelectionne === null) return;
    let stop = false;
    void chargerVersionsDocument(documentIdSelectionne).then((rows) => {
      if (!stop) {
        setVersions(rows);
        setVersionsOuvertes(false);
      }
    });
    return () => {
      stop = true;
    };
  }, [documentIdSelectionne]);

  const versionsAffichees = documentSelectionne === null ? [] : versions;

  const corbeille = useMemo(() => elementsCorbeille(jeu), [jeu]);
  const nbCorbeille = corbeille.repertoires.length + corbeille.documents.length;

  const parentPourContenu = selection.kind === "corbeille" ? null : repertoireCourant(selection);
  const enRecherche = recherche.trim() !== "";
  const lignes = useMemo((): LigneContenu[] => {
    if (enRecherche) return rechercherDansClasseur(recherche, jeu, tri);
    if (selection.kind === "corbeille") {
      const reps: LigneContenu[] = corbeille.repertoires.map((repertoire) => ({
        kind: "repertoire",
        repertoire,
        compteur: 0,
      }));
      const docs: LigneContenu[] = corbeille.documents.map((document) => ({
        kind: "document",
        document,
      }));
      return [...reps, ...docs];
    }
    return lignesContenu(parentPourContenu, jeu, tri);
  }, [corbeille, enRecherche, jeu, parentPourContenu, recherche, selection.kind, tri]);

  const fil = useMemo(() => {
    if (selection.kind === "corbeille") return null;
    if (selection.kind === "document") {
      const doc = jeu.documents.find((d) => d.id === selection.id);
      return filEmplacement(doc?.repertoire_id ?? null, jeu.repertoires);
    }
    return filEmplacement(repertoireCourant(selection), jeu.repertoires);
  }, [jeu.documents, jeu.repertoires, selection]);

  function basculerOuvert(id: string) {
    setOuverts((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function ouvrirRepertoire(id: string | null) {
    setRecherche("");
    if (id === null) {
      setSelection({ kind: "racine" });
      return;
    }
    setSelection({ kind: "repertoire", id });
    setOuverts((prev) => {
      const next = new Set(prev);
      for (const r of filEmplacement(id, jeu.repertoires)) next.add(r.id);
      next.add(id);
      return next;
    });
  }

  function commencerCreation() {
    if (selection.kind === "corbeille") return;
    const parentId = repertoireCourant(selection);
    setEdition({ kind: "creation", parentId });
    setSaisie("");
    setErreurSaisie("");
    if (parentId !== null) {
      setOuverts((prev) => new Set(prev).add(parentId));
    }
  }

  function commencerRenommage(repertoireId: string, lieu: "arbre" | "contenu") {
    const rep = jeu.repertoires.find((r) => r.id === repertoireId);
    if (rep === undefined || rep.supprime_le !== null) return;
    setEdition({ kind: "renommage", repertoireId, lieu });
    setSaisie(rep.nom);
    setErreurSaisie("");
  }

  async function validerEdition(ok: boolean) {
    if (edition === null) return;
    if (!ok) {
      setEdition(null);
      setErreurSaisie("");
      return;
    }
    const valide = validerNomClasseur(saisie);
    if (!valide.ok) {
      setErreurSaisie(valide.message);
      return;
    }
    const parentId =
      edition.kind === "creation"
        ? edition.parentId
        : (jeu.repertoires.find((r) => r.id === edition.repertoireId)?.parent_id ?? null);
    const saufId = edition.kind === "renommage" ? edition.repertoireId : undefined;
    if (nomDejaPris(valide.nom, parentId, { repertoires: jeu.repertoires, documents: jeu.documents, saufId })) {
      setErreurSaisie("Ce nom est déjà pris dans la même sous-chemise.");
      return;
    }
    if (edition.kind === "creation") {
      const resultat = await creerSousChemise({
        dossierId,
        parentId: edition.parentId,
        nom: valide.nom,
      });
      if (!resultat.ok) {
        setErreurSaisie(resultat.message);
        return;
      }
      setEdition(null);
      setErreurSaisie("");
      setMessage(fr(`Sous-chemise « ${resultat.nom} » créée.`));
      setSelection({ kind: "repertoire", id: resultat.id });
      recharger();
      return;
    }
    const courant = jeu.repertoires.find((r) => r.id === edition.repertoireId);
    if (courant === undefined) {
      setEdition(null);
      return;
    }
    if (courant.nom === valide.nom) {
      setEdition(null);
      return;
    }
    const resultat = await renommerSousChemise({
      repertoireId: edition.repertoireId,
      baseRevision: courant.revision,
      nom: valide.nom,
    });
    if (!resultat.ok) {
      setErreurSaisie(resultat.message);
      return;
    }
    setEdition(null);
    setErreurSaisie("");
    setMessage(fr(`Sous-chemise renommée en « ${resultat.nom} ».`));
    recharger();
  }

  async function supprimerSelection() {
    if (selection.kind === "racine" || selection.kind === "corbeille") return;
    if (edition !== null) return;
    const cible =
      selection.kind === "repertoire"
        ? ({ kind: "repertoire" as const, id: selection.id })
        : ({ kind: "document" as const, id: selection.id });
    const resultat = await mettreEnCorbeille(cible);
    if (!resultat.ok) {
      setMessage(fr(resultat.message));
      return;
    }
    setMessage(fr("Élément placé dans la corbeille."));
    setSelection({ kind: "corbeille" });
    recharger();
  }

  async function restaurer(kind: "repertoire" | "document", id: string) {
    const resultat = await restaurerDeCorbeille({ kind, id });
    if (!resultat.ok) {
      setMessage(fr(resultat.message));
      return;
    }
    setMessage(fr("Élément restauré."));
    recharger();
  }

  function onToucheGlobale(event: KeyboardEvent<HTMLDivElement>) {
    if (edition !== null) return;
    if (event.key === "F2" && selection.kind === "repertoire") {
      event.preventDefault();
      commencerRenommage(selection.id, "arbre");
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      const cible = event.target as HTMLElement | null;
      if (cible?.tagName === "INPUT" || cible?.tagName === "TEXTAREA") return;
      event.preventDefault();
      void supprimerSelection();
    }
  }

  function renduArbre(parentId: string | null, profondeur: number): ReactNode {
    const enfants = enfantsRepertoires(jeu.repertoires, parentId);
    if (enfants.length === 0 && parentId !== null) return null;
    return (
      <ul role={parentId === null ? "tree" : "group"}>
        {enfants.map((rep) => {
          const subs = enfantsRepertoires(jeu.repertoires, rep.id);
          const ouvert = ouverts.has(rep.id);
          const actif =
            !enRecherche && selection.kind === "repertoire" && selection.id === rep.id;
          const enEdition =
            edition?.kind === "renommage" &&
            edition.repertoireId === rep.id &&
            edition.lieu === "arbre";
          const nb = compterDocumentsSous(rep.id, jeu.repertoires, jeu.documents);
          return (
            <li
              key={rep.id}
              role="treeitem"
              aria-level={profondeur}
              aria-selected={actif}
              aria-expanded={subs.length > 0 ? ouvert : undefined}
              data-testid="repertoire"
              data-repertoire-id={rep.id}
            >
              <div className={actif ? "classeur-arbre__ligne classeur-arbre__ligne--sel" : "classeur-arbre__ligne"}>
                <button
                  type="button"
                  className="classeur-arbre__chev"
                  tabIndex={-1}
                  aria-label={ouvert ? fr("Replier") : fr("Déplier")}
                  onClick={() => {
                    if (subs.length > 0) basculerOuvert(rep.id);
                  }}
                >
                  {subs.length > 0 ? (
                    <IconChevronRight
                      size={10}
                      stroke={2}
                      className={ouvert ? "classeur-arbre__chev-icone classeur-arbre__chev-icone--ouvert" : "classeur-arbre__chev-icone"}
                      aria-hidden
                    />
                  ) : null}
                </button>
                <span className="classeur-arbre__icone" aria-hidden>
                  <IconFolder size={16} stroke={1.6} />
                </span>
                {enEdition ? (
                  <input
                    ref={inputRenRef}
                    className={erreurSaisie !== "" ? "classeur-ren classeur-ren--err" : "classeur-ren"}
                    value={saisie}
                    aria-label={fr("Nom de la sous-chemise")}
                    aria-invalid={erreurSaisie !== ""}
                    onChange={(e) => {
                      setSaisie(e.target.value);
                      setErreurSaisie("");
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void validerEdition(true);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        void validerEdition(false);
                      }
                    }}
                    onBlur={() => {
                      void validerEdition(true);
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="classeur-arbre__nom"
                    tabIndex={actif ? 0 : -1}
                    onClick={() => {
                      ouvrirRepertoire(rep.id);
                    }}
                    onDoubleClick={() => {
                      commencerRenommage(rep.id, "arbre");
                    }}
                  >
                    {fr(rep.nom)}
                  </button>
                )}
                {nb > 0 ? <span className="classeur-arbre__nb">{nb}</span> : null}
              </div>
              {enEdition && erreurSaisie !== "" ? (
                <span className="classeur-ren-msg" role="alert">
                  {fr(erreurSaisie)}
                </span>
              ) : null}
              {subs.length > 0 && ouvert ? renduArbre(rep.id, profondeur + 1) : null}
            </li>
          );
        })}
        {edition?.kind === "creation" && edition.parentId === parentId ? (
          <li role="treeitem" aria-level={profondeur} data-testid="documents-creation">
            <div className="classeur-arbre__ligne classeur-arbre__ligne--sel">
              <span className="classeur-arbre__chev" />
              <span className="classeur-arbre__icone" aria-hidden>
                <IconFolder size={16} stroke={1.6} />
              </span>
              <input
                ref={inputRenRef}
                className={erreurSaisie !== "" ? "classeur-ren classeur-ren--err" : "classeur-ren"}
                value={saisie}
                aria-label={fr("Nom de la nouvelle sous-chemise")}
                aria-invalid={erreurSaisie !== ""}
                onChange={(e) => {
                  setSaisie(e.target.value);
                  setErreurSaisie("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void validerEdition(true);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    void validerEdition(false);
                  }
                }}
                onBlur={() => {
                  void validerEdition(true);
                }}
              />
            </div>
            {erreurSaisie !== "" ? (
              <span className="classeur-ren-msg" role="alert">
                {fr(erreurSaisie)}
              </span>
            ) : null}
          </li>
        ) : null}
      </ul>
    );
  }

  const racineActive = !enRecherche && selection.kind === "racine";
  const corbeilleActive = !enRecherche && selection.kind === "corbeille";

  return (
    <div
      className="classeur"
      data-testid="arborescence"
      tabIndex={0}
      onKeyDown={onToucheGlobale}
    >
      <div className="classeur-tete">
        <h3 className="classeur-tete__titre">{fr("Documents")}</h3>
        <nav className="classeur-fil" data-testid="documents-fil" aria-label={fr("Emplacement")}>
          {enRecherche ? (
            <span>
              {fr(`Résultats dans tout le dossier pour « ${recherche.trim()} »`)}
            </span>
          ) : selection.kind === "corbeille" ? (
            <>
              <button type="button" onClick={() => { ouvrirRepertoire(null); }}>
                {fr("Documents")}
              </button>
              <IconChevronRight size={12} stroke={1.7} aria-hidden />
              <button type="button" aria-current="location">
                {fr("Corbeille")}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                aria-current={fil !== null && fil.length === 0 ? "location" : undefined}
                onClick={() => {
                  ouvrirRepertoire(null);
                }}
              >
                {fr("Documents")}
              </button>
              {(fil ?? []).map((r, i, arr) => (
                <span key={r.id} className="classeur-fil__seg">
                  <IconChevronRight size={12} stroke={1.7} aria-hidden />
                  <button
                    type="button"
                    aria-current={i === arr.length - 1 ? "location" : undefined}
                    onClick={() => {
                      ouvrirRepertoire(r.id);
                    }}
                  >
                    {fr(r.nom)}
                  </button>
                </span>
              ))}
            </>
          )}
        </nav>
        <label className="classeur-rech" data-testid="documents-recherche">
          <IconSearch size={14} stroke={1.7} aria-hidden />
          <input
            type="search"
            value={recherche}
            placeholder={fr("Chercher dans ce dossier")}
            aria-label={fr("Chercher un document dans ce dossier")}
            data-testid="recherche-documents"
            onChange={(e) => {
              setRecherche(e.target.value);
            }}
          />
        </label>
      </div>

      <div className="classeur-arbre" data-testid="documents-arbre" role="tree" aria-label={fr("Sous-chemises du dossier")}>
        <ul role="group">
          <li role="treeitem" aria-level={1} aria-selected={racineActive}>
            <div className={racineActive ? "classeur-arbre__ligne classeur-arbre__ligne--sel" : "classeur-arbre__ligne"}>
              <span className="classeur-arbre__chev" />
              <span className="classeur-arbre__icone" aria-hidden>
                <IconFolder size={16} stroke={1.6} />
              </span>
              <button
                type="button"
                className="classeur-arbre__nom"
                onClick={() => {
                  ouvrirRepertoire(null);
                }}
              >
                {fr("Documents")}
              </button>
              {documentsDuRepertoire(jeu.documents, null).length +
                enfantsRepertoires(jeu.repertoires, null).reduce(
                  (n, r) => n + compterDocumentsSous(r.id, jeu.repertoires, jeu.documents),
                  0,
                ) >
              0 ? (
                <span className="classeur-arbre__nb">
                  {documentsDuRepertoire(jeu.documents, null).length +
                    enfantsRepertoires(jeu.repertoires, null).reduce(
                      (n, r) => n + compterDocumentsSous(r.id, jeu.repertoires, jeu.documents),
                      0,
                    )}
                </span>
              ) : null}
            </div>
            {renduArbre(null, 2)}
          </li>
        </ul>
        <div className="classeur-arbre__sep" />
        <ul role="group">
          <li
            role="treeitem"
            aria-level={1}
            aria-selected={corbeilleActive}
            className="classeur-arbre__corb"
            data-testid="documents-corbeille"
          >
            <div className={corbeilleActive ? "classeur-arbre__ligne classeur-arbre__ligne--sel" : "classeur-arbre__ligne"}>
              <span className="classeur-arbre__chev" />
              <span className="classeur-arbre__icone classeur-arbre__icone--doux" aria-hidden>
                <IconTrash size={15} stroke={1.7} />
              </span>
              <button
                type="button"
                className="classeur-arbre__nom"
                onClick={() => {
                  setRecherche("");
                  setSelection({ kind: "corbeille" });
                }}
              >
                {fr("Corbeille")}
              </button>
              {nbCorbeille > 0 ? <span className="classeur-arbre__nb">{nbCorbeille}</span> : null}
            </div>
          </li>
        </ul>
      </div>

      <div className="classeur-contenu" data-testid="documents-contenu">
        {selection.kind === "corbeille" && !enRecherche ? (
          <div className="classeur-corb-note">
            {fr(
              "Les éléments supprimés restent dans la corbeille du dossier et partent avec son export. Restaurer un document le remet dans sa sous-chemise d'origine.",
            )}
          </div>
        ) : null}
        <div className="classeur-contenu__tab">
          {lignes.length === 0 ? (
            <div className="classeur-vide">
              {enRecherche ? (
                <>
                  <b>{fr("Aucun document ne correspond")}</b>
                  {fr("Vérifiez l'orthographe, ou cherchez dans tout le cabinet avec Ctrl K.")}
                </>
              ) : selection.kind === "corbeille" ? (
                <>
                  <b>{fr("La corbeille est vide")}</b>
                  {fr(
                    "Ce que vous supprimez dans ce dossier arrive ici. Rien n'en sort sans votre geste, et elle est exportée avec le dossier.",
                  )}
                </>
              ) : (
                <>
                  <b>{fr("Cette sous-chemise est vide")}</b>
                  {fr("Glissez-y des fichiers depuis votre ordinateur, ou importez-les avec la barre du bas.")}
                </>
              )}
            </div>
          ) : (
            <table className="classeur-table" aria-label={fr("Contenu")}>
              <thead>
                <tr>
                  <th>
                    <button
                      type="button"
                      aria-sort={tri === "nom" ? "ascending" : undefined}
                      onClick={() => {
                        setTri("nom");
                      }}
                    >
                      {fr("Nom")}
                    </button>
                  </th>
                  <th>
                    <button
                      type="button"
                      aria-sort={tri === "date" ? "descending" : undefined}
                      onClick={() => {
                        setTri("date");
                      }}
                    >
                      {fr(selection.kind === "corbeille" ? "Supprimé" : "Modifié")}
                    </button>
                  </th>
                  <th className="classeur-table__n">
                    {selection.kind === "corbeille" ? "" : fr("Taille")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {lignes.map((ligne) => {
                  if (ligne.kind === "repertoire") {
                    const actif = selection.kind === "repertoire" && selection.id === ligne.repertoire.id;
                    const enEdition =
                      edition?.kind === "renommage" &&
                      edition.repertoireId === ligne.repertoire.id &&
                      edition.lieu === "contenu";
                    return (
                      <tr
                        key={`r-${ligne.repertoire.id}`}
                        className={actif ? "classeur-lig classeur-lig--sel" : "classeur-lig"}
                        tabIndex={0}
                        data-testid="repertoire"
                        data-repertoire-id={ligne.repertoire.id}
                        aria-selected={actif}
                        onClick={() => {
                          if (selection.kind === "corbeille") return;
                          ouvrirRepertoire(ligne.repertoire.id);
                        }}
                        onDoubleClick={() => {
                          if (selection.kind === "corbeille") return;
                          commencerRenommage(ligne.repertoire.id, "contenu");
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            if (selection.kind === "corbeille") return;
                            ouvrirRepertoire(ligne.repertoire.id);
                          }
                        }}
                      >
                        <td>
                          <span className="classeur-nomc classeur-nomc--dossier">
                            <IconFolder size={18} stroke={1.6} className="classeur-nomc__icone" aria-hidden />
                            {enEdition ? (
                              <span className="classeur-nomc__edit">
                                <input
                                  ref={inputRenRef}
                                  className={erreurSaisie !== "" ? "classeur-ren classeur-ren--err" : "classeur-ren"}
                                  value={saisie}
                                  aria-label={fr("Nouveau nom")}
                                  aria-invalid={erreurSaisie !== ""}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                  }}
                                  onChange={(e) => {
                                    setSaisie(e.target.value);
                                    setErreurSaisie("");
                                  }}
                                  onKeyDown={(e) => {
                                    e.stopPropagation();
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      void validerEdition(true);
                                    } else if (e.key === "Escape") {
                                      e.preventDefault();
                                      void validerEdition(false);
                                    }
                                  }}
                                  onBlur={() => {
                                    void validerEdition(true);
                                  }}
                                />
                                {erreurSaisie !== "" ? (
                                  <span className="classeur-ren-msg" role="alert">
                                    {fr(erreurSaisie)}
                                  </span>
                                ) : null}
                              </span>
                            ) : (
                              <span className="classeur-nomc__t">{fr(ligne.repertoire.nom)}</span>
                            )}
                          </span>
                        </td>
                        <td>
                          {selection.kind === "corbeille" && ligne.repertoire.supprime_le
                            ? fr(formatDateCourte(ligne.repertoire.supprime_le))
                            : ""}
                        </td>
                        <td className="classeur-table__n">
                          {selection.kind === "corbeille" ? (
                            <button
                              type="button"
                              className="classeur-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                void restaurer("repertoire", ligne.repertoire.id);
                              }}
                            >
                              {fr("Restaurer")}
                            </button>
                          ) : ligne.compteur > 0 ? (
                            fr(
                              `${String(ligne.compteur)} document${ligne.compteur > 1 ? "s" : ""}`,
                            )
                          ) : (
                            fr("Vide")
                          )}
                        </td>
                      </tr>
                    );
                  }
                  const doc = ligne.document;
                  const actif = selection.kind === "document" && selection.id === doc.id;
                  const cat = categorieFormat(doc.nom);
                  return (
                    <tr
                      key={`d-${doc.id}`}
                      className={actif ? "classeur-lig classeur-lig--sel" : "classeur-lig"}
                      tabIndex={0}
                      data-testid="document"
                      data-document-id={doc.id}
                      aria-selected={actif}
                      onClick={() => {
                        setSelection({ kind: "document", id: doc.id });
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          setSelection({ kind: "document", id: doc.id });
                        }
                      }}
                    >
                      <td>
                        <span className="classeur-nomc">
                          <span className={`classeur-fmt classeur-fmt--${cat}`}>
                            {fr(formatExtension(doc.nom) || "—")}
                          </span>
                          <span className="classeur-nomc__t">
                            {fr(doc.nom)}
                            {ligne.chemin !== undefined && ligne.chemin !== "" ? (
                              <small className="classeur-nomc__chemin">{fr(ligne.chemin)}</small>
                            ) : null}
                          </span>
                        </span>
                      </td>
                      <td>
                        {selection.kind === "corbeille" && doc.supprime_le
                          ? fr(formatDateCourte(doc.supprime_le))
                          : doc.modifie_le
                            ? fr(formatDateCourte(doc.modifie_le))
                            : ""}
                      </td>
                      <td className="classeur-table__n">
                        {selection.kind === "corbeille" ? (
                          <button
                            type="button"
                            className="classeur-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              void restaurer("document", doc.id);
                            }}
                          >
                            {fr("Restaurer")}
                          </button>
                        ) : doc.taille !== null ? (
                          fr(formatTaille(doc.taille))
                        ) : (
                          ""
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {!enRecherche && selection.kind !== "corbeille" ? (
            <div className="classeur-dep">
              {fr(
                `Déposez ici des fichiers de votre ordinateur : ils rejoignent « ${
                  parentPourContenu === null
                    ? "Documents"
                    : (jeu.repertoires.find((r) => r.id === parentPourContenu)?.nom ?? "Documents")
                } », version 1 scellée.`,
              )}
            </div>
          ) : null}
        </div>
      </div>

      <aside className="classeur-apercu" data-testid="documents-apercu" aria-label={fr("Aperçu")}>
        {documentSelectionne === null ? (
          <div className="classeur-apercu__scene">
            <div className="classeur-apercu__vide">
              <b>{fr("Aucun document choisi")}</b>
              {fr("Cliquez un document pour afficher ses informations ici. L'aperçu complet arrive au prochain jalon.")}
            </div>
          </div>
        ) : (
          <ApercuMeta
            document={documentSelectionne}
            versions={versionsAffichees}
            versionsOuvertes={versionsOuvertes}
            onVersions={() => {
              setVersionsOuvertes((v) => !v);
            }}
            auteurDe={(id) => libelleAuteur(id ? jeu.auteurs.get(id) : undefined)}
            onOuvrir={() => {
              void ouvrirDocument(documentSelectionne.id)
                .then(() => {
                  setMessage(fr("Document ouvert dans l'éditeur du système."));
                })
                .catch((err: unknown) => {
                  setMessage(
                    err instanceof Error ? err.message : fr("Ouverture impossible."),
                  );
                });
            }}
          />
        )}
      </aside>

      <div className="classeur-dock" role="toolbar" aria-label={fr("Actions du classeur")}>
        <button
          type="button"
          className="classeur-dock__btn classeur-dock__btn--prim"
          data-testid="documents-nouvelle-sous-chemise"
          disabled={selection.kind === "corbeille" || enRecherche}
          onClick={() => {
            commencerCreation();
          }}
        >
          <IconFolderPlus size={15} stroke={1.7} aria-hidden />
          {fr("Nouvelle sous-chemise")}
        </button>
        <button
          type="button"
          className="classeur-dock__btn"
          data-testid="documents-importer"
          disabled
          title={fr("À brancher : import et glisser-déposer")}
        >
          <IconFileImport size={15} stroke={1.7} aria-hidden />
          {fr("Importer")}
        </button>
        <button
          type="button"
          className="classeur-dock__btn"
          data-testid="documents-modele"
          disabled
          title={fr("À brancher : modèles d'arborescence")}
        >
          <IconFileDescription size={15} stroke={1.7} aria-hidden />
          {fr("Depuis un modèle")}
        </button>
      </div>

      {message !== "" ? (
        <p className="classeur-avis" role="status" data-testid="documents-avis">
          {fr(message)}
        </p>
      ) : null}
    </div>
  );
}

function ApercuMeta(props: {
  document: DocumentClasseur;
  versions: VersionDocumentClasseur[];
  versionsOuvertes: boolean;
  onVersions: () => void;
  auteurDe: (id: string | null) => string;
  onOuvrir: () => void;
}) {
  const { document: doc, versions, versionsOuvertes, onVersions, auteurDe, onOuvrir } = props;
  const cat = categorieFormat(doc.nom);
  const ext = formatExtension(doc.nom);
  const courante = versions[0];
  const auteur = auteurDe(doc.auteur_id);
  const metaParts = [
    ext || undefined,
    doc.taille !== null ? formatTaille(doc.taille) : undefined,
    auteur !== "" && doc.modifie_le
      ? `ajouté par ${auteur} le ${formatDateActe(doc.modifie_le)}`
      : auteur !== ""
        ? `ajouté par ${auteur}`
        : undefined,
  ].filter((p): p is string => p !== undefined);

  return (
    <>
      <div className="classeur-apercu__scene">
        <div className="classeur-apercu__vide">
          <span className={`classeur-grosfmt classeur-fmt--${cat}`}>{fr(ext || "—")}</span>
          <b>{fr(doc.nom)}</b>
          <p>
            {fr(
              "Aperçu complet au prochain jalon. En attendant : nom, format, taille, auteur et versions.",
            )}
          </p>
        </div>
      </div>
      <div className="classeur-apercu__info">
        <h4>{fr(doc.nom)}</h4>
        <p className="classeur-apercu__meta">{fr(metaParts.join(", "))}</p>
        <div className="classeur-apercu__act">
          <button
            type="button"
            className="classeur-btn"
            data-testid="ouvrir-document"
            data-document-id={doc.id}
            onClick={onOuvrir}
          >
            {fr("Ouvrir avec l'application")}
          </button>
        </div>
        {courante !== undefined ? (
          <div className="classeur-vcur">
            <span>
              {fr(`Version ${String(courante.numero)}, ${formatDateActe(courante.cree_le)}`)}
            </span>
            <span className="classeur-vcur__scel">{fr("Scellée")}</span>
            {versions.length > 1 ? (
              <button type="button" className="classeur-vcur__lien" onClick={onVersions}>
                {fr(
                  versionsOuvertes
                    ? "Masquer les versions"
                    : `Toutes les versions (${String(versions.length)})`,
                )}
              </button>
            ) : null}
          </div>
        ) : null}
        {versionsOuvertes && versions.length > 1 ? (
          <div className="classeur-vers">
            {versions.map((v) => (
              <div key={v.numero} className={v === courante ? "classeur-ver classeur-ver--on" : "classeur-ver"}>
                <b>{fr(`v${String(v.numero)}`)}</b>
                <span>
                  {fr(formatDateActe(v.cree_le))}
                  {auteurDe(v.auteur_id) !== "" ? (
                    <small>{fr(auteurDe(v.auteur_id))}</small>
                  ) : null}
                </span>
                <span className="classeur-vcur__scel">{fr("Scellée")}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </>
  );
}
