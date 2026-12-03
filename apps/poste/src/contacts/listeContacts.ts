import { accordDe, civiliteRefusee, titreProfession } from "@/contacts/designation";
import { deElide } from "@/contacts/elision";
import { formeSansPrecision, sigleForme } from "@/contacts/formesJuridiques";
import { sirenEnGroupes } from "@/contacts/redactionActe";
import { civiliteCourte } from "@/contacts/liensContacts";
import { formatMontantRond } from "@/lib/format";

export type NatureContactListe = "physique" | "morale";

/** Nature affichée dans l'annuaire, y compris les organismes du référentiel. */
export type NatureAnnuaire = "physique" | "morale" | "organisme";

export type GenreOrganisme = "juridiction" | "administration";

export type TypeClientListe = "professionnel" | "particulier" | "etranger";

export type AccordGrammatical = "masculin" | "feminin";

export type ProfessionReglementee =
  | "avocat"
  | "commissaire_justice"
  | "notaire"
  | "expert_judiciaire"
  | "administrateur_judiciaire"
  | "mandataire_judiciaire"
  | "expert_comptable"
  | "commissaire_comptes";

export type RepresentantFiche = {
  fonction: string;
  civilite: string;
  prenoms: string;
  nom: string;
  accord: AccordGrammatical;
};

export type ContactListe = {
  id: string;
  nature: NatureContactListe;
  /** `organisme` pour une juridiction ou une administration du référentiel. Absent = `nature`. */
  natureAnnuaire?: NatureAnnuaire;
  organismeGenre: GenreOrganisme | null;
  organismeType: string | null;
  referentielId: string | null;
  adresseNormalisee: string | null;
  horairesPhrase: string | null;
  telephonePublic: string | null;
  emailPublic: string | null;
  sitePublic: string | null;
  /** Codes INSEE du ressort, JSON ou liste déjà parsée côté lecteur. */
  codesInseeRessort: string[];
  courAppelRessortId: string | null;
  statutReferentiel: "actif" | "retire" | null;
  designationProposee: string | null;
  designationEtat: "proposee" | "validee" | null;
  nom: string;
  siren: string | null;
  numeroTva: string | null;
  typeClient: TypeClientListe;
  /** Vrai quand la fiche porte une profession réglementée. Absent des contacts déjà en base. */
  professionReglementee: boolean;
  civilite: string | null;
  accordSaisi: AccordGrammatical | null;
  prenoms: string | null;
  nomNaissance: string | null;
  dateNaissance: string | null;
  lieuNaissance: string | null;
  nationalite: string | null;
  profession: string | null;
  /** Code de situation familiale, ou null. */
  situationFamiliale: string | null;
  adresseDomicile: string | null;
  forme: string | null;
  /** Capital en centimes. Null si le montant n'est pas saisi. */
  capitalCentimes: number | null;
  monnaie: string | null;
  capitalLibelle: string | null;
  greffe: string | null;
  adresseSiege: string | null;
  activite: string | null;
  representant: RepresentantFiche | null;
  professionCode: ProfessionReglementee | null;
  barreau: string | null;
  toque: string | null;
  specialite: string | null;
  courAppel: string | null;
  /** Vrai quand la fiche est archivée : lisible, plus proposée à la saisie. */
  archivee?: boolean;
  /** Identifiant de la source d'un import de registre (colonne `source_import`). */
  sourceImport?: string | null;
  /** Instant de l'import (colonne `importe_le`). */
  importeLe?: string | null;
  /** Date d'immatriculation, en date civile. Pas encore dans le schéma : null hors galerie. */
  immatriculeLe?: string | null;
  /** Pièce d'après laquelle le capital a été saisi, ex. « le procès-verbal du 12 mars 2025 ». Pas encore dans le schéma : null hors galerie. */
  sourceCapital?: string | null;
};

export function champsFicheVides(): Omit<
  ContactListe,
  "id" | "nature" | "nom" | "siren" | "numeroTva" | "typeClient" | "professionReglementee"
> {
  return {
    natureAnnuaire: undefined,
    organismeGenre: null,
    organismeType: null,
    referentielId: null,
    adresseNormalisee: null,
    horairesPhrase: null,
    telephonePublic: null,
    emailPublic: null,
    sitePublic: null,
    codesInseeRessort: [],
    courAppelRessortId: null,
    statutReferentiel: null,
    designationProposee: null,
    designationEtat: null,
    civilite: null,
    accordSaisi: null,
    prenoms: null,
    nomNaissance: null,
    dateNaissance: null,
    lieuNaissance: null,
    nationalite: null,
    profession: null,
    situationFamiliale: null,
    adresseDomicile: null,
    forme: null,
    capitalCentimes: null,
    monnaie: null,
    capitalLibelle: null,
    greffe: null,
    adresseSiege: null,
    activite: null,
    representant: null,
    professionCode: null,
    barreau: null,
    toque: null,
    specialite: null,
    courAppel: null,
  };
}

export type FiltreContacts = "tous" | "personnes" | "societes" | "professions" | "organismes";

export const FILTRES_CONTACTS: { id: FiltreContacts; label: string }[] = [
  { id: "tous", label: "Tous" },
  { id: "personnes", label: "Personnes" },
  { id: "societes", label: "Sociétés" },
  { id: "professions", label: "Professions" },
  { id: "organismes", label: "Juridictions et administrations" },
];

export type OngletFicheContact =
  | "general"
  | "structure"
  | "participations"
  | "chambres"
  | "liens"
  | "dossiers"
  | "factures"
  | "mails"
  | "notes";

export const ONGLETS_FICHE: { id: OngletFicheContact; label: string }[] = [
  { id: "general", label: "Général" },
  { id: "structure", label: "Structure" },
  { id: "participations", label: "Participations" },
  { id: "chambres", label: "Chambres et services" },
  { id: "liens", label: "Liens" },
  { id: "dossiers", label: "Dossiers" },
  { id: "factures", label: "Factures" },
  { id: "mails", label: "Mails" },
  { id: "notes", label: "Notes" },
];

export function natureAnnuaireDe(contact: Pick<ContactListe, "nature" | "natureAnnuaire">): NatureAnnuaire {
  return contact.natureAnnuaire ?? contact.nature;
}

export function estOrganisme(contact: Pick<ContactListe, "nature" | "natureAnnuaire">): boolean {
  return natureAnnuaireDe(contact) === "organisme";
}

/** Sous-titre de l'écran Contacts : contacts d'un côté, organismes utilisés de l'autre. */
export function sousTitreAnnuaire(contacts: ContactListe[]): string {
  const organismes = contacts.filter(estOrganisme).length;
  const autres = contacts.length - organismes;
  const contactTxt = `${String(autres)} contact${autres > 1 ? "s" : ""}`;
  const orgTxt = `${String(organismes)} juridiction${organismes > 1 ? "s" : ""} et administration${organismes > 1 ? "s" : ""} utilisée${organismes > 1 ? "s" : ""}`;
  return `${contactTxt}, ${orgTxt}`;
}

export function libelleRessort(codes: string[]): string | null {
  if (codes.length === 0) return null;
  if (codes.length === 1) return "1 commune";
  return `${String(codes.length)} communes`;
}

/**
 * Onglets d'une fiche, comme la maquette : « Factures » n'apparaît que si le contact a des
 * factures. Les autres onglets sont toujours présents ; leur compteur ne s'affiche que s'il dépasse zéro.
 */
export function ongletsFiche(
  compteurs: Partial<Record<OngletFicheContact, number>>,
  options?: {
    organisme?: boolean;
    juridiction?: boolean;
    /** Personne morale : onglet Structure. */
    morale?: boolean;
    /** Afficher Participations (détenteur ou société avec participations détenues). */
    participations?: boolean;
  },
): { id: OngletFicheContact; label: string }[] {
  return ONGLETS_FICHE.filter((entree) => {
    if (entree.id === "factures") {
      if (options?.organisme) return false;
      return (compteurs.factures ?? 0) > 0;
    }
    if (entree.id === "structure") {
      if (options?.organisme) return false;
      return options?.morale === true;
    }
    if (entree.id === "participations") {
      if (options?.organisme) return false;
      return options?.participations === true;
    }
    if (options?.organisme) {
      if (entree.id === "liens" || entree.id === "mails") return false;
      if (entree.id === "chambres") return options.juridiction === true;
      return true;
    }
    if (entree.id === "chambres") return false;
    return true;
  });
}

export function correspondFiltre(contact: ContactListe, filtre: FiltreContacts): boolean {
  if (filtre === "tous") return true;
  if (filtre === "organismes") return estOrganisme(contact);
  if (estOrganisme(contact)) return false;
  if (filtre === "personnes") return contact.nature === "physique";
  if (filtre === "societes") return contact.nature === "morale";
  return contact.professionReglementee;
}

function sansAccent(valeur: string): string {
  return valeur.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("fr");
}

function compact(valeur: string): string {
  return sansAccent(valeur).replace(/\s/g, "");
}

export function correspondRecherche(contact: ContactListe, recherche: string, corps = ""): boolean {
  const q = sansAccent(recherche.trim());
  if (q === "") return true;
  const qCompact = q.replace(/\s/g, "");
  const haystack = sansAccent([contact.prenoms, contact.nom, corps].filter((part) => part !== null && part !== "").join(" "));
  const compactHaystack = compact([contact.siren, contact.numeroTva, corps].filter((part) => part !== null).join(" "));
  return haystack.includes(q) || (qCompact !== "" && compactHaystack.includes(qCompact));
}

/** Fiches encore proposées quand on saisit un intervenant ou une partie. */
export function contactsProposables(contacts: readonly ContactListe[]): ContactListe[] {
  return contacts.filter((contact) => contact.archivee !== true);
}

export function filtrerContacts(
  contacts: readonly ContactListe[],
  filtre: FiltreContacts,
  recherche: string,
  corpsParId?: ReadonlyMap<string, string>,
): ContactListe[] {
  return contacts.filter(
    (contact) =>
      correspondFiltre(contact, filtre) &&
      correspondRecherche(contact, recherche, corpsParId?.get(contact.id) ?? ""),
  );
}

export type GroupeContacts = { lettre: string; contacts: ContactListe[] };

/** Un seul collateur pour tout le tri : en créer un par comparaison coûte plusieurs secondes sur dix mille fiches. */
const COLLATEUR_NOMS = new Intl.Collator("fr", { sensitivity: "base" });

export function grouperAlphabetique(contacts: readonly ContactListe[]): GroupeContacts[] {
  const tries = [...contacts].sort((a, b) => COLLATEUR_NOMS.compare(a.nom, b.nom));
  const groupes: GroupeContacts[] = [];
  for (const contact of tries) {
    const brut = contact.nom.trim().charAt(0);
    const lettre = brut === "" ? "#" : brut.toLocaleUpperCase("fr");
    const dernier = groupes.at(-1);
    if (dernier !== undefined && dernier.lettre === lettre) dernier.contacts.push(contact);
    else groupes.push({ lettre, contacts: [contact] });
  }
  return groupes;
}

/** Lignes affichées d'emblée dans la liste : plus d'un écran, rendues avant le reste. */
export const PREMIER_LOT_LISTE = 60;

/** Lignes ajoutées à chaque passe pendant que le reste de la liste se complète en arrière-plan. */
export const LOT_SUIVANT_LISTE = 300;

/**
 * Les `maximum` premières lignes de la liste, groupes et ordre conservés. La liste de dix mille contacts s'affiche
 * ainsi par lots : le premier écran paraît tout de suite, le reste suit sans bloquer la frappe.
 */
export function tronquerGroupes(groupes: readonly GroupeContacts[], maximum: number): GroupeContacts[] {
  const gardes: GroupeContacts[] = [];
  let restant = maximum;
  for (const groupe of groupes) {
    if (restant <= 0) break;
    gardes.push(restant >= groupe.contacts.length ? groupe : { lettre: groupe.lettre, contacts: groupe.contacts.slice(0, restant) });
    restant -= groupe.contacts.length;
  }
  return gardes;
}

export function compteursFiltres(contacts: readonly ContactListe[]): Record<FiltreContacts, number> {
  return {
    tous: contacts.length,
    personnes: contacts.filter((contact) => !estOrganisme(contact) && contact.nature === "physique")
      .length,
    societes: contacts.filter((contact) => !estOrganisme(contact) && contact.nature === "morale")
      .length,
    professions: contacts.filter(
      (contact) => !estOrganisme(contact) && contact.professionReglementee,
    ).length,
    organismes: contacts.filter(estOrganisme).length,
  };
}

export function libelleNature(nature: NatureContactListe): string {
  return nature === "physique" ? "Personne physique" : "Personne morale";
}

export function libelleOrganisme(contact: ContactListe): string {
  if (contact.organismeGenre === "juridiction") return "Juridiction";
  if (contact.organismeGenre === "administration") return "Administration";
  return "Juridiction ou administration";
}

/** « au capital de 50 000 € » ; sans centimes quand le montant est rond, avec centimes seulement s'ils existent. */
export function libelleCapital(centimes: number, monnaie: string | null): string {
  return `au capital de ${formatMontantRond(centimes, monnaie === null || monnaie === "" ? "EUR" : monnaie)}`;
}

const PROFESSIONS: ReadonlySet<string> = new Set([
  "avocat",
  "commissaire_justice",
  "notaire",
  "expert_judiciaire",
  "administrateur_judiciaire",
  "mandataire_judiciaire",
  "expert_comptable",
  "commissaire_comptes",
]);

export function estProfessionReglementee(code: string | null): code is ProfessionReglementee {
  return code !== null && PROFESSIONS.has(code);
}

export type CoordonneeLue = {
  contactId: string;
  genre: string;
  usage: string;
  valeur: string;
  principale: boolean;
  creeLe: string;
  /** Pays saisi pour une adresse à l'étranger. Vide en France. */
  pays?: string | null;
};

/** Coordonnées regroupées par fiche : une seule passe, pour que les calculs sur tout l'annuaire restent linéaires. */
export function coordonneesParContact(lignes: readonly CoordonneeLue[]): Map<string, CoordonneeLue[]> {
  const parContact = new Map<string, CoordonneeLue[]>();
  for (const ligne of lignes) {
    const liste = parContact.get(ligne.contactId);
    if (liste === undefined) parContact.set(ligne.contactId, [ligne]);
    else liste.push(ligne);
  }
  return parContact;
}

/** Reprend l'adresse principale du domicile ou du siège, quand elle existe. */
export function appliquerCoordonnees(contacts: readonly ContactListe[], lignes: readonly CoordonneeLue[]): ContactListe[] {
  const parContact = coordonneesParContact(lignes);
  return contacts.map((contact) => {
    const siennes = parContact.get(contact.id) ?? [];
    const domicile = adressePrincipale(siennes, contact.id, "domicile");
    const siege = adressePrincipale(siennes, contact.id, "siege");
    return {
      ...contact,
      adresseDomicile: domicile ?? contact.adresseDomicile,
      adresseSiege: siege ?? contact.adresseSiege,
    };
  });
}

function adressePrincipale(lignes: readonly CoordonneeLue[], contactId: string, usage: string): string | null {
  const trouvees = lignes.filter(
    (ligne) =>
      ligne.contactId === contactId &&
      ligne.genre === "adresse" &&
      ligne.usage === usage &&
      ligne.principale,
  );
  trouvees.sort((a, b) => b.creeLe.localeCompare(a.creeLe));
  const valeur = trouvees[0]?.valeur.trim() ?? "";
  return valeur === "" ? null : valeur;
}

export function libelleTypeClient(typeClient: TypeClientListe): string {
  if (typeClient === "professionnel") return "Professionnel";
  if (typeClient === "particulier") return "Particulier";
  return "Étranger";
}

/** Nature pour l'étiquette de fiche, d'après la maquette : « Personne physique, avocate ». */
export function natureEtiquetteFiche(contact: ContactListe): string {
  if (estOrganisme(contact)) return libelleOrganisme(contact);
  const base = libelleNature(contact.nature);
  const profession = professionAccordee(contact);
  return profession === null ? base : `${base}, ${profession.toLocaleLowerCase("fr")}`;
}

/**
 * Nom affiché dans la liste et la tête de fiche, d'après la maquette : premier prénom et nom,
 * précédés de « Me » pour la civilité Maître ; dénomination pour une société.
 */
export function libelleListeContact(contact: ContactListe): string {
  if (estOrganisme(contact)) return contact.nom.trim();
  if (contact.nature === "morale") {
    const nom = contact.nom.trim();
    const sigle = sigleForme(contact.forme);
    if (sigle === "" || nom.toLocaleUpperCase("fr").startsWith(`${sigle} `)) return nom;
    return `${sigle} ${nom}`;
  }
  const prenom = contact.prenoms?.trim().split(/\s+/u)[0] ?? "";
  const me = contact.civilite?.trim() === "Maître" ? "Me" : "";
  return [me, prenom, contact.nom.trim()].filter((partie) => partie !== "").join(" ");
}

/** Deux lettres pour la pastille d'une personne physique. */
export function initialesListeContact(contact: ContactListe): string {
  const prenom = contact.prenoms?.trim() ?? "";
  const nom = contact.nom.trim();
  const premiere = Array.from(prenom)[0];
  const seconde = Array.from(nom)[0];
  if (premiere !== undefined && seconde !== undefined) {
    return (premiere + seconde).toLocaleUpperCase("fr");
  }
  if (seconde !== undefined) return seconde.toLocaleUpperCase("fr");
  if (premiere !== undefined) return premiere.toLocaleUpperCase("fr");
  return "";
}

/** SIREN espacé par groupes de trois chiffres pour la ligne meta. */
export function sirenListeContact(siren: string | null | undefined): string {
  return sirenEnGroupes(siren);
}

export function majusculeInitiale(texte: string): string {
  const premiere = Array.from(texte)[0];
  return premiere === undefined ? texte : premiere.toLocaleUpperCase("fr") + texte.slice(premiere.length);
}

/** Profession réglementée accordée à la civilité (« Avocate »), ou null sans profession réglementée. */
export function professionAccordee(contact: ContactListe): string | null {
  const code = contact.professionCode;
  if (code === null) return null;
  const civilite = contact.civilite?.trim() ?? "";
  const accord =
    civilite === "" || civiliteRefusee(civilite) ? contact.accordSaisi : accordDe(civilite, contact.accordSaisi);
  return majusculeInitiale(titreProfession(code, accord ?? "masculin"));
}

const PROFESSION_A_COMPLETER = "Profession à compléter";

/**
 * Ligne meta sous le nom, d'après la maquette : profession (et barreau) puis ville pour une personne,
 * ville puis SIREN pour une société. Séparateur : virgule + espace (pas de point médian).
 */
export function metaListeContact(contact: ContactListe, ville = ""): string {
  const parties: string[] = [];
  const villeNette = ville.trim();
  if (estOrganisme(contact)) {
    if (contact.organismeType !== null && contact.organismeType !== "") {
      parties.push(contact.organismeType.replaceAll("_", " "));
    }
    if (villeNette !== "") parties.push(villeNette);
    const ressort = libelleRessort(contact.codesInseeRessort);
    if (ressort !== null) parties.push(ressort);
    return parties.join(", ");
  }
  const profession = professionAccordee(contact);
  if (contact.nature === "morale") {
    if (profession !== null) parties.push(profession);
    if (villeNette !== "") parties.push(villeNette);
    const siren = sirenListeContact(contact.siren);
    if (siren !== "") parties.push(`SIREN ${siren}`);
    return parties.join(", ");
  }
  if (profession !== null) {
    const barreau = contact.barreau?.trim() ?? "";
    if (contact.professionCode === "avocat" && barreau !== "") {
      parties.push(`${profession}, barreau ${deElide(barreau)}`);
    } else {
      parties.push(profession);
      if (villeNette !== "") parties.push(villeNette);
    }
    return parties.join(", ");
  }
  const libre = contact.profession?.trim() ?? "";
  parties.push(libre !== "" ? majusculeInitiale(libre) : PROFESSION_A_COMPLETER);
  if (villeNette !== "") parties.push(villeNette);
  return parties.join(", ");
}

/** Forme en toutes lettres pour la tête de fiche (« Société par actions simplifiée »). */
export function formeEnLettres(valeur: string): string {
  return majusculeInitiale(formeSansPrecision(valeur));
}

/** Sous-titre de la tête de fiche, d'après la maquette. */
export function sousTitreFiche(contact: ContactListe, ville = ""): string {
  const villeNette = ville.trim();
  if (contact.nature === "morale") {
    const forme = contact.forme?.trim() ?? "";
    const capital =
      contact.capitalCentimes !== null
        ? libelleCapital(contact.capitalCentimes, contact.monnaie)
        : (contact.capitalLibelle?.trim() ?? "");
    const tete = [forme !== "" ? formeEnLettres(forme) : "", capital].filter((part) => part !== "").join(" ");
    return [tete, villeNette].filter((part) => part !== "").join(", ");
  }
  const profession = professionAccordee(contact);
  if (profession !== null) {
    const barreau = contact.barreau?.trim() ?? "";
    const cour = contact.courAppel?.trim() ?? "";
    if (contact.professionCode === "avocat" && barreau !== "") return `${profession} au barreau ${deElide(barreau)}`;
    if (cour !== "") return `${profession}, ressort de la cour d'appel ${deElide(cour)}`;
    return [profession, villeNette].filter((part) => part !== "").join(", ");
  }
  const libre = contact.profession?.trim() ?? "";
  return [libre !== "" ? majusculeInitiale(libre) : PROFESSION_A_COMPLETER, villeNette]
    .filter((part) => part !== "")
    .join(", ");
}

/** Nom court d'une fiche dans un lien, d'après la maquette : « Mme Claire Ferrand », « SAS Ferrand Métal ». */
export function nomCourtContact(contact: ContactListe): string {
  if (contact.nature === "morale") return libelleListeContact(contact);
  const prenom = contact.prenoms?.trim().split(/\s+/u)[0] ?? "";
  return [civiliteCourte(contact.civilite), prenom, contact.nom.trim()].filter((partie) => partie !== "").join(" ");
}
