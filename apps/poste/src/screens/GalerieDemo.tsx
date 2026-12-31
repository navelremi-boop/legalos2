import { useEffect, useMemo, useState } from "react";
import { BarreHaut } from "@/coque/BarreHaut";
import { MenuCompte } from "@/coque/MenuCompte";
import { HotePanneaux, PanneauLateral } from "@/coque/PanneauLateral";
import { MonProfil } from "@/identite/MonProfil";
import { CHRONO_DEMO } from "@/coque/chrono/donneesDemo";
import { DossierOuvert, DOSSIERS_DEMO } from "@/screens/DossierOuvert";
import { EcranAgenda } from "@/agenda/EcranAgenda";
import { instantPourHeureParis } from "@/agenda/fuseauParis";
import { decalerJour } from "@/agenda/navigationAgenda";
import { aujourdhuiParis } from "@/lib/jourParis";
import { EcranFacturation } from "@/facturation/EcranFacturation";
import { EcranTemps } from "@/screens/EcranTemps";
import { htTempsCentimes } from "@/facturation/ecrireTemps";
import { chronoArrete, secondesChrono, type EtatChrono } from "@/facturation/chronoTemps";
import { estAClasser } from "@/messagerie/classement";
import { EcranMails, type DemonstrationMails } from "@/messagerie/EcranMails";
import type { InvitationLocale } from "@/messagerie/typesMails";
import type { DemonstrationMessagerie } from "@/messagerie/ReglagesMessagerie";
import { Dossiers } from "@/screens/Dossiers";
import type { IntervenantAffiche } from "@/contacts/intervenants";
import { Contacts } from "@/screens/Contacts";
import {
  CAPITAL_GALERIE,
  COMPTES_DOSSIERS_GALERIE,
  CONTACTS_DEMO,
  HISTORIQUES_GALERIE,
  LIENS_CONTACTS_DEMO,
} from "@/contacts/jeuGalerie";
import type { CoordonneeLue } from "@/contacts/listeContacts";
import { Journee } from "@/screens/Journee";
import { EcranConnexion } from "@/onboarding/EcranConnexion";
import {
  contenuConnexion,
  ETATS_CONNEXION,
  LIBELLES_ETAT_CONNEXION,
  LIGNES_PREPARATION,
  progressionPreparation,
  type EtatConnexion,
} from "@/onboarding/etatsConnexion";
import { SaisieCode } from "@/onboarding/SaisieCode";
import { QUALITES_LIVREES } from "@/contacts/intervenants";
import type { ProfilMembre } from "@/identite/profilMembre";
import { Reglages } from "@/screens/Reglages";
import { CALCUL_METROPOLE, elementFictif, JOURNEE_DEMO } from "@/screens/journeeDemo";
import { DEMO_CABINET_ID } from "@/sync/demoCabinet";
import type { ChemiseId } from "@/lib/chemise";
import { fr } from "@/lib/fr";

const INTERVENANTS_DEMO: IntervenantAffiche[] = [
  {
    id: "societe",
    codeQualite: "client",
    libelleQualite: "client",
    prenoms: null,
    nom: "SARL Duclos Industrie",
    accord: null,
    rattacheA: null,
  },
  {
    id: "anne",
    codeQualite: "avocat",
    libelleQualite: "avocat",
    prenoms: "Anne",
    nom: "Perrin",
    accord: "feminin",
    rattacheA: "societe",
  },
];

const COORDONNEES_CONTACTS_DEMO: CoordonneeLue[] = [
  ["ferrand", "adresse", "siege", "14 rue de la Forge, 69007 Lyon", true],
  ["ferrand", "adresse", "facturation", "BP 3021, 69341 Lyon Cedex 07", true],
  ["ferrand", "telephone", "autre", "04 72 00 41 18", true],
  ["ferrand", "email", "autre", "direction@ferrand-metal.example", true],
  ["ferrand", "email", "autre", "compta@ferrand-metal.example", false],
  ["antoine", "adresse", "domicile", "8 chemin des Vignes, 69290 Craponne", true],
  ["antoine", "telephone", "autre", "06 71 22 40 93", true],
  ["antoine", "email", "autre", "a.ferrand@ferrand-metal.example", true],
  ["perrin", "adresse", "cabinet", "18 quai de Bondy, 69005 Lyon", true],
  ["perrin", "telephone", "autre", "04 78 37 52 10", true],
  ["perrin", "email", "autre", "a.perrin@perrin-avocats.example", true],
  ["claire", "adresse", "domicile", "8 chemin des Vignes, 69290 Craponne", true],
  ["claire", "email", "autre", "claire.ferrand@example.fr", true],
  ["hugo", "adresse", "domicile", "22 rue Chevreul, 69007 Lyon", true],
  ["afp", "adresse", "siege", "8 chemin des Vignes, 69290 Craponne", true],
  ["ferrandlog", "adresse", "siege", "5 avenue de l'Industrie, 69800 Saint-Priest", true],
  ["duclos", "adresse", "siege", "120 rue de la République, 69400 Villefranche-sur-Saône", true],
  ["banque", "adresse", "siege", "2 place de la Bourse, 69002 Lyon", true],
  ["rivegauche", "adresse", "siege", "31 cours Gambetta, 69003 Lyon", true],
  ["rivegauche", "telephone", "autre", "04 78 62 19 40", true],
  ["rambert", "adresse", "etude", "9 rue Servient, 69003 Lyon", true],
  ["rambert", "telephone", "autre", "04 78 95 60 21", true],
  ["moreau", "adresse", "domicile", "3 allée des Cèdres, 69130 Écully", true],
  ["moreau", "telephone", "autre", "04 78 33 08 51", true],
  ["perrache", "adresse", "siege", "11 cours de Verdun, 69002 Lyon", true],
  ["operrache", "adresse", "domicile", "27 quai Saint-Antoine, 69002 Lyon", true],
  ["operrache", "email", "autre", "o.perrache@holding-perrache.example", true],
  ["vasseur", "adresse", "cabinet", "6 rue de la Bourse, 69002 Lyon", true],
  ["vasseur", "email", "autre", "c.vasseur@vasseur-associes.example", true],
].map(([contactId, genre, usage, valeur, principale]) => ({
  contactId: String(contactId),
  genre: String(genre),
  usage: String(usage),
  valeur: String(valeur),
  principale: principale === true,
  creeLe: "2026-10-02T09:00:00Z",
}));

function jourDans(jours: number): string {
  return decalerJour(aujourdhuiParis(), jours);
}

/** Données fictives de la rubrique Messagerie des réglages (signature et modèles, sans appel à l'API). */
/** Membres du cabinet de la maquette (données fictives) : Réglages, Utilisateurs. La troisième identité reste à compléter. */
const UTILISATEURS_DEMO: readonly ProfilMembre[] = [
  {
    id: "membre-marchal",
    email: "julien.marchal@cabinet-marchal.example",
    role: "administrateur",
    etat: "actif",
    civilite: "monsieur",
    prenom: "Julien",
    nom: "Marchal",
    qualite: "avocat",
    barreau: "Lyon",
    toque: "1234",
    revision: 2,
  },
  {
    id: "membre-garnier",
    email: "ines.garnier@cabinet-marchal.example",
    role: "collaborateur",
    etat: "actif",
    civilite: "madame",
    prenom: "Inès",
    nom: "Garnier",
    qualite: "juriste",
    barreau: null,
    toque: null,
    revision: 1,
  },
  {
    id: "membre-assistant",
    email: "assistant@cabinet-marchal.example",
    role: "collaborateur",
    etat: "actif",
    civilite: null,
    prenom: null,
    nom: null,
    qualite: null,
    barreau: null,
    toque: null,
    revision: 1,
  },
];

const profilVideDemo = UTILISATEURS_DEMO[2];

const messagerieDemo: DemonstrationMessagerie = {
  comptes: [
    { id: "demo-compte-perso", adresse: "j.marchal@cabinet-marchal.example", typeCompte: "nominatif" },
    { id: "demo-compte-cabinet", adresse: "contact@cabinet-marchal.example", typeCompte: "classement" },
  ],
  signatures: {
    "demo-compte-perso":
      "<p><strong>Julien Marchal</strong><br>Avocat au Barreau de Lyon<br>Cabinet Marchal, 14 quai de la Pêcherie, 69001 Lyon<br>04 00 00 00 00</p>",
    "demo-compte-cabinet": "<p>Cabinet Marchal<br>14 quai de la Pêcherie, 69001 Lyon</p>",
  },
  sante: {
    comptes: [
      {
        compteId: "demo-compte-perso",
        adresse: "j.marchal@cabinet-marchal.example",
        typeCompte: "nominatif",
        etatConnexion: "connecte",
        derniereReleveLe: "2026-10-12T08:59:00Z",
        retardSecondes: 60,
        erreursAuthentification: 0,
        derniereErreurAuthentificationLe: null,
        envoisEnEchec: 0,
        alerte: false,
        motifs: [],
        oauth: false,
        fournisseur: null,
        corpsIndexes: 1240,
        corpsRestants: 310,
        corpsAbandonnes: 0,
      },
      {
        compteId: "demo-compte-partage",
        adresse: "contact@cabinet-marchal.example",
        typeCompte: "partage",
        etatConnexion: "connecte",
        derniereReleveLe: "2026-10-12T08:59:00Z",
        retardSecondes: 60,
        erreursAuthentification: 0,
        derniereErreurAuthentificationLe: null,
        envoisEnEchec: 0,
        alerte: false,
        motifs: [],
        oauth: false,
        fournisseur: null,
        corpsIndexes: 860,
        corpsRestants: 0,
        corpsAbandonnes: 2,
      },
      {
        compteId: "demo-compte-roux",
        adresse: "c.roux@cabinet-marchal.example",
        typeCompte: "nominatif",
        etatConnexion: "identifiants_refuses",
        derniereReleveLe: "2026-10-11T18:00:00Z",
        retardSecondes: 54_000,
        erreursAuthentification: 4,
        derniereErreurAuthentificationLe: "2026-10-12T06:12:00Z",
        envoisEnEchec: 0,
        alerte: true,
        motifs: ["identifiants_refuses"],
        oauth: false,
        fournisseur: null,
        corpsIndexes: 0,
        corpsRestants: 0,
        corpsAbandonnes: 0,
      },
      {
        compteId: "demo-compte-garnier",
        adresse: "a.garnier@cabinet-marchal.example",
        typeCompte: "nominatif",
        etatConnexion: "connecte",
        derniereReleveLe: "2026-10-12T08:58:00Z",
        retardSecondes: 120,
        erreursAuthentification: 0,
        derniereErreurAuthentificationLe: null,
        envoisEnEchec: 0,
        alerte: false,
        motifs: [],
        oauth: true,
        fournisseur: "microsoft",
        corpsIndexes: 0,
        corpsRestants: 0,
        corpsAbandonnes: 0,
      },
      {
        compteId: "demo-compte-lefort",
        adresse: "m.lefort@cabinet-marchal.example",
        typeCompte: "nominatif",
        etatConnexion: "identifiants_refuses",
        derniereReleveLe: "2026-10-11T17:30:00Z",
        retardSecondes: 55_000,
        erreursAuthentification: 3,
        derniereErreurAuthentificationLe: "2026-10-12T06:40:00Z",
        envoisEnEchec: 0,
        alerte: true,
        motifs: ["identifiants_refuses"],
        oauth: true,
        fournisseur: "gmail",
        corpsIndexes: 0,
        corpsRestants: 0,
        corpsAbandonnes: 0,
      },
    ],
    envoisEnEchec: 0,
    alerte: true,
  },
  modeles: [
    {
      id: "demo-modele-1",
      nom: "Accusé de réception de pièces",
      objet: "Accusé de réception de vos pièces",
      corpsHtml: "<p>Maître,</p><p>Nous accusons réception de vos pièces.</p>",
    },
    { id: "demo-modele-2", nom: "Demande de pièces au client", objet: "", corpsHtml: "<p>Madame, Monsieur,</p>" },
    { id: "demo-modele-3", nom: "Relance de provision", objet: "Provision sur honoraires", corpsHtml: "<p>Bonjour,</p>" },
  ],
};

function Champ({
  id,
  label,
  type = "text",
}: {
  id: string;
  label: string;
  type?: string;
}) {
  return (
    <label className="etiquette-champ mt-4" htmlFor={id}>
      {fr(label)}
      <input id={id} type={type} readOnly defaultValue="" className="champ mt-1" />
    </label>
  );
}

/** Champs des onze états de connexion, sans effet : la galerie ne connecte rien. */
function SaisieConnexion({ etat }: { etat: EtatConnexion }) {
  const parts = etat === "sync" ? progressionPreparation("apercu") : [];
  return (
    <>
      {etat === "adresse" || etat === "chiffrement" ? (
        <>
          <Champ id="connexion-adresse" label="Adresse du serveur" />
          <ul className="verifications mt-5" data-testid="connexion-verifications">
            <li data-etat={etat === "chiffrement" ? "attention" : "ok"}>
              <span>{fr("Chiffrement du disque")}</span>
              <span className="sr-only">{" — "}</span>
              <b>{fr(etat === "chiffrement" ? "Non détecté" : "Détecté")}</b>
            </li>
            <li data-etat="ok">
              <span>{fr("Coffre des identifiants")}</span>
              <span className="sr-only">{" — "}</span>
              <b>{fr("Accessible")}</b>
            </li>
          </ul>
        </>
      ) : null}
      {etat === "connexion" || etat === "mdp" ? (
        <>
          <Champ id="connexion-email" label="Adresse e-mail" />
          <Champ id="connexion-mot-de-passe" label="Mot de passe" type="password" />
        </>
      ) : null}
      {etat === "otp" || etat === "otpe" ? (
        <div className="mt-4">
          <SaisieCode valeur={etat === "otpe" ? "000000" : ""} onChange={() => undefined} />
          {contenuConnexion(etat).lienSecours ? (
            <p className="mt-3">
              <button type="button" className="lien-action" data-testid="connexion-secours">
                {fr("Utiliser un code de secours")}
              </button>
            </p>
          ) : null}
        </div>
      ) : null}
      {etat === "verrou" ? (
        <Champ id="connexion-deverrouiller" label="Mot de passe" type="password" />
      ) : null}
      {etat === "sync" ? (
        <ul className="progression mt-5" data-testid="connexion-progression">
          {LIGNES_PREPARATION.map((nom, index) => (
            <li key={nom}>
              <span>{fr(nom)}</span> <span className="montant">{fr(`${String(parts[index] ?? 0)} %`)}</span>
              <i aria-hidden style={{ width: `${String(parts[index] ?? 0)}%` }} />
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/**
 * Galerie de démonstration — réservée au développement (`import.meta.env.DEV`).
 * Absente des builds distribués. Inclut la barre du haut pour comparer au prototype.
 */
export function GalerieDemo() {
  /** `&plein=1` : la scène occupe toute la fenêtre (captures à 1366, 1920 et 2560 px), les commandes passent dessous. */
  const plein = new URLSearchParams(window.location.search).has("plein");
  useEffect(() => {
    if (!plein) return;
    document.documentElement.classList.add("galerie-plein");
    return () => {
      document.documentElement.classList.remove("galerie-plein");
    };
  }, [plein]);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [chemise, setChemise] = useState<ChemiseId>("kraft");
  /** Dernière entrée choisie dans le menu du compte (la galerie n'exécute rien), lue par les recettes. */
  const [dernierChoixCompte, setDernierChoixCompte] = useState("");
  const [profilGalerie, setProfilGalerie] = useState(false);
  const [vue, setVue] = useState<
    | "dossier"
    | "journee"
    | "dossiers"
    | "contacts"
    | "mails"
    | "agenda"
    | "facturation"
    | "reglages"
    | "temps"
    | "connexion"
  >("dossier");
  const [etatConnexion, setEtatConnexion] = useState<EtatConnexion>("adresse");
  const [chronoTemps, setChronoTemps] = useState<EtatChrono>({
    ...chronoArrete(),
    phase: "pause",
    accumuleMs: (12 * 60 + 4) * 1_000,
    dossierId: "ferrand",
    libelle: "Préparation",
  });
  const tempsDemo = useMemo(() => {
    const aujourd = aujourdhuiParis();
    const hier = decalerJour(aujourd, -1);
    const taux = 6_000;
    return [
      {
        id: "t1",
        jour: aujourd,
        minutes: 45,
        libelle: "Préparation audience",
        dossierId: "ferrand",
        dossierNom: "Ferrand Métal",
        reference: "2026-042",
        chemise: "kraft" as const,
        intervenantId: "demo-moi",
        intervenantNom: "Me Julien Marchal",
        tauxCentimesHeure: taux,
        htCentimes: htTempsCentimes(45, taux),
        etat: "libre",
        facturable: true,
      },
      {
        id: "t2",
        jour: hier,
        minutes: 60,
        libelle: "Entretien téléphonique",
        dossierId: "lilas",
        dossierNom: "SCI des Lilas",
        reference: "2026-038",
        chemise: "vert-amande" as const,
        intervenantId: "autre",
        intervenantNom: "Me Camille Roux",
        tauxCentimesHeure: taux,
        htCentimes: htTempsCentimes(60, taux),
        etat: "facturee",
        facturable: true,
      },
    ];
  }, []);

  const mailsDemo = useMemo<DemonstrationMails>(() => {
    // Jeu fictif de la maquette prototype-mails, daté d'après un instant fixe pour des captures stables.
    const moi = "demo-utilisateur";
    const boite = "j.marchal@cabinet-marchal.example";
    return {
      maintenant: "2026-10-09T10:00:00+02:00",
      derniereReleve: "2026-10-09T09:59:00+02:00",
      selectionInitiale: "mail-2",
      comptes: [
        { id: "compte-perso", adresse: boite, type_compte: "nominatif", titulaire_id: moi },
        { id: "compte-partage", adresse: "contact@cabinet-marchal.example", type_compte: "partage" },
      ],
      dossiers: [
        { id: "d-tilleuls", nom: "SCI Les Tilleuls", chemise: "jaune-paille", reference: "2026-044" },
        { id: "d-ferrand", nom: "Ferrand Métal", chemise: "kraft", reference: "2026-042" },
        { id: "d-moreau", nom: "Succession Moreau", chemise: "lilas", reference: "2026-057" },
      ],
      file: [
        {
          id: "envoi-1",
          objet: "Conclusions en réplique",
          destinataire: "Me Anne Perrin",
          etat: "copie_envoyes_confirmee",
        },
        {
          id: "envoi-2",
          objet: "Bordereau de pièces",
          destinataire: "Me Lucas Garnier",
          etat: "en_attente",
        },
      ],
      invitations: [
        {
          id: "invitation-1",
          uid_ical: "demo-acte-partage@etude-garnier.example",
          sequence: 0,
          effet: "demande",
          fuseau: "Europe/Paris",
          debut: "2026-10-08T10:00:00",
          fin: "2026-10-08T11:00:00",
          objet: "Signature de l'acte de partage",
          organisateur: "Me Lucas Garnier <l.garnier@etude-garnier.example>",
        },
      ],
      corps: {
        "mail-1":
          "Cher Confrère,\n\nJe vous prie de bien vouloir trouver ci-joint communication des pièces n° 14 à 19, dont le bordereau récapitulatif est joint au présent envoi.\n\nBien confraternellement.\n\nClément Vasseur\nAvocat au Barreau de Lyon",
        "mail-2":
          "Maître,\n\nL'affaire enregistrée sous le numéro RG 25/04417 est fixée à l'audience de mise en état du 12 novembre à 9 h 30.\n\nLe greffe",
        "mail-3":
          "Maître,\n\nVoici les deux derniers bons de livraison que vous m'aviez demandés pour l'audience de lundi.\n\nBien cordialement.\n\nInès Ferrand\nDirectrice administrative, SAS Ferrand Métal",
        "mail-4":
          "Maître,\n\nJe vous propose de fixer la signature de l'acte de partage de la succession Moreau au jeudi 8 octobre à 10 h, en présence de Mme Moreau.\n\nBien à vous.",
        "mail-5":
          "Maître,\n\nFaisant suite à nos échanges, nous vous adressons une proposition de protocole d'accord, que nous vous remercions de soumettre à votre cliente.\n\nLe service contentieux",
        "mail-6":
          "Mes chers Confrères,\n\nVous trouverez dans cette lettre le programme de formation continue du trimestre et le calendrier des permanences.",
        "mail-7":
          "Mon cher Confrère,\n\nJe vous prie de trouver ci-joint mes conclusions récapitulatives, notifiées ce jour par RPVA.\n\nBien confraternellement.",
      },
      mails: [
        {
          id: "mail-1",
          objet: "Communication de pièces adverses n° 14 à 19",
          expediteur: "Me Clément Vasseur <c.vasseur@cabinet-vasseur.example>",
          destinataires_texte: boite,
          pieces_texte: "Bordereau n° 4.pdf\nPièce 14, contrat de prêt.pdf\nPièce 15, avenant.pdf",
          debut_texte: "Cher Confrère, je vous prie de bien vouloir trouver ci-joint communication des pièces…",
          etat_classement: "classe",
          dossier_id: "d-tilleuls",
          suggestion_dossier_id: null,
          titulaire_id: moi,
          lu: 0,
          dossier_imap: "INBOX",
          cree_le: "2026-10-09T09:12:00+02:00",
        },
        {
          id: "mail-2",
          objet: "Avis de fixation, RG 25/04417",
          expediteur: "Greffe de la cour d'appel de Lyon <greffe.ca-lyon@justice.example>",
          destinataires_texte: boite,
          pieces_texte: "Avis de fixation.pdf",
          debut_texte: "L'affaire est fixée à l'audience de mise en état du 12 novembre à 9 h 30…",
          etat_classement: "suggestion",
          dossier_id: null,
          suggestion_dossier_id: "d-tilleuls",
          titulaire_id: moi,
          lu: 0,
          dossier_imap: "INBOX",
          cree_le: "2026-10-09T08:40:00+02:00",
        },
        {
          id: "mail-3",
          objet: "Re : dossier de plaidoirie",
          expediteur: "Mme Inès Ferrand <i.ferrand@ferrand-metal.example>",
          destinataires_texte: boite,
          pieces_texte: "Bon de livraison 1184.pdf\nBon de livraison 1192.pdf",
          debut_texte: "Maître, voici les deux derniers bons de livraison que vous m'aviez demandés…",
          etat_classement: "classe",
          dossier_id: "d-ferrand",
          suggestion_dossier_id: null,
          titulaire_id: moi,
          lu: 1,
          dossier_imap: "INBOX",
          cree_le: "2026-10-09T08:05:00+02:00",
        },
        {
          id: "mail-4",
          objet: "Invitation : signature de l'acte de partage",
          expediteur: "Me Lucas Garnier <l.garnier@etude-garnier.example>",
          destinataires_texte: boite,
          pieces_texte: "",
          debut_texte: "Rendez-vous le jeudi 8 octobre, 10 h à 11 h, à l'étude. Merci de confirmer votre présence.",
          etat_classement: "classe",
          dossier_id: "d-moreau",
          suggestion_dossier_id: null,
          titulaire_id: moi,
          lu: 1,
          dossier_imap: "INBOX",
          cree_le: "2026-10-08T17:20:00+02:00",
        },
        {
          id: "mail-5",
          objet: "Proposition de protocole d'accord",
          expediteur: "Banque Rhodanienne, service contentieux <contentieux@banque-rhodanienne.example>",
          destinataires_texte: boite,
          pieces_texte: "Projet de protocole.docx",
          debut_texte: "Maître, faisant suite à nos échanges, nous vous adressons une proposition de protocole…",
          etat_classement: "suggestion",
          dossier_id: null,
          suggestion_dossier_id: "d-tilleuls",
          titulaire_id: moi,
          lu: 0,
          dossier_imap: "INBOX",
          cree_le: "2026-10-08T11:02:00+02:00",
        },
        {
          id: "mail-6",
          objet: "Lettre d'information d'octobre",
          expediteur: "Ordre des avocats de Lyon <communication@barreau-lyon.example>",
          destinataires_texte: "contact@cabinet-marchal.example",
          pieces_texte: "",
          debut_texte: "Formation continue, permanences et calendrier des audiences solennelles…",
          etat_classement: "a_classer",
          dossier_id: null,
          suggestion_dossier_id: null,
          titulaire_id: null,
          lu: 1,
          dossier_imap: "INBOX",
          cree_le: "2026-10-05T07:30:00+02:00",
        },
        {
          id: "mail-7",
          objet: "Conclusions récapitulatives",
          expediteur: "Me Anne Perrin <a.perrin@perrin-avocats.example>",
          destinataires_texte: boite,
          pieces_texte: "Conclusions récapitulatives.pdf",
          debut_texte: "Mon cher Confrère, je vous prie de trouver ci-joint mes conclusions récapitulatives…",
          etat_classement: "classe",
          dossier_id: "d-ferrand",
          suggestion_dossier_id: null,
          titulaire_id: moi,
          lu: 1,
          dossier_imap: "INBOX",
          cree_le: "2026-10-01T18:42:00+02:00",
        },
        {
          id: "mail-8",
          objet: "Réponse à la proposition de protocole",
          expediteur: boite,
          destinataires_texte: "Banque Rhodanienne, service contentieux <contentieux@banque-rhodanienne.example>",
          pieces_texte: "",
          debut_texte: "Madame, Monsieur, ma cliente accepte le principe d'une transaction…",
          etat_classement: "classe",
          dossier_id: "d-tilleuls",
          suggestion_dossier_id: null,
          titulaire_id: moi,
          lu: 1,
          dossier_imap: "Drafts",
          cree_le: "2026-10-09T09:31:00+02:00",
        },
      ],
    };
  }, []);
  const aClasser = mailsDemo.mails.filter((mail) => estAClasser(mail.etat_classement)).length;
  const dossiersDemo = useMemo(
    () => [
      {
        id: "ferrand",
        nom: "Ferrand Métal",
        chemise: "kraft",
        reference: "2026-042",
        type_dossier: "contentieux",
        etape: "instruction",
        nonLusFixes: 2,
        partiesFixes: [
          { role: "client", nom: "SAS Ferrand Métal" },
          { role: "adversaire", nom: "SARL Dupuis Outillage" },
        ],
      },
      {
        id: "martin",
        nom: "Martin c/ Assurances Loire",
        chemise: "bleu-classeur",
        reference: "2026-031",
        type_dossier: "contentieux",
        etape: "plaidoirie",
        nonLusFixes: 1,
        partiesFixes: [
          { role: "client", nom: "M. Paul Martin" },
          { role: "adversaire", nom: "SA Assurances Loire" },
        ],
      },
      {
        id: "moreau",
        nom: "Succession Moreau",
        chemise: "lilas",
        reference: "2026-057",
        type_dossier: "conseil",
        etape: "instruction",
        partiesFixes: [{ role: "client", nom: "Mme Claire Moreau" }],
      },
      {
        id: "lilas",
        nom: "SCI des Lilas",
        chemise: "vert-amande",
        reference: "2026-038",
        type_dossier: "conseil",
        etape: "ouverture",
      },
      {
        id: "tilleuls",
        nom: "SCI Les Tilleuls",
        chemise: "jaune-paille",
        reference: "2026-044",
        type_dossier: "contentieux",
        etape: "jugement",
      },
    ],
    [],
  );
  const agendaDemo = useMemo(() => {
    const a = (jours: number, heure = 9) => instantPourHeureParis(jourDans(jours), heure, 0);
    const echeance = (id: string, dossier_id: string, titre: string, jours: number) =>
      elementFictif({ id, dossier_id, type_element: "echeance", titre, debut: a(jours), cree_le: a(-10) });
    return [
      elementFictif({ id: "ag-1", dossier_id: "ferrand", type_element: "audience", titre: "Mise en état", debut: a(0), rappel_le: a(0, 8) }),
      elementFictif({ id: "ag-2", dossier_id: "lilas", type_element: "rendez_vous", titre: "Rendez-vous client", debut: a(0, 14) }),
      elementFictif({
        id: "ag-3",
        dossier_id: "ferrand",
        type_element: "echeance",
        titre: "Déposer les conclusions",
        debut: a(0, 16),
        origine_calcul: "2026-09-01",
        jours_calcul: 15,
        ...CALCUL_METROPOLE,
      }),
      echeance("ag-4", "ferrand", "Conclusions en réplique", 5),
      echeance("ag-5", "martin", "Appel incident", 2),
      echeance("ag-6", "moreau", "Projet d'acte de partage", 8),
      echeance("ag-7", "tilleuls", "Signification du jugement", 23),
    ];
  }, []);
  const nomsDossiersDemo = useMemo(
    () => new Map(dossiersDemo.map(({ id, nom, reference, chemise }) => [id, { nom, reference, chemise }])),
    [dossiersDemo],
  );
  /** Échéance de chaque dossier ouvert de la galerie, lue par la même jauge que l'application. */
  const agendaDossiersDemo = useMemo(() => {
    const echeances: [string, string, number, number][] = [
      ["demo-kraft", "Conclusions en réplique", 5, 8],
      ["demo-bleu", "Appel incident", 2, 8],
      ["demo-amande", "Mémoire en réponse", 12, 6],
      ["demo-lilas", "Projet d'acte de partage", 8, 7],
    ];
    return new Map(
      echeances.map(([id, titre, jours, saisieIlYA]) => [
        id,
        [
          elementFictif({
            id: `ech-${id}`,
            dossier_id: id,
            type_element: "echeance",
            titre,
            debut: instantPourHeureParis(jourDans(jours), 9, 0),
            cree_le: instantPourHeureParis(jourDans(-saisieIlYA), 9, 0),
          }),
        ],
      ]),
    );
  }, []);
  /** Invitations reçues, aujourd'hui : acceptée, mise à jour à laquelle il reste à répondre, annulée. */
  const invitationsAgendaDemo = useMemo<InvitationLocale[]>(() => {
    const jour = aujourdhuiParis();
    const invitation = (
      id: string,
      heure: number,
      minute: number,
      extra: Partial<InvitationLocale>,
    ): InvitationLocale => {
      const mur = (h: number, m: number) => `${jour}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`;
      return {
        id,
        uid_ical: `demo-${id}`,
        sequence: 0,
        effet: "demande",
        fuseau: "Europe/Paris",
        debut: mur(heure, minute),
        fin: mur(heure + 1, minute),
        debut_utc: instantPourHeureParis(jour, heure, minute),
        fin_utc: instantPourHeureParis(jour, heure + 1, minute),
        objet: "",
        organisateur: "Me Lucas Garnier <l.garnier@etude-garnier.example>",
        verifiee: 1,
        message_id: `<demo-${id}@etude-garnier.example>`,
        reponse: null,
        ...extra,
      };
    };
    return [
      invitation("inv-1", 11, 0, { objet: "Signature de l'acte de partage", reponse: "accepte" }),
      invitation("inv-2", 12, 30, { objet: "Point sur la cession", sequence: 1, effet: "mise_a_jour" }),
      invitation("inv-3", 17, 0, { objet: "Réunion de synthèse", sequence: 1, effet: "annulation" }),
    ];
  }, []);
  const facturesDemo = useMemo(
    () => [
      { id: "f-brouillon", libelle: "Ferrand Métal — temps de septembre", statut: "Brouillon", montant: "1 200,00 €" },
      { id: "f-validee", libelle: "SCI des Lilas — provision", statut: "Validée", montant: "800,00 €" },
      { id: "f-deposee", libelle: "Ferrand Métal — facture 2026-014", statut: "Déposée", montant: "2 400,00 €" },
      { id: "f-encaissee", libelle: "SCI des Lilas — facture 2026-011", statut: "Encaissée", montant: "600,00 €" },
      { id: "f-avoir", libelle: "Avoir sur 2026-011", statut: "Avoir", montant: "−120,00 €" },
    ],
    [],
  );

  const premier = DOSSIERS_DEMO[0];
  const dossier =
    DOSSIERS_DEMO.find((d) => d.chemise === chemise) ??
    (premier === undefined
      ? {
          id: "demo",
          reference: "2026-042",
          nom: "Ferrand Métal",
          chemise,
          juridiction: "Tribunal judiciaire de Nanterre",
          numeroRg: "24/03812",
          client: "SAS Ferrand Métal",
          adversaire: "Sté Dupuis Outillage",
        }
      : { ...premier, chemise });

  const onglets = useMemo(
    () =>
      DOSSIERS_DEMO.map((d) => ({
        id: d.id,
        reference: d.reference,
        nom: d.nom,
        chemise: d.chemise,
      })),
    [],
  );

  const [hotePanneaux, setHotePanneaux] = useState<HTMLDivElement | null>(null);

  return (
    <HotePanneaux value={hotePanneaux}>
    <div className={plein ? "flex flex-col bg-page" : "min-h-screen bg-page p-6"} data-testid="galerie-demo">
      <header
        className={plein ? "order-2 flex flex-wrap items-center gap-3 p-4" : "mb-4 flex flex-wrap items-center gap-3"}
        data-testid="galerie-commandes"
      >
        <h1 className="text-[length:var(--font-size-section)] font-extrabold text-encre">
          {fr("Galerie de démonstration")}
        </h1>
        <div className="flex overflow-hidden rounded-[var(--radius-control)] border border-filet bg-feuille">
          <button
            type="button"
            className={`px-3 py-1.5 ${theme === "light" ? "bg-encre font-bold text-feuille" : "text-graphite"}`}
            aria-pressed={theme === "light"}
            onClick={() => {
              setTheme("light");
              document.documentElement.dataset.theme = "light";
            }}
          >
            {fr("Jour")}
          </button>
          <button
            type="button"
            className={`px-3 py-1.5 ${theme === "dark" ? "bg-encre font-bold text-feuille" : "text-graphite"}`}
            aria-pressed={theme === "dark"}
            onClick={() => {
              setTheme("dark");
              document.documentElement.dataset.theme = "dark";
            }}
          >
            {fr("Nuit")}
          </button>
        </div>
        <div className="flex overflow-hidden rounded-[var(--radius-control)] border border-filet bg-feuille">
          <button
            type="button"
            className={`px-3 py-1.5 ${vue === "dossier" ? "bg-encre font-bold text-feuille" : "text-graphite"}`}
            onClick={() => {
              setVue("dossier");
            }}
          >
            {fr("Dossier")}
          </button>
          <button
            type="button"
            className={`px-3 py-1.5 ${vue === "journee" ? "bg-encre font-bold text-feuille" : "text-graphite"}`}
            onClick={() => {
              setVue("journee");
            }}
          >
            {fr("La journée")}
          </button>
          {(
            [
              ["dossiers", "Dossiers"],
              ["contacts", "Contacts"],
              ["mails", "Mails"],
              ["agenda", "Agenda"],
              ["facturation", "Facturation"],
              ["temps", "Temps"],
              ["reglages", "Réglages"],
              ["connexion", "Écran de connexion"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`px-3 py-1.5 ${vue === id ? "bg-encre font-bold text-feuille" : "text-graphite"}`}
              data-testid={`galerie-vue-${id}`}
              onClick={() => {
                setVue(id);
              }}
            >
              {fr(label)}
            </button>
          ))}
        </div>
        {vue === "reglages" ? (
          <button
            type="button"
            className="rounded-[var(--radius-control)] border border-filet bg-feuille px-3 py-1.5 text-graphite"
            data-testid="galerie-profil"
            onClick={() => {
              setProfilGalerie(true);
            }}
          >
            {fr("Mon profil")}
          </button>
        ) : null}
        {vue === "dossier"
          ? (["kraft", "bleu-classeur", "vert-amande"] as const).map((id) => (
              <button
                key={id}
                type="button"
                className={`rounded-[var(--radius-control)] border border-filet px-3 py-1.5 ${
                  chemise === id ? "bg-encre font-bold text-feuille" : "bg-feuille text-graphite"
                }`}
                data-chemise={id}
                onClick={() => {
                  setChemise(id);
                }}
              >
                {fr(id.replace(/-/g, " "))}
              </button>
            ))
          : null}
        {vue === "connexion" ? (
          <div className="flex flex-wrap gap-1">
            {ETATS_CONNEXION.map((id) => (
              <button
                key={id}
                type="button"
                data-testid={`connexion-etat-${id}`}
                aria-pressed={etatConnexion === id}
                className="rounded-[var(--radius-control)] border border-filet bg-feuille px-2 py-1 text-graphite"
                onClick={() => {
                  setEtatConnexion(id);
                }}
              >
                {fr(LIBELLES_ETAT_CONNEXION[id])}
              </button>
            ))}
          </div>
        ) : null}
      </header>

      <div
        className={
          plein
            ? "coque-app order-1 h-screen w-screen overflow-hidden"
            : "coque-app mx-auto h-[800px] max-w-[1240px] overflow-hidden rounded-[14px]"
        }
        data-testid="galerie-scene"
        data-theme-capture={theme}
        data-chemise-capture={vue === "dossier" ? chemise : "neutre"}
      >
        {vue === "connexion" ? null : (
        <BarreHaut
          actif={vue}
          onNaviguer={() => undefined}
          onglets={vue === "dossier" ? onglets : []}
          ongletActifId={vue === "dossier" ? dossier.id : null}
          sync={{ kind: "synchronise" }}
          chronoSecondes={
            vue === "temps" || vue === "journee" || vue === "dossier" ? secondesChrono(chronoTemps) : undefined
          }
          chronoTitre={
            vue === "temps" || vue === "journee"
              ? fr("Chronomètre en pause sur 2026-042")
              : undefined
          }
          chronoChemise={vue === "temps" || vue === "journee" ? "kraft" : undefined}
          onChrono={vue === "temps" || vue === "journee" || vue === "dossier" ? () => undefined : undefined}
          onPalette={() => undefined}
          mailsCompteur={aClasser}
          compteMenu={
            <MenuCompte
              initiales="JM"
              onTemps={() => {
                setDernierChoixCompte("temps");
              }}
              onReglages={() => {
                setDernierChoixCompte("reglages");
              }}
              onPalette={() => {
                setDernierChoixCompte("palette");
              }}
              onVerrouiller={() => {
                setDernierChoixCompte("verrouiller");
              }}
              onDeconnecter={() => {
                setDernierChoixCompte("deconnexion");
              }}
            />
          }
        />
        )}
        <div className="coque-workspace min-h-0 flex-1">
          <span className="sr-only" data-testid="galerie-menu-dernier-choix">
            {dernierChoixCompte}
          </span>
          {vue === "dossier" ? (
            <DossierOuvert
              dossier={dossier}
              onNouveauMail={() => undefined}
              onSaisirTemps={() => undefined}
              onFacturer={() => undefined}
              onBrouillonCree={() => undefined}
              onCalculerDelai={() => undefined}
              chronoFixe={CHRONO_DEMO}
              intervenantsFixes={INTERVENANTS_DEMO}
              agendaFixe={agendaDossiersDemo.get(dossier.id) ?? []}
            />
          ) : null}
          {vue === "journee" ? (
            <Journee
              donneesFixes={JOURNEE_DEMO}
              onNouveauDossier={() => undefined}
              onNouveauMail={() => undefined}
              onOuvrirMails={() => undefined}
              onOuvrirFacturation={() => undefined}
              onOuvrirAgenda={() => undefined}
              onSaisirTemps={() => undefined}
            />
          ) : null}
          {vue === "dossiers" ? (
            <Dossiers
              lignesFixes={dossiersDemo}
              agendaFixe={agendaDemo}
              onOuvrirDossier={() => undefined}
              onNouveauMailDuDossier={() => undefined}
              onNouveauMail={() => undefined}
              onSaisirTemps={() => undefined}
            />
          ) : null}
          {vue === "contacts" ? (
            <Contacts
              onNouveauMail={() => undefined}
              onEcrire={() => undefined}
              lignesFixes={CONTACTS_DEMO}
              liensFixes={LIENS_CONTACTS_DEMO}
              coordonneesFixes={COORDONNEES_CONTACTS_DEMO}
              selectionFixe="ferrand"
              capitalFixe={CAPITAL_GALERIE}
              comptesDossiersFixes={COMPTES_DOSSIERS_GALERIE}
              anneeCouranteFixe={2026}
              doublonsFixes={{ ferrand: [{ id: "ferrand-doublon", nom: "Ferrand Metal SAS", motif: "siren" }] }}
              propositionFixe={{
                siren: "903417566",
                denomination: "FERRAND LOGISTIQUE",
                forme: "5499",
                adresseSiege: "5 AVENUE DE L'INDUSTRIE 69800 SAINT-PRIEST",
                activite: "49.41A",
                dirigeants: [
                  { nature: "physique", nom: "Ferrand", prenoms: "Antoine Louis", naissance: "1972-02", siren: null, qualite: "Gérant" },
                  { nature: "physique", nom: "Ferrand", prenoms: "Hugo", naissance: "2001-05", siren: null, qualite: "Cogérant" },
                ],
              }}
              historiquesFixes={HISTORIQUES_GALERIE}
            />
          ) : null}
          {vue === "mails" ? (
            <EcranMails
              instanceUrl="http://127.0.0.1:8088"
              jeuFixe={mailsDemo}
              onSaisirTemps={() => undefined}
              onOuvrirDossier={() => undefined}
            />
          ) : null}
          {vue === "agenda" ? (
            <EcranAgenda
              lignesFixes={agendaDemo}
              dossiersFixes={nomsDossiersDemo}
              invitationsFixes={invitationsAgendaDemo}
              onOuvrirMail={() => undefined}
              onOuvrirDossier={() => undefined}
              onSaisirTemps={() => undefined}
            />
          ) : null}
          {vue === "temps" ? (
            <EcranTemps
              instanceUrl="http://127.0.0.1:8088"
              moiId="demo-moi"
              chrono={chronoTemps}
              onChrono={(transition) => {
                setChronoTemps((etat) => transition(etat, Date.now()));
              }}
              onEnregistrerChrono={() => {
                setChronoTemps(chronoArrete());
                return Promise.resolve({ ok: true });
              }}
              onFacturer={() => undefined}
              lignesFixes={tempsDemo}
            />
          ) : null}
          {vue === "facturation" ? (
            <EcranFacturation
              lignesFixes={facturesDemo}
              aFacturerFixes={[
                {
                  dossierId: "demo-042",
                  nom: "SCI Les Tilleuls c/ Banque Rhodanienne",
                  reference: "2026-042",
                  chemise: "kraft",
                  client: "SCI Les Tilleuls",
                  montantHtCentimes: 106_250,
                  conventionManquante: false,
                },
                {
                  dossierId: "demo-044",
                  nom: "Établissements Roche c/ Mutuelle des Artisans",
                  reference: "2026-044",
                  chemise: "kraft",
                  client: "Établissements Roche",
                  montantHtCentimes: 126_500,
                  conventionManquante: true,
                },
              ]}
              ongletInitial="factures"
              onNouveauDossier={() => undefined}
              onNouveauMail={() => undefined}
              onSaisirTemps={() => undefined}
              onOuvrirDossierDiligences={() => undefined}
            />
          ) : null}
          {vue === "reglages" ? (
            <Reglages
              themeMode={theme}
              onThemeChange={(mode) => {
                if (mode === "light" || mode === "dark") setTheme(mode);
              }}
              instanceUrl="http://127.0.0.1:8088"
              horsLigne
              cabinetIdFixe={DEMO_CABINET_ID}
              qualitesFixes={QUALITES_LIVREES.map((qualite) => ({
                id: qualite.code,
                code: qualite.code,
                libelle: qualite.libelle,
                admetRattachement: qualite.admetRattachement,
                archivee: false,
                utilisee: qualite.code === "avocat",
              }))}
              messagerieFixe={messagerieDemo}
              utilisateursFixes={UTILISATEURS_DEMO}
              onNouveauDossier={() => undefined}
              onNouveauMail={() => undefined}
              onSaisirTemps={() => undefined}
            />
          ) : null}
          {vue === "connexion" ? (
            <EcranConnexion
              etat={etatConnexion}
              onContinuer={() => undefined}
              saisieFixe={<SaisieConnexion etat={etatConnexion} />}
            />
          ) : null}
          {profilGalerie && vue === "reglages" && profilVideDemo !== undefined ? (
            <PanneauLateral
              ouvert
              titre="Mon profil"
              sousTitre="Votre identité dans le cabinet."
              testId="panneau-profil"
              onFermer={() => {
                setProfilGalerie(false);
              }}
            >
              {/* Identité encore vide : l'invitation « Complétez votre profil » s'affiche. */}
              <MonProfil instanceUrl="" horsLigne={false} profilFixe={profilVideDemo} />
            </PanneauLateral>
          ) : null}
          <div className="contents" ref={setHotePanneaux} />
        </div>
      </div>
    </div>
    </HotePanneaux>
  );
}
