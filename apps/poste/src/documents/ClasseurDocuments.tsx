import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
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
import { listen } from "@tauri-apps/api/event";
import {
  categorieFormat,
  chargerClasseur,
  chargerVersionsDocument,
  cheminAffiche,
  compteursDocumentsParRepertoire,
  decoderSourceDeplacement,
  documentsDuRepertoire,
  elementsCorbeille,
  encoderSourceDeplacement,
  enfantsRepertoires,
  filEmplacement,
  formatExtension,
  libelleAuteur,
  lignesContenu,
  MIME_DEPLACEMENT_CLASSEUR,
  nomDejaPris,
  rechercherDansClasseur,
  validerDeplacement,
  validerNomClasseur,
  type DocumentClasseur,
  type JeuClasseur,
  type LigneContenu,
  type SourceDeplacement,
  type TriClasseur,
  type VersionDocumentClasseur,
} from "@/documents/classeurDonnees";
import { deplacerDocument, renommerDocument } from "@/documents/ecrireDocument";
import { rechercherDocuments } from "@/documents/rechercheDocuments";
import {
  creerSousChemise,
  deplacerSousChemise,
  mettreEnCorbeille,
  renommerSousChemise,
  restaurerDeCorbeille,
} from "@/documents/ecrireRepertoire";
import { destinationParRegle } from "@/documents/destinationModele";
import { lireAttente, type DepotEnAttente } from "@/modeles/attenteDepot";
import {
  fichiersDepuisInput,
  importerDepuisDepot,
  type MetaNoeudDepot,
} from "@/documents/importerDocuments";
import { importerPlusieursFichiers, type BilanImport } from "@/documents/importerLot";
import { refusDuPoste } from "@/documents/refusDocuments";
import { useCompteRendu } from "@/session/useCompteRendu";
import { suivreOperation } from "@/sync/ecrituresEnCours";
import { appliquerModeleArborescence } from "@/documents/modelesArborescenceApi";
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
  | { kind: "renommage"; repertoireId: string; lieu: "arbre" | "contenu" }
  | { kind: "renommage-document"; documentId: string };

function fusionnerAttente(jeu: JeuClasseur, dossierId: string, attentes: DepotEnAttente[]): JeuClasseur {
  const connus = new Set(jeu.documents.map((d) => d.id));
  const extras: DocumentClasseur[] = [];
  for (const entree of attentes) {
    if (entree.dossierId !== dossierId || connus.has(entree.documentId)) continue;
    extras.push({
      id: entree.documentId,
      nom: entree.nom,
      repertoire_id: entree.repertoireId ?? null,
      cree_le: new Date().toISOString(),
      revision: 1,
      supprime_le: null,
      supprime_par: null,
      parent_avant: null,
      taille: null,
      modifie_le: null,
      auteur_id: null,
      divergent: false,
    });
  }
  if (extras.length === 0) return jeu;
  return { ...jeu, documents: [...jeu.documents, ...extras] };
}

const JEU_VIDE: JeuClasseur = { repertoires: [], documents: [], auteurs: new Map() };

function repertoireCourant(sel: Selection): string | null {
  if (sel.kind === "repertoire") return sel.id;
  if (sel.kind === "racine") return null;
  return null;
}

function parentDepuisAttribut(valeur: string | null): string | null | undefined {
  if (valeur === null) return undefined;
  if (valeur === "") return null;
  return valeur;
}

function parentDepuisElement(el: Element | null): string | null | undefined {
  if (el === null) return undefined;
  const marque = el.closest("[data-drop-repertoire]");
  if (marque !== null) {
    return parentDepuisAttribut(marque.getAttribute("data-drop-repertoire"));
  }
  return undefined;
}

export function ClasseurDocuments({ dossierId }: ClasseurDocumentsProps) {
  const [jeu, setJeu] = useState<JeuClasseur>(JEU_VIDE);
  const [selection, setSelection] = useState<Selection>({ kind: "racine" });
  const [ouverts, setOuverts] = useState<Set<string>>(() => new Set());
  const [tri, setTri] = useState<TriClasseur>("nom");
  const [recherche, setRecherche] = useState("");
  const [resultatsRecherche, setResultatsRecherche] = useState<LigneContenu[] | null>(null);
  const [edition, setEdition] = useState<Edition | null>(null);
  const [saisie, setSaisie] = useState("");
  const [erreurSaisie, setErreurSaisie] = useState("");
  const [message, setMessage] = useState("");
  const rendreCompte = useCompteRendu(setMessage);
  const [versions, setVersions] = useState<VersionDocumentClasseur[]>([]);
  const [versionsOuvertes, setVersionsOuvertes] = useState(false);
  const [cibleDrop, setCibleDrop] = useState<string | null | undefined>(undefined);
  const [glisseInterne, setGlisseInterne] = useState<SourceDeplacement | null>(null);
  const [importEnCours, setImportEnCours] = useState(false);
  const [pressePapier, setPressePapier] = useState<SourceDeplacement | null>(null);
  const [idsAttenteEnvoi, setIdsAttenteEnvoi] = useState<Set<string>>(() => new Set());
  const refus = useSyncExternalStore(refusDuPoste.abonner, refusDuPoste.lire);
  const causesRefus = useMemo(() => new Map(refus.map((r) => [r.documentId, r.cause])), [refus]);
  const inputRenRef = useRef<HTMLInputElement>(null);
  const inputFichierRef = useRef<HTMLInputElement>(null);
  const jeuRef = useRef(jeu);
  const parentContenuRef = useRef<string | null>(null);
  const selectionRef = useRef(selection);
  const pressePapierRef = useRef<SourceDeplacement | null>(null);
  const glisseInterneRef = useRef<SourceDeplacement | null>(null);
  const rechercheRef = useRef(recherche);

  const recharger = useCallback(() => {
    void chargerClasseur(dossierId)
      .then((charge) => {
        let attentes: DepotEnAttente[] = [];
        try {
          attentes = lireAttente(localStorage);
        } catch {
          attentes = [];
        }
        setIdsAttenteEnvoi(new Set(attentes.map((e) => e.documentId)));
        setJeu(fusionnerAttente(charge, dossierId, attentes));
      })
      .catch(() => {
        setJeu(JEU_VIDE);
      });
  }, [dossierId]);

  useEffect(() => {
    jeuRef.current = jeu;
  }, [jeu]);

  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);

  useEffect(() => {
    pressePapierRef.current = pressePapier;
  }, [pressePapier]);

  useEffect(() => {
    rechercheRef.current = recherche;
  }, [recherche]);

  useEffect(() => {
    const terme = recherche.trim();
    if (terme === "") return;
    let annule = false;
    const timer = window.setTimeout(() => {
      void rechercherDocuments(dossierId, terme)
        .then((trouves) => {
          if (annule) return;
          const parId = new Map(jeuRef.current.documents.map((d) => [d.id, d]));
          const lignes: LigneContenu[] = [];
          for (const t of trouves) {
            const document = parId.get(t.document_id);
            if (document === undefined || (document.supprime_le !== null && document.supprime_le !== "")) {
              continue;
            }
            lignes.push({
              kind: "document",
              document,
              chemin: cheminAffiche(document.repertoire_id, jeuRef.current.repertoires),
            });
          }
          setResultatsRecherche(lignes);
        })
        .catch(() => {
          if (!annule) setResultatsRecherche(rechercherDansClasseur(terme, jeuRef.current, tri));
        });
    }, 250);
    return () => {
      annule = true;
      window.clearTimeout(timer);
    };
  }, [dossierId, recherche, tri, jeu]);

  useEffect(() => {
    const immediat = window.setTimeout(() => {
      recharger();
    }, 0);
    const timer = window.setInterval(recharger, 1_500);
    return () => {
      window.clearTimeout(immediat);
      window.clearInterval(timer);
    };
  }, [recharger]);

  useEffect(() => {
    function surSimulation(event: Event) {
      const texte = (event as CustomEvent<{ message?: string }>).detail.message;
      if (typeof texte === "string" && texte !== "") {
        setMessage(fr(texte));
      }
      recharger();
    }
    window.addEventListener("legalos-classeur-simuler", surSimulation);
    return () => {
      window.removeEventListener("legalos-classeur-simuler", surSimulation);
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
  const compteursDocs = useMemo(
    () => compteursDocumentsParRepertoire(jeu.repertoires, jeu.documents),
    [jeu.documents, jeu.repertoires],
  );
  const classeurVide = useMemo(
    () =>
      jeu.repertoires.every((r) => r.supprime_le !== null) &&
      jeu.documents.every((d) => d.supprime_le !== null),
    [jeu.documents, jeu.repertoires],
  );

  const parentPourContenu =
    selection.kind === "corbeille"
      ? null
      : selection.kind === "document"
        ? (jeu.documents.find((d) => d.id === selection.id)?.repertoire_id ?? null)
        : repertoireCourant(selection);
  const enRecherche = recherche.trim() !== "";

  useEffect(() => {
    parentContenuRef.current = parentPourContenu;
  }, [parentPourContenu]);
  const dropsAutorises = !enRecherche && selection.kind !== "corbeille";
  const lignes = useMemo((): LigneContenu[] => {
    if (enRecherche) {
      return resultatsRecherche ?? rechercherDansClasseur(recherche, jeu, tri);
    }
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
  }, [corbeille, enRecherche, jeu, parentPourContenu, recherche, resultatsRecherche, selection.kind, tri]);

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

  function commencerRenommageDocument(documentId: string) {
    const doc = jeu.documents.find((d) => d.id === documentId);
    if (doc === undefined || doc.supprime_le !== null) return;
    setEdition({ kind: "renommage-document", documentId });
    const point = doc.nom.lastIndexOf(".");
    setSaisie(point > 0 ? doc.nom.slice(0, point) : doc.nom);
    setErreurSaisie("");
  }

  /** Les refus reviennent en phrases ; reste l'écriture sur le poste, qui peut échouer. */
  function lancer(commande: Promise<void>) {
    commande.catch(() => {
      setMessage(fr("L'opération n'a pas pu être enregistrée sur ce poste."));
    });
  }

  async function validerEdition(ok: boolean) {
    if (edition === null) return;
    if (!ok) {
      setEdition(null);
      setErreurSaisie("");
      return;
    }
    if (edition.kind === "renommage-document") {
      const doc = jeu.documents.find((d) => d.id === edition.documentId);
      if (doc === undefined) {
        setEdition(null);
        return;
      }
      const resultat = await renommerDocument({
        documentId: edition.documentId,
        baseRevision: doc.revision,
        nom: saisie,
      });
      if (!resultat.ok) {
        setErreurSaisie(resultat.message);
        return;
      }
      setEdition(null);
      setErreurSaisie("");
      setMessage(fr(`Document renommé en « ${resultat.nom} ».`));
      recharger();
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
    const sel = selectionRef.current;
    if (sel.kind === "racine" || sel.kind === "corbeille") return;
    if (edition !== null) return;
    const cible =
      sel.kind === "repertoire"
        ? ({ kind: "repertoire" as const, id: sel.id })
        : ({ kind: "document" as const, id: sel.id });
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

  const executerDeplacement = useCallback(
    async (source: SourceDeplacement, parentCible: string | null) => {
      const courantJeu = jeuRef.current;
      const verdict = validerDeplacement(source, parentCible, courantJeu);
      if (!verdict.ok) {
        setMessage(fr(verdict.message));
        return;
      }
      if (source.kind === "repertoire") {
        const courant = courantJeu.repertoires.find((r) => r.id === source.id);
        if (courant === undefined) return;
        const resultat = await deplacerSousChemise({
          repertoireId: source.id,
          baseRevision: courant.revision,
          parentId: parentCible,
        });
        if (!resultat.ok) {
          setMessage(fr(resultat.message));
          return;
        }
        const lieu =
          parentCible === null
            ? "Documents"
            : (courantJeu.repertoires.find((r) => r.id === parentCible)?.nom ?? "Documents");
        setMessage(fr(`« ${courant.nom} » déplacée vers « ${lieu} ».`));
        recharger();
        return;
      }
      const doc = courantJeu.documents.find((d) => d.id === source.id);
      if (doc === undefined) return;
      const resultat = await deplacerDocument({
        documentId: source.id,
        baseRevision: doc.revision,
        repertoireId: parentCible,
      });
      if (!resultat.ok) {
        setMessage(fr(resultat.message));
        return;
      }
      const lieu =
        parentCible === null
          ? "Documents"
          : (courantJeu.repertoires.find((r) => r.id === parentCible)?.nom ?? "Documents");
      setMessage(fr(`« ${doc.nom} » déplacé vers « ${lieu} », avec ses versions.`));
      recharger();
    },
    [recharger],
  );

  const resoudreParentImport = useCallback(
    async (parentCible: string | null): Promise<string | null> => {
      if (parentCible !== null) return parentCible;
      return destinationParRegle(dossierId, "import");
    },
    [dossierId],
  );

  /** Montre ou annonce toujours une issue : l'import peut finir après le départ de cet écran, base fermée. */
  const conduireImport = useCallback(
    async (parentCible: string | null, importer: (repertoireId: string | null) => Promise<BilanImport>) => {
      setImportEnCours(true);
      try {
        const { repertoireId, bilan } = await suivreOperation("import", async () => {
          const destination = await resoudreParentImport(parentCible);
          return { repertoireId: destination, bilan: await importer(destination) };
        });
        rendreCompte(fr(bilan.message));
        const premier = bilan.reussis[0];
        if (premier !== undefined) {
          setSelection({ kind: "document", id: premier.documentId });
          if (repertoireId !== null) setOuverts((prev) => new Set(prev).add(repertoireId));
        }
        recharger();
      } catch {
        rendreCompte(fr("L'import s'est arrêté avant de copier vos fichiers. Recommencez."));
      } finally {
        setImportEnCours(false);
      }
    },
    [recharger, rendreCompte, resoudreParentImport],
  );

  const executerImport = useCallback(
    (fichiers: readonly File[], parentCible: string | null) =>
      conduireImport(parentCible, async (repertoireId) =>
        importerPlusieursFichiers({
          dossierId,
          repertoireId,
          fichiers: await fichiersDepuisInput(fichiers),
          repertoires: jeuRef.current.repertoires,
          documents: jeuRef.current.documents,
        }),
      ),
    [conduireImport, dossierId],
  );

  const executerImportDepot = useCallback(
    async (
      identifiant: string,
      noeuds: readonly MetaNoeudDepot[],
      parentCible: string | null,
    ) => {
      if (noeuds.length === 0) {
        setMessage(fr("Aucun fichier à importer."));
        return;
      }
      await conduireImport(parentCible, (repertoireId) =>
        importerDepuisDepot({
          identifiant,
          noeuds,
          dossierId,
          parentId: repertoireId,
          repertoires: jeuRef.current.repertoires,
          documents: jeuRef.current.documents,
        }),
      );
    },
    [conduireImport, dossierId],
  );

  const executerImportRef = useRef(executerImport);
  const executerImportDepotRef = useRef(executerImportDepot);
  const executerDeplacementRef = useRef(executerDeplacement);
  useEffect(() => {
    executerImportRef.current = executerImport;
  }, [executerImport]);
  useEffect(() => {
    executerImportDepotRef.current = executerImportDepot;
  }, [executerImportDepot]);
  useEffect(() => {
    executerDeplacementRef.current = executerDeplacement;
  }, [executerDeplacement]);

  function commencerGlisseInterne(event: DragEvent, source: SourceDeplacement) {
    if (!dropsAutorises) return;
    event.dataTransfer.setData(MIME_DEPLACEMENT_CLASSEUR, encoderSourceDeplacement(source));
    event.dataTransfer.setData("text/plain", source.id);
    event.dataTransfer.effectAllowed = "move";
    glisseInterneRef.current = source;
    setGlisseInterne(source);
  }

  function survolCible(event: DragEvent, parentCible: string | null) {
    const types = [...event.dataTransfer.types];
    const interne =
      types.includes(MIME_DEPLACEMENT_CLASSEUR) ||
      glisseInterneRef.current !== null ||
      glisseInterne !== null;
    const fichiers = types.includes("Files");
    if (!interne && !fichiers) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = fichiers ? "copy" : "move";
    setCibleDrop(parentCible);
  }

  function deposerSurCible(event: DragEvent, parentCible: string | null) {
    event.preventDefault();
    setCibleDrop(undefined);
    const brut = event.dataTransfer.getData(MIME_DEPLACEMENT_CLASSEUR);
    const source =
      brut !== "" ? decoderSourceDeplacement(brut) : (glisseInterneRef.current ?? glisseInterne);
    glisseInterneRef.current = null;
    setGlisseInterne(null);
    if (source !== null) {
      lancer(executerDeplacementRef.current(source, parentCible));
      return;
    }
    if (event.dataTransfer.files.length > 0) {
      void executerImportRef.current([...event.dataTransfer.files], parentCible);
    }
  }

  useEffect(() => {
    let stopSurvol: (() => void) | undefined;
    let stopPret: (() => void) | undefined;
    let annule = false;

    function parentDepuisPosition(xPhysique: number, yPhysique: number): string | null {
      const ratio = window.devicePixelRatio || 1;
      const x = xPhysique / ratio;
      const y = yPhysique / ratio;
      const sous = document.elementFromPoint(x, y);
      let parent = parentDepuisElement(sous);
      if (parent === undefined) {
        const cont = sous?.closest('[data-testid="documents-contenu"]');
        if (cont) parent = parentContenuRef.current;
      }
      return parent !== undefined ? parent : parentContenuRef.current;
    }

    void (async () => {
      try {
        // Survol : positions seules (Rust), jamais de chemins OS.
        stopSurvol = await listen<{ phase: string; x: number; y: number }>(
          "depot-survol",
          (event) => {
            if (annule) return;
            const sel = selectionRef.current;
            const rech = rechercheRef.current.trim() !== "";
            if (rech || sel.kind === "corbeille") {
              setCibleDrop(undefined);
              return;
            }
            if (event.payload.phase === "leave") {
              setCibleDrop(undefined);
              return;
            }
            setCibleDrop(parentDepuisPosition(event.payload.x, event.payload.y));
          },
        );
        stopPret = await listen<{
          identifiant: string | null;
          noeuds: MetaNoeudDepot[];
          erreur: string | null;
          x: number;
          y: number;
        }>("depot-pret", (event) => {
          if (annule) return;
          setCibleDrop(undefined);
          const sel = selectionRef.current;
          const rech = rechercheRef.current.trim() !== "";
          if (rech || sel.kind === "corbeille") return;
          if (event.payload.erreur !== null) {
            setMessage(fr(event.payload.erreur));
            return;
          }
          const identifiant = event.payload.identifiant;
          if (identifiant === null || identifiant === "") {
            setMessage(fr("Dépôt de fichiers invalide."));
            return;
          }
          const cible = parentDepuisPosition(event.payload.x, event.payload.y);
          void executerImportDepotRef.current(identifiant, event.payload.noeuds, cible);
        });
      } catch {
        /* hors shell Tauri (tests web) : le sélecteur HTML reste disponible */
      }
    })();
    return () => {
      annule = true;
      stopSurvol?.();
      stopPret?.();
    };
  }, [dossierId]);

  function onToucheGlobale(event: KeyboardEvent<HTMLDivElement>) {
    if (edition !== null) return;
    const cible = event.target as HTMLElement | null;
    if (cible?.tagName === "INPUT" || cible?.tagName === "TEXTAREA") return;
    const sel = selectionRef.current;
    if (event.key === "F2" && sel.kind === "repertoire") {
      event.preventDefault();
      commencerRenommage(sel.id, "arbre");
      return;
    }
    if (event.key === "F2" && sel.kind === "document") {
      event.preventDefault();
      commencerRenommageDocument(sel.id);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === "x" || event.key === "X")) {
      if (sel.kind === "repertoire" || sel.kind === "document") {
        event.preventDefault();
        const coupe: SourceDeplacement = { kind: sel.kind, id: sel.id };
        pressePapierRef.current = coupe;
        setPressePapier(coupe);
        setMessage(fr("Élément prêt à déplacer. Ctrl+V pour le coller dans la sous-chemise ouverte."));
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === "v" || event.key === "V")) {
      const coupe = pressePapierRef.current;
      if (coupe !== null && sel.kind !== "corbeille") {
        event.preventDefault();
        lancer(
          executerDeplacementRef.current(coupe, parentContenuRef.current).then(() => {
            pressePapierRef.current = null;
            setPressePapier(null);
          }),
        );
      }
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      lancer(supprimerSelection());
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
          const nb = compteursDocs.get(rep.id) ?? 0;
          return (
            <li
              key={rep.id}
              role="treeitem"
              aria-level={profondeur}
              aria-selected={actif}
              aria-expanded={subs.length > 0 ? ouvert : undefined}
              data-testid="repertoire"
              data-repertoire-id={rep.id}
              data-drop-repertoire={rep.id}
              draggable={dropsAutorises && !enEdition}
              onDragStart={(e) => {
                commencerGlisseInterne(e, { kind: "repertoire", id: rep.id });
              }}
              onDragEnd={() => {
                setGlisseInterne(null);
                setCibleDrop(undefined);
              }}
              onDragOver={(e) => {
                if (!dropsAutorises) return;
                survolCible(e, rep.id);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setCibleDrop((c) => (c === rep.id ? undefined : c));
                }
              }}
              onDrop={(e) => {
                if (!dropsAutorises) return;
                deposerSurCible(e, rep.id);
              }}
            >
              <div
                className={[
                  "classeur-arbre__ligne",
                  actif ? "classeur-arbre__ligne--sel" : "",
                  cibleDrop === rep.id ? "classeur-arbre__ligne--cible" : "",
                  glisseInterne?.kind === "repertoire" && glisseInterne.id === rep.id
                    ? "classeur-arbre__ligne--glisse"
                    : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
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
                    data-testid="documents-renommage"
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
                        lancer(validerEdition(true));
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        lancer(validerEdition(false));
                      }
                    }}
                    onBlur={() => {
                      lancer(validerEdition(true));
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="classeur-arbre__nom"
                    data-testid="documents-nom-sous-chemise"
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
                    lancer(validerEdition(true));
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    lancer(validerEdition(false));
                  }
                }}
                onBlur={() => {
                  lancer(validerEdition(true));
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
              <span className="classeur-fil__ici" aria-current="location">
                {fr("Corbeille")}
              </span>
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
            id="recherche-documents"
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
          <li
            role="treeitem"
            aria-level={1}
            aria-selected={racineActive}
            data-drop-repertoire=""
            onDragOver={(e) => {
              if (!dropsAutorises) return;
              survolCible(e, null);
            }}
            onDrop={(e) => {
              if (!dropsAutorises) return;
              deposerSurCible(e, null);
            }}
          >
            <div
              className={[
                "classeur-arbre__ligne",
                racineActive ? "classeur-arbre__ligne--sel" : "",
                cibleDrop === null ? "classeur-arbre__ligne--cible" : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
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
              {(() => {
                const nbRacine =
                  documentsDuRepertoire(jeu.documents, null).length +
                  enfantsRepertoires(jeu.repertoires, null).reduce(
                    (n, r) => n + (compteursDocs.get(r.id) ?? 0),
                    0,
                  );
                return nbRacine > 0 ? <span className="classeur-arbre__nb">{nbRacine}</span> : null;
              })()}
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

      <div
        className={
          dropsAutorises && cibleDrop === parentPourContenu
            ? "classeur-contenu classeur-contenu--cible"
            : "classeur-contenu"
        }
        data-testid="documents-contenu"
        data-drop-repertoire={dropsAutorises ? (parentPourContenu ?? "") : undefined}
        onDragOver={(e) => {
          if (!dropsAutorises) return;
          survolCible(e, parentPourContenu);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setCibleDrop((c) => (c === parentPourContenu ? undefined : c));
          }
        }}
        onDrop={(e) => {
          if (!dropsAutorises) return;
          deposerSurCible(e, parentPourContenu);
        }}
      >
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
                        className={[
                          "classeur-lig",
                          actif ? "classeur-lig--sel" : "",
                          cibleDrop === ligne.repertoire.id ? "classeur-lig--cible" : "",
                          glisseInterne?.kind === "repertoire" &&
                          glisseInterne.id === ligne.repertoire.id
                            ? "classeur-lig--glisse"
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        tabIndex={0}
                        data-testid="repertoire"
                        data-repertoire-id={ligne.repertoire.id}
                        data-drop-repertoire={
                          selection.kind === "corbeille" ? undefined : ligne.repertoire.id
                        }
                        draggable={dropsAutorises && !enEdition}
                        aria-selected={actif}
                        onDragStart={(e) => {
                          commencerGlisseInterne(e, {
                            kind: "repertoire",
                            id: ligne.repertoire.id,
                          });
                        }}
                        onDragEnd={() => {
                          setGlisseInterne(null);
                          setCibleDrop(undefined);
                        }}
                        onDragOver={(e) => {
                          if (!dropsAutorises) return;
                          e.stopPropagation();
                          survolCible(e, ligne.repertoire.id);
                        }}
                        onDrop={(e) => {
                          if (!dropsAutorises) return;
                          e.stopPropagation();
                          deposerSurCible(e, ligne.repertoire.id);
                        }}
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
                                      lancer(validerEdition(true));
                                    } else if (e.key === "Escape") {
                                      e.preventDefault();
                                      lancer(validerEdition(false));
                                    }
                                  }}
                                  onBlur={() => {
                                    lancer(validerEdition(true));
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
                                lancer(restaurer("repertoire", ligne.repertoire.id));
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
                  const enEditionDoc =
                    edition?.kind === "renommage-document" && edition.documentId === doc.id;
                  return (
                    <tr
                      key={`d-${doc.id}`}
                      className={[
                        "classeur-lig",
                        actif ? "classeur-lig--sel" : "",
                        glisseInterne?.kind === "document" && glisseInterne.id === doc.id
                          ? "classeur-lig--glisse"
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      tabIndex={0}
                      data-testid="document"
                      data-document-id={doc.id}
                      draggable={dropsAutorises && !enEditionDoc}
                      aria-selected={actif}
                      onDragStart={(e) => {
                        commencerGlisseInterne(e, { kind: "document", id: doc.id });
                      }}
                      onDragEnd={() => {
                        setGlisseInterne(null);
                        setCibleDrop(undefined);
                      }}
                      onClick={() => {
                        setSelection({ kind: "document", id: doc.id });
                      }}
                      onDoubleClick={() => {
                        if (selection.kind === "corbeille") return;
                        setSelection({ kind: "document", id: doc.id });
                        commencerRenommageDocument(doc.id);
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
                            {enEditionDoc ? (
                              <input
                                ref={inputRenRef}
                                data-testid="documents-renommage-document"
                                value={saisie}
                                aria-label={fr("Nouveau nom du document")}
                                onChange={(e) => {
                                  setSaisie(e.target.value);
                                }}
                                onBlur={() => {
                                  lancer(validerEdition(true));
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    lancer(validerEdition(true));
                                  }
                                  if (e.key === "Escape") {
                                    e.preventDefault();
                                    lancer(validerEdition(false));
                                  }
                                }}
                              />
                            ) : (
                              fr(doc.nom)
                            )}
                            {causesRefus.has(doc.id) ? (
                              <>
                                <span className="classeur-etat-env" data-testid="document-envoi-refuse">
                                  {fr("Pas envoyé")}
                                </span>
                                <small className="classeur-nomc__chemin" title={fr(causesRefus.get(doc.id) ?? "")}>
                                  {fr(causesRefus.get(doc.id) ?? "")}
                                </small>
                              </>
                            ) : idsAttenteEnvoi.has(doc.id) ? (
                              <span className="classeur-etat-env" data-testid="document-attente-envoi">
                                {fr("En attente d'envoi")}
                              </span>
                            ) : null}
                            {doc.divergent ? (
                              <span className="classeur-etat-env" data-testid="document-divergence">
                                {fr("Versions divergentes")}
                              </span>
                            ) : null}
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
                              lancer(restaurer("document", doc.id));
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
            <div
              className={
                cibleDrop === parentPourContenu ? "classeur-dep classeur-dep--cible" : "classeur-dep"
              }
            >
              {fr(
                importEnCours
                  ? "Import en cours…"
                  : `Déposez ici des fichiers de votre ordinateur : ils rejoignent « ${
                      parentPourContenu === null
                        ? "Documents"
                        : (jeu.repertoires.find((r) => r.id === parentPourContenu)?.nom ??
                          "Documents")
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
              {fr("Cliquez un document pour afficher ses informations ici.")}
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
          disabled={selection.kind === "corbeille" || enRecherche || importEnCours}
          title={fr("Choisir des fichiers à importer dans la sous-chemise ouverte")}
          onClick={() => {
            inputFichierRef.current?.click();
          }}
        >
          <IconFileImport size={15} stroke={1.7} aria-hidden />
          {fr("Importer")}
        </button>
        <input
          ref={inputFichierRef}
          type="file"
          multiple
          hidden
          data-testid="documents-importer-input"
          onChange={(e) => {
            // Retenus avant de vider la sélection, qui les emporterait.
            const fichiers = [...(e.target.files ?? [])];
            e.target.value = "";
            if (fichiers.length > 0) void executerImport(fichiers, parentPourContenu);
          }}
        />
        <button
          type="button"
          className="classeur-dock__btn"
          data-testid="documents-modele"
          disabled={!classeurVide || selection.kind === "corbeille" || enRecherche}
          title={fr(
            classeurVide
              ? "Appliquer le modèle d'arborescence du type de ce dossier"
              : "Disponible seulement si le classeur est vide",
          )}
          onClick={() => {
            if (!classeurVide) return;
            void appliquerModeleArborescence(dossierId).then((resultat) => {
              if (!resultat.ok) {
                setMessage(resultat.message);
                return;
              }
              setMessage(
                resultat.repertoiresCrees === 0
                  ? "Le modèle était déjà appliqué."
                  : `Modèle appliqué : ${String(resultat.repertoiresCrees)} sous-chemise(s).`,
              );
              recharger();
            });
          }}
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
          <p>{fr("Pas d'aperçu pour ce fichier. Ouvrez-le avec l'application de votre ordinateur.")}</p>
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
