/** Logique pure du classeur Documents (sans PowerSync ni réseau). */

export type RepertoireClasseur = {
  id: string;
  parent_id: string | null;
  nom: string;
  ordre: number;
  revision: number;
  cree_le: string;
  supprime_le: string | null;
  supprime_par: string | null;
  parent_avant: string | null;
};

export type DocumentClasseur = {
  id: string;
  nom: string;
  repertoire_id: string | null;
  cree_le: string;
  revision: number;
  supprime_le: string | null;
  supprime_par: string | null;
  parent_avant: string | null;
  taille: number | null;
  modifie_le: string | null;
  auteur_id: string | null;
  /** Deux versions issues de la même : modifications concurrentes, toutes deux conservées. */
  divergent: boolean;
};

export type VersionDocumentClasseur = {
  numero: number;
  taille: number;
  auteur_id: string | null;
  cree_le: string;
};

export type AuteurLocal = {
  id: string;
  prenom: string;
  nom: string;
};

export type JeuClasseur = {
  repertoires: RepertoireClasseur[];
  documents: DocumentClasseur[];
  auteurs: Map<string, AuteurLocal>;
};

const CARACTERES_INTERDITS = /[\\/:*?"<>|]/u;

export function texteOuNull(valeur: string | null | undefined): string | null {
  if (valeur === undefined || valeur === null || valeur === "") return null;
  return valeur;
}

function estEnCorbeille(supprimeLe: string | null | undefined): boolean {
  return texteOuNull(supprimeLe) !== null;
}

/** Valide un nom de sous-chemise ou de document (règles alignées sur l'API). */
export function validerNomClasseur(nomBrut: string): { ok: true; nom: string } | { ok: false; message: string } {
  const nom = nomBrut.trim();
  if (nom === "") {
    return { ok: false, message: "Le nom ne peut pas être vide." };
  }
  if (CARACTERES_INTERDITS.test(nom)) {
    return { ok: false, message: 'Les caractères \\ / : * ? " < > | sont interdits dans le nom.' };
  }
  return { ok: true, nom };
}

/** True si un frère (sous-chemise ou document) porte déjà ce nom, sans tenir compte de la casse. */
export function nomDejaPris(
  nom: string,
  parentId: string | null,
  opts: {
    repertoires: readonly RepertoireClasseur[];
    documents: readonly DocumentClasseur[];
    saufId?: string;
  },
): boolean {
  const cible = nom.trim().toLocaleLowerCase("fr");
  for (const rep of opts.repertoires) {
    if (estEnCorbeille(rep.supprime_le)) continue;
    if (rep.parent_id !== parentId) continue;
    if (opts.saufId !== undefined && rep.id === opts.saufId) continue;
    if (rep.nom.toLocaleLowerCase("fr") === cible) return true;
  }
  for (const doc of opts.documents) {
    if (estEnCorbeille(doc.supprime_le)) continue;
    if (doc.repertoire_id !== parentId) continue;
    if (opts.saufId !== undefined && doc.id === opts.saufId) continue;
    if (doc.nom.toLocaleLowerCase("fr") === cible) return true;
  }
  return false;
}

export function enfantsRepertoires(
  repertoires: readonly RepertoireClasseur[],
  parentId: string | null,
): RepertoireClasseur[] {
  return repertoires
    .filter((r) => !estEnCorbeille(r.supprime_le) && r.parent_id === parentId)
    .slice()
    .sort((a, b) => {
      if (a.ordre !== b.ordre) return a.ordre - b.ordre;
      return a.nom.localeCompare(b.nom, "fr", { sensitivity: "base", numeric: true });
    });
}

export function documentsDuRepertoire(
  documents: readonly DocumentClasseur[],
  repertoireId: string | null,
): DocumentClasseur[] {
  return documents.filter((d) => !estEnCorbeille(d.supprime_le) && d.repertoire_id === repertoireId);
}

export function elementsCorbeille(jeu: JeuClasseur): {
  repertoires: RepertoireClasseur[];
  documents: DocumentClasseur[];
} {
  return {
    repertoires: jeu.repertoires.filter((r) => estEnCorbeille(r.supprime_le)),
    documents: jeu.documents.filter((d) => estEnCorbeille(d.supprime_le)),
  };
}

/**
 * Compteurs de documents (non corbeillés) sous chaque sous-chemise, en une passe.
 * Évite le O(n²) de `compterDocumentsSous` répété sur tout l'arbre à l'ouverture.
 */
export function compteursDocumentsParRepertoire(
  repertoires: readonly RepertoireClasseur[],
  documents: readonly DocumentClasseur[],
): Map<string, number> {
  const enfants = new Map<string, string[]>();
  for (const r of repertoires) {
    if (estEnCorbeille(r.supprime_le)) continue;
    const cle = r.parent_id ?? "";
    const liste = enfants.get(cle);
    if (liste) liste.push(r.id);
    else enfants.set(cle, [r.id]);
  }
  const directs = new Map<string, number>();
  for (const d of documents) {
    if (estEnCorbeille(d.supprime_le) || d.repertoire_id === null) continue;
    directs.set(d.repertoire_id, (directs.get(d.repertoire_id) ?? 0) + 1);
  }
  const memo = new Map<string, number>();
  function sous(id: string): number {
    const deja = memo.get(id);
    if (deja !== undefined) return deja;
    let total = directs.get(id) ?? 0;
    for (const enfantId of enfants.get(id) ?? []) {
      total += sous(enfantId);
    }
    memo.set(id, total);
    return total;
  }
  for (const r of repertoires) {
    if (!estEnCorbeille(r.supprime_le)) sous(r.id);
  }
  return memo;
}

export function compterDocumentsSous(
  repertoireId: string,
  repertoires: readonly RepertoireClasseur[],
  documents: readonly DocumentClasseur[],
): number {
  return compteursDocumentsParRepertoire(repertoires, documents).get(repertoireId) ?? 0;
}

export function filEmplacement(
  repertoireId: string | null,
  repertoires: readonly RepertoireClasseur[],
): RepertoireClasseur[] {
  if (repertoireId === null) return [];
  const parId = new Map(repertoires.map((r) => [r.id, r]));
  const fil: RepertoireClasseur[] = [];
  let courant: string | null = repertoireId;
  const vus = new Set<string>();
  while (courant !== null) {
    if (vus.has(courant)) break;
    vus.add(courant);
    const rep = parId.get(courant);
    if (rep === undefined) break;
    fil.unshift(rep);
    courant = rep.parent_id;
  }
  return fil;
}

export function cheminAffiche(
  repertoireId: string | null,
  repertoires: readonly RepertoireClasseur[],
): string {
  const fil = filEmplacement(repertoireId, repertoires);
  if (fil.length === 0) return "Documents";
  return fil.map((r) => r.nom).join(" / ");
}

export type TriClasseur = "nom" | "date";

export type LigneContenu =
  | { kind: "repertoire"; repertoire: RepertoireClasseur; compteur: number }
  | { kind: "document"; document: DocumentClasseur; chemin?: string };

export function lignesContenu(
  parentId: string | null,
  jeu: JeuClasseur,
  tri: TriClasseur,
): LigneContenu[] {
  const reps = enfantsRepertoires(jeu.repertoires, parentId).map((repertoire) => ({
    kind: "repertoire" as const,
    repertoire,
    compteur: compterDocumentsSous(repertoire.id, jeu.repertoires, jeu.documents),
  }));
  const docs = documentsDuRepertoire(jeu.documents, parentId).slice().sort((a, b) => {
    if (tri === "date") {
      const da = a.modifie_le ?? a.cree_le;
      const db = b.modifie_le ?? b.cree_le;
      const cmp = db.localeCompare(da);
      if (cmp !== 0) return cmp;
    }
    return a.nom.localeCompare(b.nom, "fr", { sensitivity: "base", numeric: true });
  });
  return [
    ...reps,
    ...docs.map((document) => ({ kind: "document" as const, document })),
  ];
}

export function rechercherDansClasseur(
  termeBrut: string,
  jeu: JeuClasseur,
  tri: TriClasseur,
): LigneContenu[] {
  const terme = termeBrut.trim().normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("fr");
  if (terme === "") return [];
  const docs = jeu.documents
    .filter((d) => !estEnCorbeille(d.supprime_le))
    .filter((d) => {
      const nom = d.nom.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("fr");
      const chemin = cheminAffiche(d.repertoire_id, jeu.repertoires)
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .toLocaleLowerCase("fr");
      return nom.includes(terme) || chemin.includes(terme);
    })
    .slice()
    .sort((a, b) => {
      if (tri === "date") {
        const da = a.modifie_le ?? a.cree_le;
        const db = b.modifie_le ?? b.cree_le;
        const cmp = db.localeCompare(da);
        if (cmp !== 0) return cmp;
      }
      return a.nom.localeCompare(b.nom, "fr", { sensitivity: "base", numeric: true });
    });
  return docs.map((document) => ({
    kind: "document" as const,
    document,
    chemin: cheminAffiche(document.repertoire_id, jeu.repertoires),
  }));
}

export function formatExtension(nom: string): string {
  const point = nom.lastIndexOf(".");
  if (point < 0 || point === nom.length - 1) return "";
  return nom.slice(point + 1).toUpperCase();
}

export function categorieFormat(
  nom: string,
): "pdf" | "word" | "excel" | "image" | "mail" | "texte" | "autre" {
  const ext = formatExtension(nom).toLowerCase();
  if (ext === "pdf") return "pdf";
  if (["doc", "docx", "odt", "rtf"].includes(ext)) return "word";
  if (["xls", "xlsx", "ods", "csv"].includes(ext)) return "excel";
  if (["jpg", "jpeg", "png", "gif", "webp", "heic"].includes(ext)) return "image";
  if (["eml", "msg"].includes(ext)) return "mail";
  if (["txt", "md"].includes(ext)) return "texte";
  return "autre";
}

export function libelleAuteur(auteur: AuteurLocal | undefined): string {
  if (auteur === undefined) return "";
  const prenom = auteur.prenom.trim();
  const nom = auteur.nom.trim();
  if (prenom === "" && nom === "") return "";
  return `Me ${[prenom, nom].filter((p) => p !== "").join(" ")}`.trim();
}

/** Insère « (n) » avant l'extension, comme l'API (`nom_document_suffixe`). */
export function nomAvecSuffixeNumerique(nom: string, n: number): string {
  const point = nom.lastIndexOf(".");
  if (point > 0 && point < nom.length - 1) {
    const stem = nom.slice(0, point);
    const ext = nom.slice(point + 1);
    if (!ext.includes("/") && !ext.includes("\\")) {
      return `${stem} (${String(n)}).${ext}`;
    }
  }
  return `${nom} (${String(n)})`;
}

/**
 * Premier nom libre sous un parent : inchangé, sinon « (2) », « (3) »…
 * Aligne le comportement d'import sur `nomDejaPris` / l'API.
 */
export function nomLibreAvecSuffixe(
  nomBrut: string,
  parentId: string | null,
  opts: {
    repertoires: readonly RepertoireClasseur[];
    documents: readonly DocumentClasseur[];
    saufId?: string;
  },
): string {
  const base = nomBrut.trim() === "" ? nomBrut : nomBrut.trim();
  if (!nomDejaPris(base, parentId, opts)) return base;
  for (let n = 2; n <= 10_000; n += 1) {
    const candidat = nomAvecSuffixeNumerique(base, n);
    if (!nomDejaPris(candidat, parentId, opts)) return candidat;
  }
  return nomAvecSuffixeNumerique(base, 10_000);
}

/** True si `possibleAncêtre` est `id` ou un de ses ancêtres (cycle de déplacement). */
export function estDansDescendanceOuSoi(
  id: string,
  possibleAncetre: string | null,
  repertoires: readonly RepertoireClasseur[],
): boolean {
  if (possibleAncetre === null) return false;
  if (possibleAncetre === id) return true;
  const parId = new Map(repertoires.map((r) => [r.id, r]));
  let courant: string | null = possibleAncetre;
  const vus = new Set<string>();
  while (courant !== null) {
    if (courant === id) return true;
    if (vus.has(courant)) break;
    vus.add(courant);
    courant = parId.get(courant)?.parent_id ?? null;
  }
  return false;
}

export type SourceDeplacement =
  | { kind: "repertoire"; id: string }
  | { kind: "document"; id: string };

export type VerdictDeplacement =
  | { ok: true; parentCible: string | null }
  | { ok: false; message: string };

/**
 * Vérifie qu'on peut déposer une source sur une sous-chemise (ou la racine).
 * Les refus API (cycle, doublon) sont anticipés ici pour un message FR immédiat.
 */
export function validerDeplacement(
  source: SourceDeplacement,
  parentCible: string | null,
  jeu: JeuClasseur,
): VerdictDeplacement {
  if (source.kind === "repertoire") {
    const rep = jeu.repertoires.find((r) => r.id === source.id);
    if (rep === undefined || estEnCorbeille(rep.supprime_le)) {
      return { ok: false, message: "Cette sous-chemise n'est plus disponible." };
    }
    if (rep.parent_id === parentCible) {
      return { ok: false, message: "La sous-chemise est déjà à cet emplacement." };
    }
    if (parentCible !== null) {
      const cible = jeu.repertoires.find((r) => r.id === parentCible);
      if (cible === undefined || estEnCorbeille(cible.supprime_le)) {
        return { ok: false, message: "La sous-chemise de destination est introuvable." };
      }
    }
    if (estDansDescendanceOuSoi(source.id, parentCible, jeu.repertoires)) {
      return {
        ok: false,
        message: "Une sous-chemise ne peut pas aller dans sa propre descendance.",
      };
    }
    if (
      nomDejaPris(rep.nom, parentCible, {
        repertoires: jeu.repertoires,
        documents: jeu.documents,
        saufId: rep.id,
      })
    ) {
      return {
        ok: false,
        message: `« ${rep.nom} » existe déjà dans cette sous-chemise. Renommez-le d'abord.`,
      };
    }
    return { ok: true, parentCible };
  }

  const doc = jeu.documents.find((d) => d.id === source.id);
  if (doc === undefined || estEnCorbeille(doc.supprime_le)) {
    return { ok: false, message: "Ce document n'est plus disponible." };
  }
  if (doc.repertoire_id === parentCible) {
    return { ok: false, message: "Le document est déjà à cet emplacement." };
  }
  if (parentCible !== null) {
    const cible = jeu.repertoires.find((r) => r.id === parentCible);
    if (cible === undefined || estEnCorbeille(cible.supprime_le)) {
      return { ok: false, message: "La sous-chemise de destination est introuvable." };
    }
  }
  if (
    nomDejaPris(doc.nom, parentCible, {
      repertoires: jeu.repertoires,
      documents: jeu.documents,
      saufId: doc.id,
    })
  ) {
    return {
      ok: false,
      message: `« ${doc.nom} » existe déjà dans cette sous-chemise. Renommez-le d'abord.`,
    };
  }
  return { ok: true, parentCible };
}

/** MIME interne du glisser-déposer entre éléments du classeur. */
export const MIME_DEPLACEMENT_CLASSEUR = "application/x-legalos-classeur";

export function encoderSourceDeplacement(source: SourceDeplacement): string {
  return JSON.stringify(source);
}

export function decoderSourceDeplacement(brut: string): SourceDeplacement | null {
  try {
    const valeur = JSON.parse(brut) as unknown;
    if (valeur === null || typeof valeur !== "object") return null;
    const obj = valeur as { kind?: unknown; id?: unknown };
    if ((obj.kind === "repertoire" || obj.kind === "document") && typeof obj.id === "string") {
      return { kind: obj.kind, id: obj.id };
    }
    return null;
  } catch {
    return null;
  }
}
