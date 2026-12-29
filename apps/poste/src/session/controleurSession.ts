import type { ResultatEnregistrement, TempsFerme } from "@/facturation/chronometre";
import { borner } from "@/lib/borner";
import { codeErreur, type Deverrouillage, type EtatSession } from "@/lib/session/commandes";
import {
  TEXTE_EFFACEMENT_INACHEVE,
  TEXTE_EFFACEMENT_RESTE_TROUSSEAU,
  TEXTE_IDENTITE_DIFFERENTE,
  TEXTE_JETON_REFUSE,
  TEXTE_MOT_DE_PASSE_VIDE,
  TEXTE_RESTE_TROUSSEAU,
  TEXTE_TROP_D_ECHECS,
  TEXTE_TROUSSEAU_ILLISIBLE,
  TEXTE_TEMPS_NON_GARDE,
  texteChronometreFerme,
  texteErreurSession,
  texteEssaisRestants,
  texteTempsNonEnregistre,
  type Comptage,
  type PhaseAttente,
} from "@/lib/session/textesSession";
import type { CompteSession } from "@/lib/session/utilisateurCourant";
import { ecranDuPoste, litLaBase, type EcranPoste } from "@/sync/ecranDuPoste";
import type { Operation } from "@/sync/ecrituresEnCours";

/**
 * Déroulé de la session côté interface. Le Rust décide de l'état (`etat_session`) ; ce contrôleur en tire l'écran, et
 * ordonne ce qui l'accompagne : la base ne s'ouvre qu'une session ouverte, et ne se ferme qu'une fois la coque démontée
 * et les saisies en cours écrites. Aucune dépendance à React ni à Tauri : tout est fourni par `sessionDuPoste.ts`.
 */

const DELAI_ECRITURES_MS = 5_000;
/** Temps laissé à un envoi en ligne pour finir après un verrou ou une déconnexion demandés. */
const DELAI_OPERATIONS_MS = 30_000;
/** Attente de la base au-delà de laquelle l'écran propose une issue. */
const DELAI_ATTENTE_MS = 8_000;
const DELAI_COMPTAGE_MS = 10_000;
/** Une base muette ne retient pas la boîte de déconnexion : l'échec s'y affiche. */
const DELAI_ENREGISTREMENT_MS = 10_000;
const DELAI_RECONNEXION_MS = 5_000;

export type DependancesSession = {
  lireEtat: () => Promise<EtatSession>;
  verrouiller: () => Promise<void>;
  deverrouiller: (motDePasse: string) => Promise<Deverrouillage>;
  fermer: () => Promise<void>;
  effacer: () => Promise<void>;
  accuserBaseFermee: (demande: number) => Promise<void>;
  compterNonEnvoyees: () => Promise<number>;
  compterAnnexes: () => Promise<number>;
  autoriserBase: () => void;
  fermerBase: () => Promise<void>;
  viderEcritures: (delaiMs: number) => Promise<boolean>;
  operationsEnCours: () => Operation[];
  attendreOperations: (delaiMs: number) => Promise<boolean>;
  /** Vrai quand le cabinet de la session est déjà dans la base locale. */
  baseSynchronisee: () => Promise<boolean>;
  connecterSynchro: () => Promise<void>;
  arreterSynchro: () => Promise<void>;
  definirCompte: (compte: CompteSession | null) => void;
  oublierJeton: () => void;
  /** Reprend le temps gardé de ce compte. */
  chargerChrono: (compte: CompteSession) => void;
  /** Écrit le temps dans la base, encore ouverte, puis repart de zéro. */
  enregistrerChrono: () => Promise<ResultatEnregistrement>;
  /** Faux si le poste ne peut pas garder le temps. */
  garderChrono: () => boolean;
  /** Met le temps en pause, le garde pour son compte et l'oublie en mémoire. */
  fermerChrono: () => TempsFerme;
  oublierChrono: () => void;
  /** Un formulaire est modifié et pas enregistré. */
  saisieNonEnregistree: () => boolean;
  memoriserInstance: (instance: string) => void;
  /** Un effacement a été demandé depuis le chargement de la page : sa mémoire peut en garder les données. */
  memoirePerimee: () => boolean;
  recharger: () => void;
  plusTard: (travail: () => void, delaiMs: number) => void;
};

export type DialogueSession = {
  genre: "deconnexion" | "effacement" | "verrouillage";
  /** Une saisie serait perdue. */
  saisie: boolean;
  /** `null` : lecture en cours. La confirmation attend d'avoir un nombre à annoncer, ou de savoir qu'il est illisible. */
  comptage: Comptage | null;
  enCours: boolean;
  erreur: string | null;
};

export type VueSession = {
  ecran: EcranPoste;
  /** Adresse de la session, ou celle de la dernière connexion. */
  instance: string;
  /** Pourquoi la connexion est demandée. */
  avis: string | null;
  /** Échec signalé par le Rust alors que la session reste ouverte. */
  signalement: string | null;
  /** Ce qu'annonce l'écran d'attente. */
  phase: PhaseAttente;
  /** L'ouverture attend depuis trop longtemps la fin de la session précédente. */
  attenteLongue: boolean;
  verrou: { erreur: string | null; enCours: boolean };
  dialogue: DialogueSession | null;
};

export type ControleurSession = {
  vue: () => VueSession;
  abonner: (rappel: () => void) => () => void;
  /** Relit l'état : au démarrage, après une connexion, et quand le Rust signale un changement. */
  lire: () => Promise<void>;
  /** L'écran est monté, et le précédent démonté. */
  ecranAffiche: (ecran: EcranPoste) => void;
  syncInitialeTerminee: () => void;
  /** Verrou demandé par l'utilisateur : une saisie qui serait perdue demande confirmation. */
  demanderVerrouillage: () => Promise<void>;
  verrouiller: () => Promise<void>;
  deverrouiller: (motDePasse: string) => Promise<void>;
  demanderDeconnexion: () => Promise<void>;
  demanderEffacement: () => Promise<void>;
  annulerDialogue: () => void;
  /** `enregistrerTemps` : à la déconnexion, écrit d'abord le temps du chronomètre au lieu de le garder. */
  confirmerDialogue: (enregistrerTemps?: boolean) => Promise<void>;
  /** Le Rust va effacer : il attend l'accusé de fermeture de la base. */
  fermetureDemandee: (demande: number) => Promise<void>;
  /** Rend la phrase à afficher. */
  relancerSynchro: () => Promise<string>;
};

type Interne = Omit<VueSession, "ecran" | "phase"> & {
  session: EtatSession["etat"] | null;
  baseSynchronisee: boolean | null;
  baseSuspendue: boolean;
};

const VERROU_NEUTRE = { erreur: null, enCours: false } as const;

function avisDeFermeture(lu: EtatSession, avant: EtatSession["etat"] | null): string | null {
  if (lu.etat === "effacement_inacheve") return lu.message ?? TEXTE_EFFACEMENT_INACHEVE;
  // Avant l'état du trousseau : plus rien n'est « conservé » sur ce poste.
  if (lu.motif === "effacement_reste_trousseau") return lu.message ?? TEXTE_EFFACEMENT_RESTE_TROUSSEAU;
  if (lu.etat === "illisible") return TEXTE_TROUSSEAU_ILLISIBLE;
  const avis = avisDuMotif(lu.motif) ?? (avant === "ouverte" || avant === "verrouillee" ? TEXTE_JETON_REFUSE : null);
  // Session absente : `message` ne vient que d'une entrée que le trousseau n'a pas laissé supprimer.
  const reste = lu.message === null ? null : TEXTE_RESTE_TROUSSEAU;
  return [avis, reste].filter((phrase) => phrase !== null).join(" ") || null;
}

function avisDuMotif(motif: EtatSession["motif"]): string | null {
  if (motif === "trop_d_echecs") return TEXTE_TROP_D_ECHECS;
  if (motif === "identite_differente") return TEXTE_IDENTITE_DIFFERENTE;
  if (motif === "jeton_refuse") return TEXTE_JETON_REFUSE;
  return null;
}

function compteDe({ instance, cabinet_id: cabinetId, utilisateur_id: utilisateurId }: EtatSession): CompteSession | null {
  return instance === null || cabinetId === null || utilisateurId === null ? null : { instance, cabinetId, utilisateurId };
}

export function creerControleurSession(deps: DependancesSession, derniereInstance: string): ControleurSession {
  let interne: Interne = {
    session: null,
    baseSynchronisee: null,
    baseSuspendue: false,
    instance: derniereInstance,
    avis: null,
    signalement: null,
    attenteLongue: false,
    verrou: VERROU_NEUTRE,
    dialogue: null,
  };
  let vue = composer(interne);
  const abonnes = new Set<() => void>();

  /** Change à chaque ouverture, verrouillage ou fermeture : ce qui a commencé avant ne s'applique plus. */
  let epoque = 0;
  /** Seule la dernière lecture demandée s'applique. */
  let lecture = 0;
  let baseOuverte = false;
  let fermetureBase: Promise<void> = Promise.resolve();
  let affiche: EcranPoste = "attente";
  let demontages: (() => void)[] = [];

  function composer(etat: Interne): VueSession {
    const { session, baseSynchronisee, baseSuspendue, ...reste } = etat;
    const phase = session === null ? "demarrage" : baseSuspendue ? "fermeture" : "ouverture";
    return { ...reste, phase, ecran: ecranDuPoste({ session, baseSynchronisee, baseSuspendue }) };
  }

  function publier(changements: Partial<Interne>): void {
    interne = { ...interne, ...changements };
    vue = composer(interne);
    for (const rappel of abonnes) rappel();
  }

  function attendreDemontage(): Promise<void> {
    if (!litLaBase(affiche)) return Promise.resolve();
    return new Promise((resolve) => {
      demontages.push(resolve);
    });
  }

  /** À appeler après avoir publié un écran sans la base. Rejette si elle n'a pas pu être fermée. */
  function fermerBaseApresDemontage(): Promise<void> {
    if (!baseOuverte) return fermetureBase;
    baseOuverte = false;
    fermetureBase = (async () => {
      await attendreDemontage();
      await deps.viderEcritures(DELAI_ECRITURES_MS);
      try {
        await deps.fermerBase();
      } finally {
        // Après les dernières écritures : elles portent encore l'auteur.
        deps.definirCompte(null);
      }
    })();
    fermetureBase.catch(() => undefined);
    return fermetureBase;
  }

  /**
   * Oublie le jeton d'accès. Un verrou ou une déconnexion demandés laissent d'abord finir un envoi en cours, sinon il
   * serait abandonné ; l'écran, lui, est déjà parti.
   */
  function oublierJeton(laisserFinir: boolean): void {
    if (!laisserFinir || deps.operationsEnCours().length === 0) {
      deps.oublierJeton();
      return;
    }
    const debut = epoque;
    void deps.attendreOperations(DELAI_OPERATIONS_MS).then(() => {
      // Session rouverte entre-temps : le jeton est de nouveau le sien.
      if (debut === epoque) deps.oublierJeton();
    });
  }

  /** Quitte la coque tout de suite, puis ferme la base. `demandee` : l'utilisateur sait déjà ce qu'il quitte. */
  function quitter(session: EtatSession["etat"], avis: string | null, demandee = false): void {
    epoque += 1;
    oublierJeton(demandee);
    const temps = session === "verrouillee" ? null : deps.fermerChrono();
    const aDire = temps !== null && temps.secondes > 0 && !demandee;
    publier({
      session,
      avis: aDire ? [avis, texteChronometreFerme(temps)].filter(Boolean).join(" ") : avis,
      baseSynchronisee: null,
      baseSuspendue: false,
      signalement: null,
      attenteLongue: false,
      verrou: VERROU_NEUTRE,
      dialogue: null,
    });
    void fermerBaseApresDemontage().catch(() => undefined);
  }

  async function ouvrir(compte: CompteSession, signalement: string | null): Promise<void> {
    epoque += 1;
    const debut = epoque;
    publier({
      session: "ouverte",
      baseSynchronisee: null,
      baseSuspendue: false,
      instance: compte.instance,
      avis: null,
      signalement,
      attenteLongue: false,
      verrou: VERROU_NEUTRE,
    });
    deps.plusTard(() => {
      if (debut === epoque && interne.baseSynchronisee === null) publier({ attenteLongue: true });
    }, DELAI_ATTENTE_MS);
    await fermetureBase.catch(() => undefined);
    if (debut !== epoque) return;
    deps.definirCompte(compte);
    deps.chargerChrono(compte);
    deps.memoriserInstance(compte.instance);
    deps.autoriserBase();
    baseOuverte = true;
    // Base illisible : la synchronisation initiale échouera à son tour, avec son message.
    const presente = await deps.baseSynchronisee().catch(() => false);
    if (debut !== epoque) return;
    publier({ baseSynchronisee: presente, attenteLongue: false });
    if (presente) void connecter();
  }

  async function connecter(): Promise<void> {
    const debut = epoque;
    try {
      await deps.connecterSynchro();
    } catch (erreur) {
      if (debut !== epoque) return;
      const code = codeErreur(erreur);
      if (code === "session_fermee" || code === "session_verrouillee") {
        await lire();
        return;
      }
      deps.plusTard(() => {
        if (debut === epoque) void connecter();
      }, DELAI_RECONNEXION_MS);
    }
  }

  async function lire(): Promise<void> {
    lecture += 1;
    const demandee = lecture;
    const debut = epoque;
    let lu: EtatSession;
    try {
      lu = await deps.lireEtat();
    } catch (erreur) {
      if (demandee !== lecture || debut !== epoque) return;
      quitter("illisible", texteErreurSession(codeErreur(erreur)));
      return;
    }
    if (demandee !== lecture || debut !== epoque) return;
    // Le reste au trousseau revient à chaque lecture : la page n'est rechargée que si elle a connu les données.
    if (lu.motif === "effacement_acheve" || (lu.motif === "effacement_reste_trousseau" && deps.memoirePerimee())) {
      // Les données de navigation viennent d'être supprimées : l'adresse et le temps gardé avec elles.
      deps.oublierChrono();
      deps.memoriserInstance(interne.instance);
      deps.recharger();
      return;
    }
    if (lu.etat !== "ouverte") {
      if (lu.etat === interne.session) return;
      // Relancé sous le verrou : le chronomètre y continue, et la déconnexion peut l'annoncer.
      const compte = lu.etat === "verrouillee" ? compteDe(lu) : null;
      if (compte !== null) deps.chargerChrono(compte);
      quitter(lu.etat, lu.etat === "verrouillee" ? null : avisDeFermeture(lu, interne.session));
      return;
    }
    const compte = compteDe(lu);
    if (compte === null) {
      quitter("absente", TEXTE_IDENTITE_DIFFERENTE);
      return;
    }
    // Déjà ouverte : le Rust ne rend « ouverte » que pour le compte de la base, il n'a pas pu changer.
    if (interne.session === "ouverte" && !interne.baseSuspendue) {
      publier({ signalement: lu.message });
      return;
    }
    await ouvrir(compte, lu.message);
  }

  async function verrouiller(): Promise<void> {
    if (interne.session !== "ouverte") return;
    // Le verrou s'écrit d'abord dans le trousseau : arrêter l'application ne l'évite pas. La coque n'attend pas.
    const pose = deps.verrouiller();
    quitter("verrouillee", null, true);
    const debut = epoque;
    try {
      await pose;
    } catch (erreur) {
      if (debut !== epoque) return;
      const code = codeErreur(erreur);
      if (code === "session_fermee") {
        quitter("absente", TEXTE_JETON_REFUSE);
        return;
      }
      publier({
        verrou: {
          enCours: false,
          erreur: `Le verrou n'a pas pu être enregistré : il ne tiendrait pas après un redémarrage. ${texteErreurSession(code)}`,
        },
      });
    }
  }

  async function demanderVerrouillage(): Promise<void> {
    if (interne.session !== "ouverte") return;
    if (deps.saisieNonEnregistree()) {
      publier({ dialogue: { genre: "verrouillage", saisie: true, comptage: null, enCours: false, erreur: null } });
      return;
    }
    await verrouiller();
  }

  async function deverrouiller(motDePasse: string): Promise<void> {
    if (interne.session !== "verrouillee" || interne.verrou.enCours) return;
    const debut = epoque;
    publier({ verrou: { erreur: null, enCours: true } });
    let erreur: string;
    try {
      const reponse = await deps.deverrouiller(motDePasse);
      if (debut !== epoque) return;
      if (reponse.resultat === "ouverte") {
        await lire();
        // L'état relu ne suit pas : l'écran de verrou reste utilisable.
        if (debut === epoque) publier({ verrou: { erreur: texteErreurSession(""), enCours: false } });
        return;
      }
      if (reponse.resultat === "fermee") {
        quitter("absente", TEXTE_TROP_D_ECHECS);
        return;
      }
      erreur = reponse.resultat === "vide" ? TEXTE_MOT_DE_PASSE_VIDE : texteEssaisRestants(reponse.restants);
    } catch (echec) {
      if (debut !== epoque) return;
      erreur = texteErreurSession(codeErreur(echec));
    }
    publier({ verrou: { erreur, enCours: false } });
  }

  async function compter(): Promise<Comptage> {
    await deps.viderEcritures(DELAI_ECRITURES_MS);
    const lu = (travail: () => Promise<number>) =>
      borner(travail(), DELAI_COMPTAGE_MS).catch((): number | null => null);
    const [nonEnvoyees, annexes] = await Promise.all([lu(deps.compterNonEnvoyees), lu(deps.compterAnnexes)]);
    return { nonEnvoyees, annexes, operations: deps.operationsEnCours() };
  }

  async function demander(genre: "deconnexion" | "effacement", erreur: string | null = null): Promise<void> {
    const demande: DialogueSession = { genre, saisie: deps.saisieNonEnregistree(), comptage: null, enCours: false, erreur };
    publier({ dialogue: demande });
    const comptage = await compter();
    // Annulée, confirmée ou remplacée pendant la lecture.
    if (interne.dialogue === demande) publier({ dialogue: { ...demande, comptage } });
  }

  async function confirmerDeconnexion(dialogue: DialogueSession, enregistrerTemps: boolean): Promise<void> {
    const debut = epoque;
    const echouer = (erreur: string) => {
      publier({ dialogue: { ...dialogue, enCours: false, erreur } });
    };
    // Le temps d'abord : la base est encore ouverte, et un échec laisse la session intacte.
    if (enregistrerTemps) {
      const resultat = await borner(deps.enregistrerChrono(), DELAI_ENREGISTREMENT_MS).catch(
        (): ResultatEnregistrement => ({ ok: false, message: "La base de ce poste ne répond pas." }),
      );
      if (debut !== epoque) return;
      if (!resultat.ok) {
        echouer(texteTempsNonEnregistre(resultat.message));
        return;
      }
    } else if (!deps.garderChrono()) {
      echouer(TEXTE_TEMPS_NON_GARDE);
      return;
    }
    try {
      await deps.fermer();
    } catch (erreur) {
      if (debut !== epoque) return;
      echouer(texteErreurSession(codeErreur(erreur)));
      // La session tient toujours : la synchro aussi, ou elle reprend.
      if (interne.session === "ouverte") void connecter();
      return;
    }
    quitter("absente", null, true);
  }

  async function confirmerEffacement(): Promise<void> {
    const instance = interne.instance;
    try {
      await deps.effacer();
    } catch (erreur) {
      const phrase = codeErreur(erreur);
      void demander("effacement", phrase === "" ? texteErreurSession("") : phrase);
      // La base et la synchro reprennent, ou l'état lu dit pourquoi elles ne le peuvent pas.
      if (interne.session === "ouverte" && !interne.baseSuspendue) void connecter();
      else await lire();
      return;
    }
    deps.oublierChrono();
    deps.memoriserInstance(instance);
    deps.recharger();
  }

  return {
    vue: () => vue,
    abonner(rappel) {
      abonnes.add(rappel);
      return () => {
        abonnes.delete(rappel);
      };
    },
    lire,
    ecranAffiche(ecran) {
      affiche = ecran;
      if (litLaBase(ecran)) return;
      const prevenus = demontages;
      demontages = [];
      for (const prevenir of prevenus) prevenir();
    },
    syncInitialeTerminee() {
      if (interne.session === "ouverte") publier({ baseSynchronisee: true });
    },
    demanderVerrouillage,
    verrouiller,
    deverrouiller,
    demanderDeconnexion: () => demander("deconnexion"),
    demanderEffacement: () => demander("effacement"),
    annulerDialogue() {
      if (interne.dialogue?.enCours !== true) publier({ dialogue: null });
    },
    async confirmerDialogue(enregistrerTemps = false) {
      const { dialogue } = interne;
      if (dialogue === null || dialogue.enCours) return;
      if (dialogue.genre === "verrouillage") {
        await verrouiller();
        return;
      }
      if (dialogue.comptage === null) return;
      publier({ dialogue: { ...dialogue, enCours: true, erreur: null } });
      if (dialogue.genre === "deconnexion") await confirmerDeconnexion(dialogue, enregistrerTemps);
      else await confirmerEffacement();
    },
    async fermetureDemandee(demande) {
      if (interne.session === "ouverte") {
        epoque += 1;
        publier({ baseSuspendue: true });
      }
      try {
        await fermerBaseApresDemontage();
      } catch {
        // Base peut-être encore tenue : sans accusé, le Rust le vérifie lui-même sur les fichiers.
        return;
      }
      await deps.accuserBaseFermee(demande);
    },
    async relancerSynchro() {
      if (interne.session !== "ouverte") return "";
      try {
        await deps.arreterSynchro();
        await deps.connecterSynchro();
      } catch (erreur) {
        const code = codeErreur(erreur);
        if (code === "session_fermee" || code === "session_verrouillee") await lire();
        else void connecter();
        return texteErreurSession(code);
      }
      return "Synchronisation relancée. Vos modifications partent dès que le serveur du cabinet répond.";
    },
  };
}
