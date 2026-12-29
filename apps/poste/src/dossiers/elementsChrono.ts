/** Mails, documents et factures d'un dossier, tels qu'un intercalaire personnalisé les montre et les propose. */

export type TypeRattachable = "mail" | "piece" | "facture";
/** Une audience a pu être rattachée par le passé : elle se montre, mais ne se propose plus. */
type TypeElement = TypeRattachable | "audience";

export type ElementDossier<T extends TypeElement = TypeElement> = {
  type: T;
  id: string;
  titre: string;
  /** Jour civil (AAAA-MM-JJ, Paris) ; `null` : sans date (brouillon de facture). */
  jour: string | null;
};

export type LienIntercalaire = {
  id: string;
  intercalaire_id: string;
  type_element: string;
  element_id: string;
};

export const LIBELLES_TYPE: Record<TypeElement, string> = {
  mail: "Mail",
  piece: "Document",
  facture: "Facture",
  audience: "Audience",
};

export type LigneIntercalaire = LienIntercalaire & {
  /** `null` : l'élément n'est plus dans le dossier (supprimé, à la corbeille ou déplacé). */
  element: ElementDossier | null;
};

const cle = (type: string, id: string) => `${type}:${id}`;

export function lignesIntercalaire(liens: readonly LienIntercalaire[], elements: readonly ElementDossier[]): LigneIntercalaire[] {
  const parCle = new Map(elements.map((element) => [cle(element.type, element.id), element]));
  return liens.map((lien) => ({ ...lien, element: parCle.get(cle(lien.type_element, lien.element_id)) ?? null }));
}

/** Éléments à proposer, du plus récent au plus ancien ; ceux de l'intercalaire restent, marqués. */
export function choixElements(
  elements: readonly ElementDossier[],
  liens: readonly LienIntercalaire[],
  recherche: string,
): (ElementDossier<TypeRattachable> & { dejaPresent: boolean })[] {
  const presents = new Set(liens.map((lien) => cle(lien.type_element, lien.element_id)));
  const simple = (texte: string) => texte.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("fr");
  const terme = simple(recherche.trim());
  return elements
    .filter((element): element is ElementDossier<TypeRattachable> => element.type !== "audience")
    .filter((element) => simple(element.titre).includes(terme))
    .sort((a, b) => (b.jour ?? "9999").localeCompare(a.jour ?? "9999") || a.titre.localeCompare(b.titre, "fr"))
    .map((element) => ({ ...element, dejaPresent: presents.has(cle(element.type, element.id)) }));
}

export function titreFacture(facture: { numero: string | null; type: string | null; objet: string | null }): string {
  const numero = facture.numero?.trim() ?? "";
  const genre = facture.type === "avoir" ? "Avoir" : "Facture";
  const objet = facture.objet?.trim() ?? "";
  return [numero === "" ? `${genre} en brouillon` : `${genre} ${numero}`, objet].filter((part) => part !== "").join(", ");
}
