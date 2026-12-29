import type { EtatEcheances } from "@/agenda/aSurveiller";
import type { LigneAgenda } from "@/agenda/lireAgenda";

export type FiltreDossier = "actifs" | "proche" | "restreints" | "clos";
export type TriDossier = "echeance" | "activite" | "reference";

/** Dossier tel que la liste le reçoit, agenda déjà réduit à ce qui est à surveiller. */
export type DossierBrut = {
  id: string;
  nom: string;
  chemise: string;
  reference: string | null;
  typeDossier: string | null;
  etape: string | null;
  juridiction: string | null;
  numeroRg: string | null;
  /** Tous les RG des instances (recherche) ; absent = seulement `numeroRg`. */
  rgsInstances?: string[];
  restreint: boolean;
  creeLe: string | null;
  echeances: EtatEcheances<LigneAgenda>;
  parties: string;
};

export type DossierVue = DossierBrut & {
  clos: boolean;
  /** Jours civils jusqu'à la prochaine échéance ou audience ; négatif si elle est dépassée ; `null` : aucune connue. */
  jours: number | null;
};

export type CompteursDossiers = {
  actifs: number;
  proche: number;
  restreints: number;
  clos: number;
};

export type GroupeDossiers = {
  titre: string;
  dossiers: DossierVue[];
};

const JOURS_PROCHE = 14;
const JOURS_SEMAINE = 7;

export function vueDossier(dossier: DossierBrut): DossierVue {
  return {
    ...dossier,
    clos: dossier.etape === "clos",
    jours: dossier.echeances.etat === "prochaine" ? dossier.echeances.prochaine.jours : null,
  };
}

/** « 12 dossiers actifs, 3 échéances cette semaine, 1 dépassée ». `lues` : faux si l'agenda n'a pas pu être lu. */
export function resumeListe(liste: readonly DossierVue[], lues: boolean): string {
  const actifs = liste.filter((dossier) => !dossier.clos);
  const compter = (nombre: number, un: string, plusieurs: string) => `${String(nombre)} ${nombre > 1 ? plusieurs : un}`;
  const semaine = actifs.filter(({ jours }) => jours !== null && jours >= 0 && jours <= JOURS_SEMAINE).length;
  const depassees = actifs.filter(({ jours }) => jours !== null && jours < 0).length;
  return [
    compter(actifs.length, "dossier actif", "dossiers actifs"),
    ...(lues ? [compter(semaine, "échéance cette semaine", "échéances cette semaine")] : ["échéances non lues"]),
    ...(depassees > 0 ? [compter(depassees, "dépassée", "dépassées")] : []),
  ].join(", ");
}

export function compteurs(liste: readonly DossierVue[]): CompteursDossiers {
  let actifs = 0;
  let proche = 0;
  let restreints = 0;
  let clos = 0;
  for (const dossier of liste) {
    if (dossier.restreint) restreints += 1;
    if (dossier.clos) {
      clos += 1;
      continue;
    }
    actifs += 1;
    if (dossier.jours !== null && dossier.jours <= JOURS_PROCHE) proche += 1;
  }
  return { actifs, proche, restreints, clos };
}

function normaliser(texte: string): string {
  return texte.toLowerCase();
}

function correspond(dossier: DossierVue, recherche: string): boolean {
  const q = normaliser(recherche.trim());
  if (q === "") return true;
  const haystack = normaliser(
    [
      dossier.nom,
      dossier.reference ?? "",
      dossier.numeroRg ?? "",
      ...(dossier.rgsInstances ?? []),
      dossier.juridiction ?? "",
      dossier.parties,
    ].join(" "),
  );
  return haystack.includes(q);
}

/** Une recherche porte sur tous les dossiers, clos compris, et ignore le filtre. */
export function filtrer(
  liste: readonly DossierVue[],
  filtre: FiltreDossier,
  recherche: string,
): DossierVue[] {
  if (recherche.trim() !== "") return liste.filter((dossier) => correspond(dossier, recherche));
  if (filtre === "actifs") return liste.filter((dossier) => !dossier.clos);
  if (filtre === "proche") {
    return liste.filter((dossier) => !dossier.clos && dossier.jours !== null && dossier.jours <= JOURS_PROCHE);
  }
  if (filtre === "restreints") return liste.filter((dossier) => dossier.restreint);
  return liste.filter((dossier) => dossier.clos);
}

function parJours(a: DossierVue, b: DossierVue): number {
  return (a.jours ?? 9999) - (b.jours ?? 9999);
}

function parActivite(a: DossierVue, b: DossierVue): number {
  return (b.creeLe ?? "").localeCompare(a.creeLe ?? "");
}

function parReference(a: DossierVue, b: DossierVue): number {
  return (b.reference ?? "").localeCompare(a.reference ?? "", "fr");
}

export function grouper(liste: readonly DossierVue[], tri: TriDossier): GroupeDossiers[] {
  if (tri === "activite") return [{ titre: "", dossiers: [...liste].sort(parActivite) }];
  if (tri === "reference") return [{ titre: "", dossiers: [...liste].sort(parReference) }];
  const depassees = liste.filter((d) => !d.clos && d.jours !== null && d.jours < 0).sort(parJours);
  const semaine = liste.filter((d) => !d.clos && d.jours !== null && d.jours >= 0 && d.jours <= JOURS_SEMAINE).sort(parJours);
  const ensuite = liste.filter((d) => !d.clos && d.jours !== null && d.jours > JOURS_SEMAINE).sort(parJours);
  const sansDate = (etat: DossierVue["echeances"]["etat"]) =>
    liste.filter((d) => !d.clos && d.echeances.etat === etat).sort(parActivite);
  const clos = liste.filter((d) => d.clos).sort(parActivite);
  const groupes: GroupeDossiers[] = [
    { titre: "Date illisible, à corriger", dossiers: sansDate("illisible") },
    { titre: "Échéance dépassée", dossiers: depassees },
    { titre: "Cette semaine", dossiers: semaine },
    { titre: "Dans les semaines qui viennent", dossiers: ensuite },
    { titre: "Sans échéance", dossiers: sansDate("aucune") },
    { titre: "Échéances non lues", dossiers: sansDate("non-lues") },
    { titre: "Clos", dossiers: clos },
  ];
  return groupes.filter((groupe) => groupe.dossiers.length > 0);
}

/** La liste reste affichée pendant la création : seul le panneau de droite change. */
export function panneauDroit(creation: boolean): "creation" | "apercu" {
  return creation ? "creation" : "apercu";
}
