import { column, Schema, Table } from "@powersync/common";

/**
 * Schéma client PowerSync minimal (miroir des tables synchronisées — phase contrats J0.6).
 * Aligné avec docs/sync-streams.md ; parité Postgres à valider par test instance.
 */

const cabinets = new Table({
  slug: column.text,
  nom: column.text,
  totp_obligatoire: column.integer,
  cree_le: column.text,
  revision: column.integer,
  /** Modèle de référence du cabinet (R0) ; lecture hors ligne. */
  reference_modele: column.text,
  /** Politique `annuelle` | `jamais` ; pas de séquence ni d'initiales en local. */
  reference_remise_a_zero: column.text,
});

const journalModifications = new Table(
  {
    cabinet_id: column.text,
    /** Nul pour les enregistrements du cabinet ; sinon id du dossier. */
    dossier_id: column.text,
    table_cible: column.text,
    enregistrement_id: column.text,
    champ: column.text,
    valeur_remplacee: column.text,
    valeur_appliquee: column.text,
    revision_base: column.integer,
    revision_appliquee: column.integer,
    conflit: column.integer,
    poste_id: column.text,
    cree_le: column.text,
  },
  { indexes: { enregistrement: ["enregistrement_id"], dossier: ["dossier_id"] } },
);

/** Refus serveur (400/403/404/409) — local, hors synchronisation (docs/conflits.md § 5). */
const refusSync = new Table(
  {
    table_cible: column.text,
    enregistrement_id: column.text,
    operation: column.text,
    statut: column.integer,
    message: column.text,
    cree_le: column.text,
  },
  { localOnly: true },
);

const postes = new Table(
  {
    cabinet_id: column.text,
    user_id: column.text,
    device_label: column.text,
    registered_at: column.text,
    revoked_at: column.text,
  },
  { indexes: { cabinet: ["cabinet_id"], user: ["user_id"] } },
);

const dossiers = new Table(
  {
    cabinet_id: column.text,
    /** Attribuée par le serveur (§ 3.4) ; null hors ligne jusqu’à sync. */
    reference: column.text,
    /** Avocat responsable (UUID) ; initiales de la référence figées à l’attribution. */
    responsable_id: column.text,
    nom: column.text,
    chemise: column.text,
    juridiction: column.text,
    numero_rg: column.text,
    type_dossier: column.text,
    etape: column.text,
    restreint: column.integer,
    /** Aligné sur `restreint` (CHECK serveur) ; source de vérité partagée. */
    visibilite: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { cabinet: ["cabinet_id"], rg: ["numero_rg"], reference: ["reference"] } },
);

const documents = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    repertoire_id: column.text,
    nom: column.text,
    supprime_le: column.text,
    supprime_par: column.text,
    parent_avant: column.text,
    visibilite: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"], repertoire: ["repertoire_id"] } },
);

const documentVersions = new Table(
  {
    document_id: column.text,
    cabinet_id: column.text,
    dossier_id: column.text,
    numero: column.integer,
    empreinte: column.text,
    taille: column.integer,
    auteur_id: column.text,
    visibilite: column.text,
    texte: column.text,
    parent_numero: column.integer,
    cree_le: column.text,
  },
  { indexes: { document: ["document_id"] } },
);

/** Arborescence de fichiers par dossier (contrat serveur documents phase 2). */
const repertoires = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    parent_id: column.text,
    nom: column.text,
    ordre: column.integer,
    supprime_le: column.text,
    supprime_par: column.text,
    parent_avant: column.text,
    origine_modele_sous_chemise_id: column.text,
    visibilite: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"], parent: ["parent_id"] } },
);

const parties = new Table(
  {
    dossier_id: column.text,
    cabinet_id: column.text,
    role: column.text,
    nom: column.text,
    contact_id: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"] } },
);

const tempsSaisis = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    intervenant_id: column.text,
    minutes: column.integer,
    libelle: column.text,
    taux_centimes_heure: column.integer,
    ht_centimes: column.integer,
    visibilite: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"] } },
);

const typesDiligence = new Table(
  {
    cabinet_id: column.text,
    code: column.text,
    categorie: column.text,
    libelle: column.text,
    unite: column.text,
    prix_defaut_centimes: column.integer,
    actif: column.integer,
    systeme: column.integer,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { cabinet: ["cabinet_id"] } },
);

const diligences = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    date_diligence: column.text,
    intervenant_id: column.text,
    description: column.text,
    type_id: column.text,
    quantite_milli: column.integer,
    prix_unitaire_centimes: column.integer,
    montant_ht_centimes: column.integer,
    facturable: column.integer,
    etat: column.text,
    brouillon_id: column.text,
    facture_id: column.text,
    origine: column.text,
    auteur_id: column.text,
    historique: column.text,
    visibilite: column.text,
    temps_id: column.text,
    revision: column.integer,
    cree_le: column.text,
    modifie_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"] } },
);

const conventionsHonoraires = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    statut: column.text,
    mode: column.text,
    document_id: column.text,
    signe_nom: column.text,
    motif_levee: column.text,
    levee_le: column.text,
    date_hors_application: column.text,
    visibilite: column.text,
    revision: column.integer,
    cree_le: column.text,
    modifie_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"] } },
);

const brouillonsFacture = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    temps_id: column.text,
    numero: column.integer,
    ht_centimes: column.integer,
    libelle: column.text,
    intervenant_id: column.text,
    taux_centimes_heure: column.integer,
    visibilite: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"] } },
);

const tauxHoraires = new Table(
  {
    cabinet_id: column.text,
    client_partie_id: column.text,
    dossier_id: column.text,
    intervenant_id: column.text,
    centimes_par_heure: column.integer,
    visibilite: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { cabinet: ["cabinet_id"], dossier: ["dossier_id"] } },
);

/** Intercalaires personnalisés (§ 7.4) — hors standards Chrono / Procédure / … */
const intercalairesPersonnalises = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    nom: column.text,
    revision: column.integer,
    visibilite: column.text,
    restreint: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"] } },
);

/** Rattachements (classement supplémentaire ; l'élément reste dans le chrono). */
const intercalaireElements = new Table(
  {
    intercalaire_id: column.text,
    dossier_id: column.text,
    type_element: column.text,
    element_id: column.text,
    revision: column.integer,
    visibilite: column.text,
    restreint: column.integer,
    cree_le: column.text,
  },
  { indexes: { intercalaire: ["intercalaire_id"], dossier: ["dossier_id"] } },
);

/** Annuaire du cabinet (un flux, pas un seau par dossier). */
const contacts = new Table(
  {
    cabinet_id: column.text,
    nature: column.text,
    nature_annuaire: column.text,
    nom: column.text,
    siren: column.text,
    numero_tva: column.text,
    type_client: column.text,
    civilite: column.text,
    accord: column.text,
    prenoms: column.text,
    nom_naissance: column.text,
    date_naissance: column.text,
    lieu_naissance: column.text,
    nationalite: column.text,
    profession: column.text,
    forme: column.text,
    capital_centimes: column.integer,
    monnaie: column.text,
    greffe_rcs: column.text,
    activite: column.text,
    profession_reglementee: column.text,
    barreau: column.text,
    toque: column.text,
    specialite: column.text,
    cour_appel: column.text,
    situation_familiale: column.text,
    organisme_genre: column.text,
    organisme_type: column.text,
    referentiel_id: column.text,
    nom_brut: column.text,
    adresse_brute: column.text,
    adresse_normalisee: column.text,
    horaires_bruts: column.text,
    horaires_phrase: column.text,
    telephone_public: column.text,
    email_public: column.text,
    site_public: column.text,
    code_insee_siege: column.text,
    codes_insee_ressort: column.text,
    cour_appel_ressort_id: column.text,
    statut_referentiel: column.text,
    designation_proposee: column.text,
    designation_etat: column.text,
    designation_auteur_id: column.text,
    designation_le: column.text,
    a_completer: column.integer,
    archivee: column.integer,
    fusionnee_dans: column.text,
    source_import: column.text,
    importe_le: column.text,
    regime_vote: column.text,
    regime_vote_texte: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { cabinet: ["cabinet_id"] } },
);

/** États datés du capital d'une personne morale. */
const capitalEtats = new Table(
  {
    cabinet_id: column.text,
    societe_id: column.text,
    date_effet: column.text,
    montant_centimes: column.integer,
    monnaie: column.text,
    capital_variable: column.integer,
    nature_titres: column.text,
    source: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { societe: ["societe_id"] } },
);

/** Catégories de titres d'un état du capital. */
const categoriesTitres = new Table(
  {
    cabinet_id: column.text,
    capital_etat_id: column.text,
    libelle: column.text,
    nombre_titres: column.integer,
    voix_par_titre: column.integer,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { etat: ["capital_etat_id"] } },
);

/** Groupe de démembrement ou d'indivision. */
const participationGroupes = new Table(
  {
    cabinet_id: column.text,
    societe_id: column.text,
    genre: column.text,
    nombre_titres: column.integer,
    categorie_libelle: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { societe: ["societe_id"] } },
);

/** Participations au capital. */
const participations = new Table(
  {
    cabinet_id: column.text,
    societe_id: column.text,
    detenteur_id: column.text,
    categorie_libelle: column.text,
    nombre_titres: column.integer,
    mode: column.text,
    groupe_id: column.text,
    date_entree: column.text,
    date_sortie: column.text,
    origine: column.text,
    source: column.text,
    note: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { societe: ["societe_id"], detenteur: ["detenteur_id"] } },
);

/** Chambres d'une juridiction (couche cabinet). */
const contactChambres = new Table(
  {
    cabinet_id: column.text,
    contact_id: column.text,
    nom: column.text,
    email: column.text,
    telephone: column.text,
    note: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { contact: ["contact_id"] } },
);

/** Services d'un organisme (couche cabinet). */
const contactServices = new Table(
  {
    cabinet_id: column.text,
    contact_id: column.text,
    nom: column.text,
    email: column.text,
    telephone: column.text,
    note: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { contact: ["contact_id"] } },
);

/** Anciens noms publics après renommage du référentiel. */
const contactNomsHistoriques = new Table(
  {
    cabinet_id: column.text,
    contact_id: column.text,
    ancien_nom: column.text,
    jusqu_au: column.text,
    cree_le: column.text,
  },
  { indexes: { contact: ["contact_id"] } },
);

/** Préférences de synchronisation du référentiel DILA. */
const cabinetReferentielPrefs = new Table(
  {
    cabinet_id: column.text,
    types_administration: column.text,
    departements: column.text,
    revision: column.integer,
    maj_le: column.text,
  },
  { indexes: { cabinet: ["cabinet_id"] } },
);

/** Instances successives d'un dossier (juridiction, RG, décision). */
const dossierInstances = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    ordre: column.integer,
    degre: column.text,
    juridiction_contact_id: column.text,
    chambre: column.text,
    numero_rg: column.text,
    date_saisine: column.text,
    acte_saisine: column.text,
    date_decision: column.text,
    nature_decision: column.text,
    sens_decision: column.text,
    a_rapprocher: column.integer,
    texte_origine_juridiction: column.text,
    visibilite: column.text,
    restreint: column.integer,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"], juridiction: ["juridiction_contact_id"] } },
);

/** Liens entre contacts du cabinet (mandats, associés, parenté). Pas de dossier. */
const contactLiens = new Table(
  {
    cabinet_id: column.text,
    contact_source_id: column.text,
    contact_cible_id: column.text,
    type_lien: column.text,
    fonction: column.text,
    libelle: column.text,
    represente_societe: column.integer,
    pour_le_compte_de: column.text,
    debut: column.text,
    fin: column.text,
    source: column.text,
    note: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { source: ["contact_source_id"], cible: ["contact_cible_id"] } },
);

/** Adresses, téléphones, e-mails et sites d'un contact. Une valeur principale par genre. */
const contactCoordonnees = new Table(
  {
    cabinet_id: column.text,
    contact_id: column.text,
    genre: column.text,
    usage: column.text,
    valeur: column.text,
    principale: column.integer,
    pays: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { contact: ["contact_id"] } },
);

/** Qualités d'intervenant, communes au cabinet. */
const qualites = new Table(
  {
    cabinet_id: column.text,
    code: column.text,
    libelle: column.text,
    admet_rattachement: column.integer,
    archivee: column.integer,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { cabinet: ["cabinet_id"], code: ["code"] } },
);

/** Modèles d'arborescence par type de dossier (Réglages ; règles de destination). */
const modelesArborescence = new Table(
  {
    cabinet_id: column.text,
    type_dossier: column.text,
    nom: column.text,
    repertoire_pieces_jointes_id: column.text,
    repertoire_fusion_id: column.text,
    repertoire_import_id: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { cabinet: ["cabinet_id"], type: ["type_dossier"] } },
);

/** Sous-chemises d'un modèle d'arborescence. */
const modeleSousChemises = new Table(
  {
    modele_id: column.text,
    cabinet_id: column.text,
    parent_id: column.text,
    nom: column.text,
    ordre: column.integer,
    cree_le: column.text,
  },
  { indexes: { modele: ["modele_id"], parent: ["parent_id"] } },
);

const factures = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    contact_id: column.text,
    /** Facture corrigée par cet avoir ; nul sur une facture. */
    facture_origine_id: column.text,
    numero: column.text,
    /** Montants en centimes, positifs aussi sur un avoir. */
    montant_ht_centimes: column.integer,
    montant_ttc_centimes: column.integer,
    /** Provisions déjà réglées, imputées sur cette facture : elles réduisent son reste dû. */
    provisions_imputees_centimes: column.integer,
    /** `facture` ou `avoir`. */
    type: column.text,
    statut: column.text,
    /** Objet saisi à la création du brouillon ; nul s'il n'y en a pas. */
    objet: column.text,
    /** Date d'émission (AAAA-MM-JJ, heure de Paris), posée par le serveur à la validation ; nulle sur un brouillon. */
    date_emission: column.text,
    /** Échéance (AAAA-MM-JJ) : émission plus le délai de paiement du cabinet ; nulle sur un brouillon. */
    date_echeance: column.text,
    /** 1 si créance irrécouvrable (sortie de l'encours) ; 0 sinon. */
    irrecouvrable: column.integer,
    irrecouvrable_motif: column.text,
    irrecouvrable_le: column.text,
    /** null (aucun dépôt demandé) | a_deposer | deposee (reçue, sans avis) | acceptee | rejetee. */
    statut_pa: column.text,
    /** Motif du rejet donné par la plateforme. */
    statut_pa_motif: column.text,
    /** Instant du statut ; nul sur un dépôt d'avant son enregistrement. */
    statut_pa_le: column.text,
  },
  { indexes: { contact: ["contact_id"], dossier: ["dossier_id"], origine: ["facture_origine_id"] } },
);

/**
 * Identité du cabinet pour la facturation (flux `identite_cabinet_cabinet`) : lecture seule côté poste. Seuls la
 * dénomination et l'indicateur « complète » descendent ; l'IBAN, le BIC et le reste restent sur le serveur et se
 * lisent en ligne (`GET /cabinet/identite`). L'identité s'écrit en ligne par l'API (`PATCH /cabinet/identite`).
 */
const identiteCabinet = new Table({
  cabinet_id: column.text,
  denomination: column.text,
  complete: column.integer,
  revision: column.integer,
});

const factureEncaissements = new Table(
  {
    facture_id: column.text,
    montant_centimes: column.integer,
    /** null (rien à transmettre) | a_transmettre | transmis | refuse, avec le motif de la plateforme. */
    transmission: column.text,
    transmission_motif: column.text,
  },
  { indexes: { facture: ["facture_id"] } },
);

/** Dépôts reçus par la plateforme agréée (lecture seule) ; l'état d'une facture est `factures.statut_pa`. */
const envoisPlateforme = new Table(
  {
    facture_id: column.text,
    identifiant_pa: column.text,
  },
  { indexes: { facture: ["facture_id"] } },
);

/**
 * Identité des membres du cabinet (flux `utilisateurs_cabinet`) : lecture seule côté poste, écrite en ligne par
 * l'API. Jamais un secret ; le rôle n'est pas synchronisé. Libellés composés par le module unique de libellé.
 */
const utilisateurs = new Table(
  {
    cabinet_id: column.text,
    email: column.text,
    civilite: column.text,
    prenom: column.text,
    nom: column.text,
    qualite: column.text,
    barreau: column.text,
    toque: column.text,
    initiales: column.text,
    actif: column.integer,
    revision: column.integer,
  },
  { indexes: { cabinet: ["cabinet_id"] } },
);

const contactNotes = new Table(
  {
    cabinet_id: column.text,
    contact_id: column.text,
    texte: column.text,
    auteur_id: column.text,
    revision: column.integer,
    cree_le: column.text,
    modifie_le: column.text,
  },
  { indexes: { contact: ["contact_id"] } },
);

/** Intervenants d'un dossier. Un dossier restreint ne descend que pour qui y a accès. */
const dossierIntervenants = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    contact_id: column.text,
    qualite_id: column.text,
    rattache_a: column.text,
    note: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"], contact: ["contact_id"] } },
);

/** Lien de dossiers, une ligne par sens. */
const dossierLiens = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    lie_a_id: column.text,
    revision: column.integer,
    visibilite: column.text,
    restreint: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"], lie: ["lie_a_id"] } },
);

/** Audiences, rendez-vous, tâches et échéances (§ 4.2 n° 4). Les invitations mail sont à part. */
const agendaElements = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    type_element: column.text,
    titre: column.text,
    debut: column.text,
    rappel_le: column.text,
    origine_calcul: column.text,
    jours_calcul: column.integer,
    mois_calcul: column.integer,
    annees_calcul: column.integer,
    /** Mois ajoutés pour la distance ; NULL : inconnu (lignes antérieures à la migration 089). */
    augmentation_mois: column.integer,
    /** Paramètres du calcul ; NULL : non enregistrés (lignes antérieures à la migration 096). */
    type_delai_calcul: column.text,
    regime_distance_calcul: column.text,
    siege_calcul: column.text,
    departement_siege_calcul: column.text,
    lieu_partie_calcul: column.text,
    departement_partie_calcul: column.text,
    role_partie_calcul: column.text,
    date_expedition_calcul: column.text,
    date_remise_calcul: column.text,
    /** Instant où l'élément a été marqué fait ; NULL : à faire. */
    fait_le: column.text,
    /** 1 : date d'une échéance calculée changée à la main. */
    debut_manuel: column.integer,
    note: column.text,
    revision: column.integer,
    visibilite: column.text,
    restreint: column.integer,
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"], debut: ["debut"] } },
);

/** Compte nominatif du titulaire. Pas de secret IMAP. */
const comptesMail = new Table(
  {
    cabinet_id: column.text,
    type_compte: column.text,
    titulaire_id: column.text,
    adresse: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { titulaire: ["titulaire_id"] } },
);

/** Invitation reçue, visible du seul titulaire. Pas de dossier. */
const invitationsAgenda = new Table(
  {
    cabinet_id: column.text,
    titulaire_id: column.text,
    uid_ical: column.text,
    sequence: column.integer,
    effet: column.text,
    fuseau: column.text,
    /** Heure civile du fuseau annoncé (`2026-10-06T09:00:00`, ou `2026-10-06` pour une journée entière). */
    debut: column.text,
    fin: column.text,
    /** Instant UTC déduit à la relève ; vide pour une heure flottante, une journée entière ou un fuseau inconnu. */
    debut_utc: column.text,
    fin_utc: column.text,
    objet: column.text,
    organisateur: column.text,
    /** Vrai quand le mail qui porte l'invitation vient de l'organisateur annoncé. */
    verifiee: column.integer,
    /** En-tête Message-ID du dernier message qui a créé ou mis à jour la ligne (`messages.message_id`). */
    message_id: column.text,
    /** `accepte`, `refuse`, `peut_etre`, ou vide tant que le titulaire n'a pas répondu à cette version. */
    reponse: column.text,
    repondu_le: column.text,
    revision: column.integer,
    cree_le: column.text,
  },
  { indexes: { titulaire: ["titulaire_id"], uid: ["uid_ical"] } },
);

const messages = new Table(
  {
    cabinet_id: column.text,
    dossier_id: column.text,
    message_id: column.text,
    objet: column.text,
    expediteur: column.text,
    destinataires_texte: column.text,
    pieces_texte: column.text,
    extrait_texte: column.text,
    etat_classement: column.text,
    suggestion_dossier_id: column.text,
    visibilite: column.text,
    restreint: column.integer,
    revision: column.integer,
    /** Texte déjà nettoyé, copié par le serveur pour la recherche hors ligne. */
    texte_brut: column.text,
    /** Déduit du compte mail. Un flux nominatif filtre dessus, sans secret. */
    titulaire_id: column.text,
    /** Lu, dossier IMAP et drapeaux : reflétés depuis le serveur, sans secret. */
    lu: column.integer,
    dossier_imap: column.text,
    drapeaux_texte: column.text,
    /** Rang d'arrivée, croissant et jamais modifié : le poste garde le plus grand déjà traité (notification de bureau). */
    arrivee_seq: column.integer,
    /** Vrai seulement pour un message arrivé après la première relève de sa boîte et encore non lu à l'arrivée. */
    arrivee_notifiable: column.integer,
    /** Date de l'en-tête `Date` du message (bornée côté serveur), nulle quand l'en-tête manque ou est illisible. */
    date_entete: column.text,
    /** Date d'arrivée sur le serveur : distincte de la date d'en-tête, jamais affichée à sa place. */
    cree_le: column.text,
  },
  { indexes: { dossier: ["dossier_id"], etat: ["etat_classement"], titulaire: ["titulaire_id"] } },
);

/** Dossier restreint suggéré pour un message à classer (même `id`) : seuls ses membres le reçoivent. */
const suggestionsRestreintes = new Table({ dossier_id: column.text });

/**
 * Brouillon de message (J11), propre à son auteur : flux `brouillons_titulaire`. Écrit sur le poste, envoyé à
 * l'API par la file d'upload (dernière écriture gagnante, docs/conflits.md). Les listes d'adresses sont une
 * adresse par ligne. `pieces_texte` est un JSON de résumés (jamais le contenu) : il ne s'écrit que côté serveur.
 * Ni `imap_etat` ni `expediteur` ne descendent sur le poste.
 */
const brouillonsMessage = new Table(
  {
    cabinet_id: column.text,
    auteur_id: column.text,
    compte_id: column.text,
    genre: column.text,
    origine_message_id: column.text,
    dossier_id: column.text,
    a: column.text,
    cc: column.text,
    cci: column.text,
    objet: column.text,
    corps_html: column.text,
    corps: column.text,
    message_id: column.text,
    en_reponse_a: column.text,
    references_texte: column.text,
    pieces_texte: column.text,
    revision: column.integer,
    cree_le: column.text,
    modifie_le: column.text,
  },
  { indexes: { auteur: ["auteur_id"] } },
);

export const AppSchema = new Schema({
  cabinets,
  journal_modifications: journalModifications,
  refus_sync: refusSync,
  postes,
  dossiers,
  parties,
  repertoires,
  documents,
  document_versions: documentVersions,
  temps_saisis: tempsSaisis,
  types_diligence: typesDiligence,
  diligences,
  conventions_honoraires: conventionsHonoraires,
  brouillons_facture: brouillonsFacture,
  taux_horaires: tauxHoraires,
  intercalaires_personnalises: intercalairesPersonnalises,
  intercalaire_elements: intercalaireElements,
  contacts,
  contact_coordonnees: contactCoordonnees,
  contact_liens: contactLiens,
  capital_etats: capitalEtats,
  categories_titres: categoriesTitres,
  participation_groupes: participationGroupes,
  participations,
  contact_chambres: contactChambres,
  contact_services: contactServices,
  contact_noms_historiques: contactNomsHistoriques,
  cabinet_referentiel_prefs: cabinetReferentielPrefs,
  dossier_instances: dossierInstances,
  qualites,
  modeles_arborescence: modelesArborescence,
  modele_sous_chemises: modeleSousChemises,
  factures,
  identite_cabinet: identiteCabinet,
  facture_encaissements: factureEncaissements,
  envois_plateforme: envoisPlateforme,
  contact_notes: contactNotes,
  utilisateurs,
  dossier_intervenants: dossierIntervenants,
  dossier_liens: dossierLiens,
  agenda_elements: agendaElements,
  invitations_agenda: invitationsAgenda,
  messages,
  suggestions_restreintes: suggestionsRestreintes,
  comptes_mail: comptesMail,
  brouillons_message: brouillonsMessage,
});

export type Database = (typeof AppSchema)["types"];
export type CabinetRecord = Database["cabinets"];
export type PosteRecord = Database["postes"];
export type DossierRecord = Database["dossiers"];
export type PartieRecord = Database["parties"];
export type TempsSaisiRecord = Database["temps_saisis"];
export type BrouillonFactureRecord = Database["brouillons_facture"];
export type TauxHoraireRecord = Database["taux_horaires"];
export type IntercalairePersonnaliseRecord = Database["intercalaires_personnalises"];
export type IntercalaireElementRecord = Database["intercalaire_elements"];
