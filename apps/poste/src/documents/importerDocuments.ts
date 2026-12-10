import { invoke } from "@tauri-apps/api/core";
import {
  nomLibreAvecSuffixe,
  type DocumentClasseur,
  type RepertoireClasseur,
} from "@/documents/classeurLogique";
import { creerSousChemise } from "@/documents/ecrireRepertoire";
import { memoriserAttente } from "@/modeles/attenteDepot";
import {
  DepotDiffere,
  empreinteSha256,
  preparerDocumentVersement,
  scellerDocumentVersion,
  verserDocument,
} from "@/modeles/depotCabinet";
import { apiUrl } from "@/lib/auth/client";
import { assurerJetonAcces } from "@/lib/session/rafraichir";
import { loadInstanceUrl } from "@/lib/session/storage";
import { formatTaille } from "@/messagerie/piecesRedaction";

export type FichierAImporter = {
  nom: string;
  octets: Uint8Array;
};

export type ResultatImport =
  | { ok: true; documentId: string; nom: string; enAttente: boolean }
  | { ok: false; message: string };

export type ResultatImportOk = Extract<ResultatImport, { ok: true }>;

export type BilanImport = {
  reussis: ResultatImportOk[];
  echecs: { nom: string; message: string }[];
  message: string;
};

function sessionDisponible(): boolean {
  const base = loadInstanceUrl();
  return base !== null && base.trim() !== "";
}

/**
 * Importe un fichier : crée le document, dépose les octets (hors webview) et scelle la version 1.
 * Hors ligne sans jeton/instance : message clair. Coupure après écriture cache : file
 * `attenteDepot` existante (fusion), avec `repertoireId`.
 */
export async function importerUnFichier(params: {
  dossierId: string;
  repertoireId: string | null;
  fichier: FichierAImporter;
  repertoires: readonly RepertoireClasseur[];
  documents: readonly DocumentClasseur[];
  stock?: Storage;
}): Promise<ResultatImport> {
  const stock = params.stock ?? localStorage;
  const nomFichier = params.fichier.nom.replace(/^.*[/\\]/, "").trim();
  if (nomFichier === "") {
    return { ok: false, message: "Nom de fichier invalide." };
  }
  const nom = nomLibreAvecSuffixe(nomFichier, params.repertoireId, {
    repertoires: params.repertoires,
    documents: params.documents,
  });
  const octets = params.fichier.octets;
  if (octets.length === 0) {
    return { ok: false, message: `« ${nomFichier} » est vide.` };
  }

  if (!sessionDisponible()) {
    return {
      ok: false,
      message: "Import indisponible hors ligne : reconnectez-vous à l'instance.",
    };
  }
  const jeton = await assurerJetonAcces();
  if (jeton === null) {
    return {
      ok: false,
      message: "Import indisponible hors ligne : la session a expiré. Reconnectez-vous.",
    };
  }

  const documentId = crypto.randomUUID();
  const empreinte = await empreinteSha256(octets);
  let chemin: string;
  try {
    chemin = await invoke<string>("ecrire_cache_document", {
      documentId,
      nomFichier: nom,
      octets: Array.from(octets),
    });
  } catch {
    return { ok: false, message: `Impossible d'enregistrer « ${nom} » sur ce poste.` };
  }

  try {
    await verserDocument(
      documentId,
      params.dossierId,
      nom,
      octets,
      empreinte,
      params.repertoireId,
      `import:${documentId}`,
    );
    return { ok: true, documentId, nom, enAttente: false };
  } catch (erreur) {
    if (erreur instanceof DepotDiffere) {
      memoriserAttente(stock, {
        documentId,
        dossierId: params.dossierId,
        nom,
        empreinte,
        chemin,
        repertoireId: params.repertoireId,
      });
      return { ok: true, documentId, nom, enAttente: true };
    }
    const message = erreur instanceof Error ? erreur.message : "Import refusé.";
    return { ok: false, message };
  }
}

export async function importerPlusieursFichiers(params: {
  dossierId: string;
  repertoireId: string | null;
  fichiers: readonly FichierAImporter[];
  repertoires: readonly RepertoireClasseur[];
  documents: readonly DocumentClasseur[];
}): Promise<BilanImport> {
  const reussis: ResultatImportOk[] = [];
  const echecs: { nom: string; message: string }[] = [];
  const documentsLocaux = [...params.documents];
  for (const fichier of params.fichiers) {
    const resultat = await importerUnFichier({
      dossierId: params.dossierId,
      repertoireId: params.repertoireId,
      fichier,
      repertoires: params.repertoires,
      documents: documentsLocaux,
    });
    if (resultat.ok) {
      reussis.push(resultat);
      documentsLocaux.push({
        id: resultat.documentId,
        nom: resultat.nom,
        repertoire_id: params.repertoireId,
        cree_le: new Date().toISOString(),
        revision: 1,
        supprime_le: null,
        supprime_par: null,
        parent_avant: null,
        taille: fichier.octets.length,
        modifie_le: null,
        auteur_id: null,
        versions_count: 0,
      });
    } else {
      echecs.push({ nom: fichier.nom.replace(/^.*[/\\]/, ""), message: resultat.message });
    }
  }
  const message = composerMessageBilan(reussis, echecs, params.repertoireId, params.repertoires);
  return { reussis, echecs, message };
}

function composerMessageBilan(
  reussis: readonly ResultatImportOk[],
  echecs: readonly { nom: string; message: string }[],
  repertoireId: string | null,
  repertoires: readonly RepertoireClasseur[],
): string {
  const lieu =
    repertoireId === null
      ? "Documents"
      : (repertoires.find((r) => r.id === repertoireId)?.nom ?? "Documents");
  const parties: string[] = [];
  if (reussis.length > 0) {
    const attente = reussis.filter((r) => r.enAttente).length;
    const scelles = reussis.length - attente;
    if (scelles > 0) {
      parties.push(
        `${String(scelles)} fichier${scelles > 1 ? "s" : ""} importé${scelles > 1 ? "s" : ""} dans « ${lieu} », version 1 scellée.`,
      );
    }
    if (attente > 0) {
      parties.push(
        `${String(attente)} fichier${attente > 1 ? "s" : ""} en attente d'envoi (reprise à la reconnexion).`,
      );
    }
  }
  if (echecs.length === 1) {
    const premier = echecs[0];
    if (premier !== undefined) parties.push(premier.message);
  } else if (echecs.length > 1) {
    parties.push(`${String(echecs.length)} fichiers n'ont pas pu être importés.`);
  }
  return parties.join(" ") || "Aucun fichier importé.";
}

/** Sélecteur HTML (`<input type=file>`) : objet File, sans chemin OS. */
export async function fichiersDepuisInput(liste: FileList | File[]): Promise<FichierAImporter[]> {
  const fichiers: FichierAImporter[] = [];
  const items = Array.from(liste);
  for (const file of items) {
    const buffer = await file.arrayBuffer();
    fichiers.push({ nom: file.name, octets: new Uint8Array(buffer) });
  }
  return fichiers;
}

/** Métadonnées d'un dépôt OS (événement Rust `depot-pret`) — jamais de chemin absolu. */
export type MetaNoeudDepot = {
  nom: string;
  relatif: string;
  est_dossier: boolean;
  taille: number | null;
};

export type BilanImportArbre = BilanImport & {
  repertoiresCrees: number;
};

type PlanFichierDepot = {
  relatif: string;
  url: string;
  entetes: Record<string, string>;
  documentId: string;
  nomFichier: string;
};

type ResultatFichierDepot = {
  relatif: string;
  document_id: string;
  empreinte: string;
  taille: number;
  chemin_cache: string;
};

/** Limite par défaut alignée sur l'API (100 Mio) si `/cabinets/me` n'expose pas encore le champ. */
export const TAILLE_MAX_DOCUMENT_DEFAUT = 104_857_600;

/**
 * Lit la limite instance (`document_taille_max_octets` sur `/cabinets/me`) et la pousse à Rust.
 * Si le champ est absent du contrat généré / de la réponse, conserve la valeur par défaut.
 */
export async function synchroniserLimiteTailleDocument(): Promise<number> {
  let limite = TAILLE_MAX_DOCUMENT_DEFAUT;
  try {
    const jeton = await assurerJetonAcces();
    const base = loadInstanceUrl();
    if (jeton !== null && base !== null && base.trim() !== "") {
      const reponse = await fetch(apiUrl(base, "/cabinets/me"), {
        headers: { authorization: `Bearer ${jeton}`, accept: "application/json" },
      });
      if (reponse.ok) {
        const corps = (await reponse.json()) as { document_taille_max_octets?: unknown };
        if (
          typeof corps.document_taille_max_octets === "number" &&
          Number.isFinite(corps.document_taille_max_octets) &&
          corps.document_taille_max_octets > 0
        ) {
          limite = Math.floor(corps.document_taille_max_octets);
        }
      }
    }
  } catch {
    /* hors ligne : défaut */
  }
  try {
    await invoke("fixer_limite_taille_document", { tailleMaxOctets: limite });
  } catch {
    /* hors shell Tauri (tests web) */
  }
  return limite;
}

function messageDepasseLimite(nom: string, limite: number): string {
  return `« ${nom} » dépasse la limite de l'instance (${formatTaille(limite)}).`;
}

/**
 * Import depuis un dépôt OS (identifiant Tauri) : crée les sous-chemises, prépare les
 * documents, puis `importer_depot` lit/envoie les octets hors IPC.
 */
export async function importerDepuisDepot(params: {
  identifiant: string;
  noeuds: readonly MetaNoeudDepot[];
  dossierId: string;
  parentId: string | null;
  repertoires: readonly RepertoireClasseur[];
  documents: readonly DocumentClasseur[];
  stock?: Storage;
  tailleMaxOctets?: number;
}): Promise<BilanImportArbre> {
  const stock = params.stock ?? localStorage;
  const limite = params.tailleMaxOctets ?? (await synchroniserLimiteTailleDocument());
  const mapRelatif = new Map<string, string | null>();
  mapRelatif.set("", params.parentId);
  let repertoiresCrees = 0;
  const repertoires: RepertoireClasseur[] = params.repertoires.map((r) => ({ ...r }));
  const documents: DocumentClasseur[] = params.documents.map((d) => ({ ...d }));

  for (const noeud of params.noeuds) {
    if (!noeud.est_dossier) continue;
    const segments = noeud.relatif.split("/").filter((s) => s !== "");
    if (segments.length === 0) continue;
    const parentRelatif = segments.slice(0, -1).join("/");
    const parentId = mapRelatif.has(parentRelatif)
      ? (mapRelatif.get(parentRelatif) ?? null)
      : params.parentId;
    const creation = await creerSousChemise({
      dossierId: params.dossierId,
      parentId,
      nom: noeud.nom,
    });
    if (!creation.ok) {
      try {
        await invoke("abandonner_depot", { identifiant: params.identifiant });
      } catch {
        /* déjà consommé ou hors shell */
      }
      return {
        reussis: [],
        echecs: [{ nom: noeud.nom, message: creation.message }],
        message: creation.message,
        repertoiresCrees,
      };
    }
    mapRelatif.set(noeud.relatif, creation.id);
    repertoires.push({
      id: creation.id,
      parent_id: creation.parent_id,
      nom: creation.nom,
      ordre: creation.ordre,
      revision: creation.revision,
      cree_le: new Date().toISOString(),
      supprime_le: null,
      supprime_par: null,
      parent_avant: null,
    });
    repertoiresCrees += 1;
  }

  if (!sessionDisponible()) {
    try {
      await invoke("abandonner_depot", { identifiant: params.identifiant });
    } catch {
      /* ignore */
    }
    return {
      reussis: [],
      echecs: [],
      message: "Import indisponible hors ligne : reconnectez-vous à l'instance.",
      repertoiresCrees,
    };
  }
  const jeton = await assurerJetonAcces();
  if (jeton === null) {
    try {
      await invoke("abandonner_depot", { identifiant: params.identifiant });
    } catch {
      /* ignore */
    }
    return {
      reussis: [],
      echecs: [],
      message: "Import indisponible hors ligne : la session a expiré. Reconnectez-vous.",
      repertoiresCrees,
    };
  }

  type FichierPlanifie = {
    repertoireId: string | null;
    noeud: MetaNoeudDepot;
    documentId: string;
    nom: string;
  };
  const aPlanifier: FichierPlanifie[] = [];
  const echecsPrealables: { nom: string; message: string }[] = [];

  for (const noeud of params.noeuds) {
    if (noeud.est_dossier) continue;
    const taille = noeud.taille ?? 0;
    if (taille === 0) {
      echecsPrealables.push({ nom: noeud.nom, message: `« ${noeud.nom} » est vide.` });
      continue;
    }
    if (taille > limite) {
      echecsPrealables.push({ nom: noeud.nom, message: messageDepasseLimite(noeud.nom, limite) });
      continue;
    }
    const segments = noeud.relatif.split("/").filter((s) => s !== "");
    const parentRelatif = segments.slice(0, -1).join("/");
    const repertoireId = mapRelatif.has(parentRelatif)
      ? (mapRelatif.get(parentRelatif) ?? null)
      : params.parentId;
    const nom = nomLibreAvecSuffixe(noeud.nom, repertoireId, {
      repertoires,
      documents,
    });
    const documentId = crypto.randomUUID();
    aPlanifier.push({ repertoireId, noeud, documentId, nom });
    documents.push({
      id: documentId,
      repertoire_id: repertoireId,
      nom,
      revision: 1,
      cree_le: new Date().toISOString(),
      supprime_le: null,
      supprime_par: null,
      parent_avant: null,
      auteur_id: null,
      taille,
      modifie_le: null,
      versions_count: 0,
    });
  }

  if (aPlanifier.length === 0) {
    try {
      await invoke("abandonner_depot", { identifiant: params.identifiant });
    } catch {
      /* ignore */
    }
    const message = composerMessageBilan([], echecsPrealables, params.parentId, repertoires);
    const prefixe =
      repertoiresCrees > 0
        ? `${String(repertoiresCrees)} sous-chemise${repertoiresCrees > 1 ? "s" : ""} créée${repertoiresCrees > 1 ? "s" : ""}. `
        : "";
    return {
      reussis: [],
      echecs: echecsPrealables,
      message: `${prefixe}${message}`.trim() || "Aucun fichier importé.",
      repertoiresCrees,
    };
  }

  const plans: PlanFichierDepot[] = [];
  const horsLigne: FichierPlanifie[] = [];
  const reussis: ResultatImportOk[] = [];
  const echecs = [...echecsPrealables];

  for (const entree of aPlanifier) {
    try {
      const lien = await preparerDocumentVersement(
        entree.documentId,
        params.dossierId,
        entree.nom,
        entree.repertoireId,
        `import:${entree.documentId}`,
      );
      if (!lien.depotRequis) {
        echecs.push({
          nom: entree.nom,
          message: `« ${entree.nom} » existe déjà sur l'instance.`,
        });
        continue;
      }
      plans.push({
        relatif: entree.noeud.relatif,
        url: lien.url,
        entetes: lien.entetes,
        documentId: entree.documentId,
        nomFichier: entree.nom,
      });
    } catch (erreur) {
      if (erreur instanceof DepotDiffere) {
        horsLigne.push(entree);
      } else {
        const message = erreur instanceof Error ? erreur.message : "Import refusé.";
        echecs.push({ nom: entree.nom, message });
      }
    }
  }

  // Coupure totale : lit les octets hors webview (URLs vides), met en file d'attente.
  if (horsLigne.length > 0 && plans.length === 0) {
    try {
      const resultats = await invoke<ResultatFichierDepot[]>("importer_depot", {
        identifiant: params.identifiant,
        plans: horsLigne.map((p) => ({
          relatif: p.noeud.relatif,
          url: "",
          entetes: {},
          document_id: p.documentId,
          nom_fichier: p.nom,
        })),
        tailleMaxOctets: limite,
      });
      for (const resultat of resultats) {
        const plan = horsLigne.find((p) => p.documentId === resultat.document_id);
        const nom = plan?.nom ?? resultat.relatif;
        memoriserAttente(stock, {
          documentId: resultat.document_id,
          dossierId: params.dossierId,
          nom,
          empreinte: resultat.empreinte,
          chemin: resultat.chemin_cache,
          repertoireId: plan?.repertoireId ?? null,
        });
        reussis.push({
          ok: true,
          documentId: resultat.document_id,
          nom,
          enAttente: true,
        });
      }
    } catch (erreur) {
      const message =
        typeof erreur === "string"
          ? erreur
          : erreur instanceof Error
            ? erreur.message
            : "Import hors ligne impossible.";
      for (const entree of horsLigne) {
        echecs.push({ nom: entree.nom, message });
      }
      try {
        await invoke("abandonner_depot", { identifiant: params.identifiant });
      } catch {
        /* déjà consommé */
      }
    }
    const messageBilan = composerMessageBilan(reussis, echecs, params.parentId, repertoires);
    const prefixe =
      repertoiresCrees > 0
        ? `${String(repertoiresCrees)} sous-chemise${repertoiresCrees > 1 ? "s" : ""} créée${repertoiresCrees > 1 ? "s" : ""}. `
        : "";
    return {
      reussis,
      echecs,
      message: `${prefixe}${messageBilan}`.trim(),
      repertoiresCrees,
    };
  }

  for (const entree of horsLigne) {
    echecs.push({
      nom: entree.nom,
      message: "Réseau indisponible pendant la préparation du dépôt.",
    });
  }

  if (plans.length === 0) {
    try {
      await invoke("abandonner_depot", { identifiant: params.identifiant });
    } catch {
      /* ignore */
    }
    const message = composerMessageBilan(reussis, echecs, params.parentId, repertoires);
    const prefixe =
      repertoiresCrees > 0
        ? `${String(repertoiresCrees)} sous-chemise${repertoiresCrees > 1 ? "s" : ""} créée${repertoiresCrees > 1 ? "s" : ""}. `
        : "";
    return {
      reussis,
      echecs,
      message: `${prefixe}${message}`.trim(),
      repertoiresCrees,
    };
  }

  try {
    const resultats = await invoke<ResultatFichierDepot[]>("importer_depot", {
      identifiant: params.identifiant,
      plans: plans.map((p) => ({
        relatif: p.relatif,
        url: p.url,
        entetes: p.entetes,
        document_id: p.documentId,
        nom_fichier: p.nomFichier,
      })),
      tailleMaxOctets: limite,
    });
    for (const resultat of resultats) {
      const plan = aPlanifier.find((p) => p.documentId === resultat.document_id);
      const nom = plan?.nom ?? resultat.relatif;
      try {
        await scellerDocumentVersion(
          resultat.document_id,
          resultat.empreinte,
          `import:${resultat.document_id}`,
        );
        reussis.push({
          ok: true,
          documentId: resultat.document_id,
          nom,
          enAttente: false,
        });
      } catch (erreur) {
        if (erreur instanceof DepotDiffere) {
          memoriserAttente(stock, {
            documentId: resultat.document_id,
            dossierId: params.dossierId,
            nom,
            empreinte: resultat.empreinte,
            chemin: resultat.chemin_cache,
            repertoireId: plan?.repertoireId ?? null,
          });
          reussis.push({
            ok: true,
            documentId: resultat.document_id,
            nom,
            enAttente: true,
          });
        } else {
          const message = erreur instanceof Error ? erreur.message : "Scellement refusé.";
          echecs.push({ nom, message });
        }
      }
    }
  } catch (erreur) {
    const message =
      typeof erreur === "string"
        ? erreur
        : erreur instanceof Error
          ? erreur.message
          : "Import du dépôt impossible.";
    echecs.push({ nom: "dépôt", message });
  }

  const messageBilan = composerMessageBilan(reussis, echecs, params.parentId, repertoires);
  const prefixe =
    repertoiresCrees > 0
      ? `${String(repertoiresCrees)} sous-chemise${repertoiresCrees > 1 ? "s" : ""} créée${repertoiresCrees > 1 ? "s" : ""}. `
      : "";
  return {
    reussis,
    echecs,
    message: `${prefixe}${messageBilan}`.trim(),
    repertoiresCrees,
  };
}
