import {
  appliquerCoordonnees,
  champsFicheVides,
  estProfessionReglementee,
  libelleCapital,
  type ContactListe,
  type CoordonneeLue,
  type NatureContactListe,
  type ProfessionReglementee,
  type TypeClientListe,
} from "@/contacts/listeContacts";
import type { LienAffiche } from "@/contacts/liensContacts";
import { getPowerSyncDatabase } from "@/sync/database";

type LigneSql = {
  id: string;
  nature: string;
  nature_annuaire: string | null;
  organisme_genre: string | null;
  organisme_type: string | null;
  referentiel_id: string | null;
  adresse_normalisee: string | null;
  horaires_phrase: string | null;
  telephone_public: string | null;
  email_public: string | null;
  site_public: string | null;
  codes_insee_ressort: string | null;
  cour_appel_ressort_id: string | null;
  statut_referentiel: string | null;
  designation_proposee: string | null;
  designation_etat: string | null;
  nom: string;
  siren: string | null;
  numero_tva: string | null;
  type_client: string;
  civilite: string | null;
  accord: string | null;
  prenoms: string | null;
  nom_naissance: string | null;
  date_naissance: string | null;
  lieu_naissance: string | null;
  nationalite: string | null;
  profession: string | null;
  situation_familiale: string | null;
  forme: string | null;
  capital_centimes: number | null;
  monnaie: string | null;
  greffe_rcs: string | null;
  activite: string | null;
  profession_reglementee: string | null;
  barreau: string | null;
  toque: string | null;
  specialite: string | null;
  cour_appel: string | null;
  archivee: number | null;
  source_import: string | null;
  importe_le: string | null;
};

function parserCodesRessort(brut: string | null): string[] {
  if (brut === null || brut.trim() === "") return [];
  try {
    const v = JSON.parse(brut) as unknown;
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  } catch {
    /* ignore */
  }
  return [];
}

type LienSql = {
  id: string;
  contact_source_id: string;
  contact_cible_id: string;
  source_civilite: string | null;
  source_prenoms: string | null;
  source_nom: string;
  cible_nom: string;
  type_lien: string;
  fonction: string | null;
  libelle: string | null;
  represente_societe: number | null;
  debut: string | null;
  fin: string | null;
  source: string | null;
};

type CoordSql = {
  contact_id: string;
  genre: string;
  usage: string;
  valeur: string;
  principale: number | null;
  pays: string | null;
  cree_le: string | null;
};

function estNature(valeur: string): valeur is NatureContactListe {
  return valeur === "physique" || valeur === "morale";
}

function estTypeClient(valeur: string): valeur is TypeClientListe {
  return valeur === "professionnel" || valeur === "particulier" || valeur === "etranger";
}

function versContact(ligne: LigneSql): ContactListe | null {
  if (!estNature(ligne.nature) || !estTypeClient(ligne.type_client)) return null;
  const code: ProfessionReglementee | null = estProfessionReglementee(ligne.profession_reglementee)
    ? ligne.profession_reglementee
    : null;
  const accord = ligne.accord === "masculin" || ligne.accord === "feminin" ? ligne.accord : null;
  const natureAnnuaire =
    ligne.nature_annuaire === "organisme" ||
    ligne.nature_annuaire === "physique" ||
    ligne.nature_annuaire === "morale"
      ? ligne.nature_annuaire
      : ligne.nature;
  const organismeGenre =
    ligne.organisme_genre === "juridiction" || ligne.organisme_genre === "administration"
      ? ligne.organisme_genre
      : null;
  const statut =
    ligne.statut_referentiel === "actif" || ligne.statut_referentiel === "retire"
      ? ligne.statut_referentiel
      : null;
  const designationEtat =
    ligne.designation_etat === "proposee" || ligne.designation_etat === "validee"
      ? ligne.designation_etat
      : null;
  return {
    id: ligne.id,
    nature: ligne.nature,
    nom: ligne.nom,
    siren: ligne.siren,
    numeroTva: ligne.numero_tva,
    typeClient: ligne.type_client,
    professionReglementee: code !== null,
    ...champsFicheVides(),
    // Après champsFicheVides : celui-ci pose natureAnnuaire à undefined.
    natureAnnuaire,
    organismeGenre,
    organismeType: ligne.organisme_type,
    referentielId: ligne.referentiel_id,
    adresseNormalisee: ligne.adresse_normalisee,
    horairesPhrase: ligne.horaires_phrase,
    telephonePublic: ligne.telephone_public,
    emailPublic: ligne.email_public,
    sitePublic: ligne.site_public,
    codesInseeRessort: parserCodesRessort(ligne.codes_insee_ressort),
    courAppelRessortId: ligne.cour_appel_ressort_id,
    statutReferentiel: statut,
    designationProposee: ligne.designation_proposee,
    designationEtat,
    civilite: ligne.civilite,
    accordSaisi: accord,
    prenoms: ligne.prenoms,
    nomNaissance: ligne.nom_naissance,
    dateNaissance: ligne.date_naissance,
    lieuNaissance: ligne.lieu_naissance,
    nationalite: ligne.nationalite,
    profession: ligne.profession,
    situationFamiliale: ligne.situation_familiale,
    forme: ligne.forme,
    capitalCentimes: ligne.capital_centimes,
    monnaie: ligne.monnaie,
    activite: ligne.activite,
    capitalLibelle:
      ligne.capital_centimes === null ? null : libelleCapital(ligne.capital_centimes, ligne.monnaie),
    greffe: ligne.greffe_rcs,
    professionCode: code,
    barreau: ligne.barreau,
    toque: ligne.toque,
    specialite: ligne.specialite,
    courAppel: ligne.cour_appel,
    archivee: ligne.archivee === 1,
    sourceImport: ligne.source_import,
    importeLe: ligne.importe_le,
  };
}

export type ChambreServiceSql = {
  id: string;
  contact_id: string;
  nom: string;
  email: string | null;
  telephone: string | null;
  note: string | null;
  revision: number | null;
};

/** Nom public d'un organisme avant son renommage par le référentiel. */
export type AncienNom = { contactId: string; ancienNom: string; jusquAu: string };

export type AnnuaireLocal = {
  contacts: ContactListe[];
  coordonnees: CoordonneeLue[];
  liens: LienAffiche[];
  chambresServices: {
    id: string;
    contactId: string;
    genre: "chambre" | "service";
    nom: string;
    email: string | null;
    telephone: string | null;
    note: string | null;
    revision: number;
  }[];
  anciensNoms: AncienNom[];
};

/** Annuaire lu dans la base locale : fiches, coordonnées, liens, chambres, services et anciens noms. */
export async function lireAnnuaireLocal(): Promise<AnnuaireLocal> {
  const database = await getPowerSyncDatabase();
  const rows = await database.getAll<LigneSql>(
    `SELECT id, nature, nature_annuaire, organisme_genre, organisme_type, referentiel_id,
      adresse_normalisee, horaires_phrase, telephone_public, email_public, site_public,
      codes_insee_ressort, cour_appel_ressort_id, statut_referentiel, designation_proposee, designation_etat,
      nom, siren, numero_tva, type_client, civilite, accord, prenoms,
      nom_naissance, date_naissance, lieu_naissance, nationalite, profession, situation_familiale, forme,
      capital_centimes, monnaie, greffe_rcs, activite, profession_reglementee, barreau,
      toque, specialite, cour_appel, archivee, source_import, importe_le
     FROM contacts ORDER BY nom COLLATE NOCASE`,
  );
  const coords = await database.getAll<CoordSql>(
    "SELECT contact_id, genre, usage, valeur, principale, pays, cree_le FROM contact_coordonnees",
  );
  const liens = await database.getAll<LienSql>(
    `SELECT l.id, l.contact_source_id, l.contact_cible_id, l.type_lien, l.fonction, l.libelle,
      l.represente_societe, l.debut, l.fin, s.civilite AS source_civilite, s.prenoms AS source_prenoms,
      l.source, s.nom AS source_nom, c.nom AS cible_nom
     FROM contact_liens l
     JOIN contacts s ON s.id = l.contact_source_id
     JOIN contacts c ON c.id = l.contact_cible_id`,
  );
  const [chambres, services, anciensNoms] = await Promise.all([
    database.getAll<ChambreServiceSql>(
      "SELECT id, contact_id, nom, email, telephone, note, revision FROM contact_chambres",
    ),
    database.getAll<ChambreServiceSql>(
      "SELECT id, contact_id, nom, email, telephone, note, revision FROM contact_services",
    ),
    database.getAll<AncienNom>(
      `SELECT contact_id AS contactId, ancien_nom AS ancienNom, jusqu_au AS jusquAu
       FROM contact_noms_historiques ORDER BY jusqu_au DESC, ancien_nom`,
    ),
  ]);
  const contacts: ContactListe[] = [];
  for (const ligne of rows) {
    const contact = versContact(ligne);
    if (contact !== null) contacts.push(contact);
  }
  const coordonnees: CoordonneeLue[] = coords.map((ligne) => ({
    contactId: ligne.contact_id,
    genre: ligne.genre,
    usage: ligne.usage,
    valeur: ligne.valeur,
    principale: ligne.principale === 1,
    pays: ligne.pays,
    creeLe: ligne.cree_le ?? "",
  }));
  const versChambre = (
    ligne: ChambreServiceSql,
    genre: "chambre" | "service",
  ): AnnuaireLocal["chambresServices"][number] => ({
    id: ligne.id,
    contactId: ligne.contact_id,
    genre,
    nom: ligne.nom,
    email: ligne.email,
    telephone: ligne.telephone,
    note: ligne.note,
    revision: ligne.revision ?? 1,
  });
  return {
    contacts: appliquerCoordonnees(contacts, coordonnees),
    coordonnees,
    liens: liens.map((ligne) => ({
      id: ligne.id,
      sourceId: ligne.contact_source_id,
      cibleId: ligne.contact_cible_id,
      sourceCivilite: ligne.source_civilite,
      sourcePrenoms: ligne.source_prenoms,
      sourceNom: ligne.source_nom,
      cibleNom: ligne.cible_nom,
      typeLien: ligne.type_lien,
      fonction: ligne.fonction,
      libelle: ligne.libelle,
      representeSociete: ligne.represente_societe === 1,
      debut: ligne.debut,
      fin: ligne.fin,
      source: ligne.source,
    })),
    chambresServices: [
      ...chambres.map((l) => versChambre(l, "chambre")),
      ...services.map((l) => versChambre(l, "service")),
    ],
    anciensNoms,
  };
}
