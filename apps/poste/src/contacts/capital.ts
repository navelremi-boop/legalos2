/**
 * Calculs de répartition du capital et des droits de vote (jalon Structures et capital).
 * Hors composants React. Valeurs attendues des tests écrites à la main.
 */

export type NatureTitres = "parts_sociales" | "actions";
export type RegimeVote = "legal" | "statutaire";
export type ModeDetention = "pleine_propriete" | "nue_propriete" | "usufruit" | "indivision";

export type CategorieTitres = {
  id: string;
  libelle: string;
  nombreTitres: number;
  /** 0 = sans droit de vote ; 1 = une voix ; 2 = double. */
  voixParTitre: number;
};

export type EtatCapital = {
  id: string;
  societeId: string;
  dateEffet: string;
  montantCentimes: number;
  monnaie: string;
  capitalVariable: boolean;
  natureTitres: NatureTitres;
  regimeVote: RegimeVote;
  regimeVoteTexte: string | null;
  /** Présent à la lecture locale ; absent des jeux de calcul unitaires. */
  source?: string | null;
  categories: readonly CategorieTitres[];
};

export type GroupeParticipation = {
  id: string;
  categorieId: string;
  nature: "demembrement" | "indivision";
  nombreTitres: number;
};

export type Participation = {
  id: string;
  societeId: string;
  detenteurId: string;
  categorieId: string;
  nombreTitres: number;
  mode: ModeDetention;
  groupeId: string | null;
  dateEntree: string;
  dateSortie: string | null;
  /** Présent à la lecture locale ; absent des jeux de calcul unitaires. */
  origine?: string | null;
  source?: string | null;
};

export type MouvementCapital = {
  id: string;
  date: string;
  libelle: string;
  source: string | null;
};

export type PartDetenteur = {
  detenteurId: string;
  titres: number;
  voix: number;
  /** true si la part regroupe un démembrement (affichage hachuré). */
  demembree: boolean;
};

export type Repartition = {
  totalTitres: number;
  totalVoix: number;
  valeurNominaleCentimes: number | null;
  parts: readonly PartDetenteur[];
  titresNonRenseignes: number;
  voixNonRenseignees: number;
};

function jour(date: string): string {
  return date.slice(0, 10);
}

/** Participation en vigueur à la date (entrée ≤ date < sortie ou sortie absente). */
export function participationEnVigueur(p: Participation, aDate: string): boolean {
  const d = jour(aDate);
  if (jour(p.dateEntree) > d) return false;
  if (p.dateSortie !== null && jour(p.dateSortie) <= d) return false;
  return true;
}

/** État du capital applicable à la date : le plus récent dont date_effet ≤ date. */
export function etatADate(etats: readonly EtatCapital[], aDate: string): EtatCapital | null {
  const d = jour(aDate);
  const candidats = etats
    .filter((e) => jour(e.dateEffet) <= d)
    .sort((a, b) => jour(b.dateEffet).localeCompare(jour(a.dateEffet)));
  return candidats[0] ?? null;
}

/**
 * Pièce d'après laquelle le capital affiché a été saisi : celle de l'état en vigueur, s'il porte ce montant. Un capital
 * modifié depuis sur la fiche n'a plus de source connue.
 */
export function sourceDuCapital(
  etats: readonly EtatCapital[],
  societeId: string,
  montantCentimes: number | null,
  aDate: string,
): string | null {
  const etat = etatADate(etats.filter((e) => e.societeId === societeId), aDate);
  return etat?.montantCentimes === montantCentimes ? (etat.source ?? null) : null;
}

export function totalTitresCategories(categories: readonly CategorieTitres[]): number {
  return categories.reduce((s, c) => s + c.nombreTitres, 0);
}

/** Montant ÷ nombre total de titres, en centimes entiers (troncature). Absent si aucun titre. */
export function valeurNominaleCentimes(etat: EtatCapital): number | null {
  const total = totalTitresCategories(etat.categories);
  if (total === 0) return null;
  return Math.trunc(etat.montantCentimes / total);
}

/**
 * Qui vote pour une participation démembrée.
 * Régime légal (art. 1844 C. civ.) : le nu-propriétaire, sauf convention statutaire.
 */
export function votePourParticipation(
  mode: ModeDetention,
  regime: RegimeVote,
): "detenteur" | "aucun" {
  if (mode === "pleine_propriete" || mode === "indivision") return "detenteur";
  if (regime === "legal") {
    return mode === "nue_propriete" ? "detenteur" : "aucun";
  }
  // Statutaire : le texte décide ; par défaut on attribue au nu-propriétaire comme le légal
  // si le texte ne précise pas autrement — le poste affichera le texte ; le calcul suit le légal.
  return mode === "nue_propriete" ? "detenteur" : "aucun";
}

function titresUniquesParCategorie(
  participations: readonly Participation[],
  groupes: readonly GroupeParticipation[],
  categorieId: string,
): number {
  const vues = new Set<string>();
  let total = 0;
  for (const p of participations) {
    if (p.categorieId !== categorieId) continue;
    if (p.groupeId !== null) {
      if (vues.has(p.groupeId)) continue;
      vues.add(p.groupeId);
      const g = groupes.find((x) => x.id === p.groupeId);
      total += g?.nombreTitres ?? 0;
    } else {
      total += p.nombreTitres;
    }
  }
  return total;
}

export type ExcedentCategorie = {
  categorieId: string;
  libelle: string;
  date: string;
  detenu: number;
  plafond: number;
  excedent: number;
};

/** Contrôle d'excédent : titres détenus (groupes comptés une fois) ≤ titres de la catégorie. */
export function controlerExcedent(entree: {
  etat: EtatCapital;
  participations: readonly Participation[];
  groupes: readonly GroupeParticipation[];
  aDate: string;
}): ExcedentCategorie[] {
  const enCours = entree.participations.filter(
    (p) => p.societeId === entree.etat.societeId && participationEnVigueur(p, entree.aDate),
  );
  const out: ExcedentCategorie[] = [];
  for (const cat of entree.etat.categories) {
    const detenu = titresUniquesParCategorie(enCours, entree.groupes, cat.id);
    if (detenu > cat.nombreTitres) {
      out.push({
        categorieId: cat.id,
        libelle: cat.libelle,
        date: jour(entree.aDate),
        detenu,
        plafond: cat.nombreTitres,
        excedent: detenu - cat.nombreTitres,
      });
    }
  }
  return out;
}

function dateFrancaise(iso: string): string {
  const [y, m, d] = jour(iso).split("-");
  if (y === undefined || m === undefined || d === undefined) return iso;
  return `${d}/${m}/${y}`;
}

export function messageExcedent(e: ExcedentCategorie): string {
  return `À la date du ${dateFrancaise(e.date)}, la catégorie « ${e.libelle} » compte ${String(e.detenu)} titres détenus pour ${String(e.plafond)} émis (excédent : ${String(e.excedent)}).`;
}

/**
 * Répartition capital / voix à une date.
 * Démembrement : une part hachurée (detenteurId du premier nu-propriétaire du groupe pour le clic,
 * titres = taille du groupe ; voix selon le régime).
 */
export function repartir(entree: {
  etat: EtatCapital;
  participations: readonly Participation[];
  groupes: readonly GroupeParticipation[];
  aDate: string;
}): Repartition {
  const enCours = entree.participations.filter(
    (p) => p.societeId === entree.etat.societeId && participationEnVigueur(p, entree.aDate),
  );
  const catParId = new Map(entree.etat.categories.map((c) => [c.id, c]));
  const totalTitres = totalTitresCategories(entree.etat.categories);
  const totalVoix = entree.etat.categories.reduce(
    (s, c) => s + c.nombreTitres * c.voixParTitre,
    0,
  );

  type Acc = { titres: number; voix: number; demembree: boolean };
  const parDetenteur = new Map<string, Acc>();
  const groupesVus = new Set<string>();

  const ajouter = (detenteurId: string, titres: number, voix: number, demembree: boolean) => {
    const prev = parDetenteur.get(detenteurId) ?? { titres: 0, voix: 0, demembree: false };
    prev.titres += titres;
    prev.voix += voix;
    prev.demembree = prev.demembree || demembree;
    parDetenteur.set(detenteurId, prev);
  };

  for (const p of enCours) {
    const cat = catParId.get(p.categorieId);
    if (cat === undefined) continue;

    if (p.groupeId !== null) {
      if (groupesVus.has(p.groupeId)) continue;
      groupesVus.add(p.groupeId);
      const g = entree.groupes.find((x) => x.id === p.groupeId);
      if (g === undefined) continue;
      const membres = enCours.filter((x) => x.groupeId === p.groupeId);
      if (g.nature === "demembrement") {
        const nu = membres.find((m) => m.mode === "nue_propriete");
        const voteNu = votePourParticipation("nue_propriete", entree.etat.regimeVote) === "detenteur";
        const detenteurClic = nu?.detenteurId ?? membres[0]?.detenteurId;
        if (detenteurClic === undefined) continue;
        const voix = voteNu ? g.nombreTitres * cat.voixParTitre : 0;
        ajouter(detenteurClic, g.nombreTitres, voix, true);
      } else {
        // Indivision : chaque indivisaire a sa quote ; titres du groupe comptés une fois
        // pour le non-renseigné, mais affichés répartis au prorata des parts saisies.
        const sommeParts = membres.reduce((s, m) => s + m.nombreTitres, 0);
        for (const m of membres) {
          const partTitres =
            sommeParts === 0 ? 0 : (g.nombreTitres * m.nombreTitres) / sommeParts;
          ajouter(m.detenteurId, partTitres, partTitres * cat.voixParTitre, false);
        }
      }
      continue;
    }

    ajouter(p.detenteurId, p.nombreTitres, p.nombreTitres * cat.voixParTitre, false);
  }

  const parts: PartDetenteur[] = [...parDetenteur.entries()].map(([detenteurId, a]) => ({
    detenteurId,
    titres: a.titres,
    voix: a.voix,
    demembree: a.demembree,
  }));

  const titresAlloues = parts.reduce((s, p) => s + p.titres, 0);
  const voixAllouees = parts.reduce((s, p) => s + p.voix, 0);

  return {
    totalTitres,
    totalVoix,
    valeurNominaleCentimes: valeurNominaleCentimes(entree.etat),
    parts,
    titresNonRenseignes: Math.max(0, totalTitres - titresAlloues),
    voixNonRenseignees: Math.max(0, totalVoix - voixAllouees),
  };
}

export function pourcentage(part: number, total: number): number {
  if (total === 0) return 0;
  return (part * 100) / total;
}

/** Affichage : une décimale si besoin, sinon entier. */
export function formaterPourcentage(part: number, total: number): string {
  const p = pourcentage(part, total);
  const arrondi = Math.round(p * 10) / 10;
  return Number.isInteger(arrondi) ? String(arrondi) : arrondi.toFixed(1).replace(".", ",");
}

/**
 * Liens « associé » dérivés des participations en cours (pas de double saisie).
 * Source = détenteur, cible = société.
 */
/**
 * Mouvements datés (états du capital et entrées/sorties de participations), du plus récent au plus ancien.
 * L'atténuation des mouvements postérieurs à la date affichée se fait à l'affichage.
 */
export function mouvementsCapital(entree: {
  societeId: string;
  etats: readonly EtatCapital[];
  participations: readonly Participation[];
  noms: ReadonlyMap<string, string>;
}): MouvementCapital[] {
  const out: MouvementCapital[] = [];
  for (const e of entree.etats) {
    if (e.societeId !== entree.societeId) continue;
    const titres = e.categories.reduce((s, c) => s + c.nombreTitres, 0);
    const nature = e.natureTitres === "actions" ? "actions" : "parts sociales";
    out.push({
      id: `etat:${e.id}`,
      date: e.dateEffet,
      libelle: `État du capital au ${e.dateEffet} : ${String(titres)} ${nature}`,
      source: e.source ?? null,
    });
  }
  for (const p of entree.participations) {
    if (p.societeId !== entree.societeId) continue;
    const nom = entree.noms.get(p.detenteurId) ?? p.detenteurId;
    const origine = p.origine && p.origine !== "autre" ? ` (${p.origine})` : "";
    out.push({
      id: `entree:${p.id}`,
      date: p.dateEntree,
      libelle: `Entrée de ${String(p.nombreTitres)} titre(s) pour ${nom}${origine}`,
      source: p.source ?? null,
    });
    if (p.dateSortie !== null) {
      out.push({
        id: `sortie:${p.id}`,
        date: p.dateSortie,
        libelle: `Sortie de ${String(p.nombreTitres)} titre(s) pour ${nom}`,
        source: p.source ?? null,
      });
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
}

export function liensAssociesDerives(entree: {
  participations: readonly Participation[];
  aDate: string;
  contacts: ReadonlyArray<{
    id: string;
    nom: string;
    civilite: string | null;
    prenoms: string | null;
  }>;
}): {
  id: string;
  sourceId: string;
  cibleId: string;
  sourceCivilite: string | null;
  sourcePrenoms: string | null;
  sourceNom: string;
  cibleNom: string;
  typeLien: "associe";
  fonction: null;
  libelle: null;
  representeSociete: false;
  debut: string;
  fin: string | null;
  source: null;
}[] {
  const noms = new Map(entree.contacts.map((c) => [c.id, c]));
  const vus = new Set<string>();
  const out: ReturnType<typeof liensAssociesDerives> = [];
  for (const p of entree.participations) {
    if (!participationEnVigueur(p, entree.aDate)) continue;
    const cle = `${p.detenteurId}|${p.societeId}`;
    if (vus.has(cle)) continue;
    vus.add(cle);
    const det = noms.get(p.detenteurId);
    const soc = noms.get(p.societeId);
    out.push({
      id: `participation:${cle}`,
      sourceId: p.detenteurId,
      cibleId: p.societeId,
      sourceCivilite: det?.civilite ?? null,
      sourcePrenoms: det?.prenoms ?? null,
      sourceNom: det?.nom ?? p.detenteurId,
      cibleNom: soc?.nom ?? p.societeId,
      typeLien: "associe",
      fonction: null,
      libelle: null,
      representeSociete: false,
      debut: p.dateEntree,
      fin: p.dateSortie,
      source: null,
    });
  }
  return out;
}
