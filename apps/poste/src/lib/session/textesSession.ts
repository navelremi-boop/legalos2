/** Textes de la session : verrou, déconnexion, effacement, autre compte. À passer par `fr()` à l'affichage. */

import { formaterDuree } from "@/diligences/saisie";
import type { Operation } from "@/sync/ecrituresEnCours";

/** Ce que les boîtes de dialogue annoncent. `null` : le nombre n'a pas pu être lu, ce n'est jamais zéro. */
export type Comptage = {
  nonEnvoyees: number | null;
  annexes: number | null;
  /** Opérations en ligne pas encore finies au moment du comptage. */
  operations: readonly Operation[];
};

export const TEXTE_JETON_REFUSE =
  "Le serveur a refusé la session de ce poste. Reconnectez-vous : vos modifications sont conservées.";
export const TEXTE_TROP_D_ECHECS =
  "Cinq essais refusés. La session est fermée : connectez-vous en ligne. Vos données sont conservées sur ce poste.";
export const TEXTE_IDENTITE_DIFFERENTE =
  "La session de ce poste ne correspond plus à ses données. Reconnectez-vous : vos modifications sont conservées.";
export const TEXTE_TROUSSEAU_ILLISIBLE =
  "Le trousseau du système n'a pas pu être lu. Reconnectez-vous. Vos données locales n'ont pas été modifiées.";
export const TEXTE_EFFACEMENT_INACHEVE =
  "L'effacement n'est pas terminé. Il s'achèvera au prochain démarrage de LEGAL OS.";
export const TEXTE_RESTE_TROUSSEAU = "Le trousseau du système a refusé de supprimer l'ancienne session.";
export const TEXTE_EFFACEMENT_RESTE_TROUSSEAU = `Les données de ce poste sont effacées. ${TEXTE_RESTE_TROUSSEAU}`;
export const TEXTE_SANS_JETON_DURABLE =
  "Ce compte n'a pas de double authentification, et le cabinet l'exige. Demandez à l'administrateur du cabinet de l'activer.";
export const TEXTE_MOT_DE_PASSE_VIDE = "Saisissez votre mot de passe.";

const ERREURS: Readonly<Record<string, string>> = {
  champ_vide: TEXTE_MOT_DE_PASSE_VIDE,
  instance_invalide: "L'adresse du serveur n'est pas valable. Vérifiez-la, puis recommencez.",
  session_existante: "Une session est déjà ouverte sur ce poste. Fermez puis rouvrez LEGAL OS.",
  session_fermee: "La session de ce poste est fermée. Connectez-vous en ligne.",
  session_verrouillee: "LEGAL OS est verrouillé. Saisissez votre mot de passe.",
  jeton_refuse: "Le serveur a refusé cette connexion. Recommencez.",
  indisponible:
    "Le serveur du cabinet n'a pas confirmé la connexion. Vérifiez le réseau et l'adresse du serveur, puis recommencez.",
  trousseau: "Le trousseau du système a refusé l'accès. Autorisez LEGAL OS à l'utiliser, puis recommencez.",
  fichiers: "Les fichiers de LEGAL OS sur ce poste n'ont pas pu être lus ou écrits. Recommencez.",
  entree_trop_longue: "Le trousseau du système n'a pas la place de garder cette session.",
  effacement_inacheve: TEXTE_EFFACEMENT_INACHEVE,
};

/** Phrase d'un code d'erreur de session. Un code inconnu a aussi sa phrase : aucun échec n'est muet. */
export function texteErreurSession(code: string): string {
  return ERREURS[code] ?? "L'opération a échoué sur ce poste. Recommencez.";
}

function accord(nombre: number, singulier: string, pluriel: string): string {
  return `${String(nombre)} ${nombre > 1 ? pluriel : singulier}`;
}

export function texteEssaisRestants(restants: number): string {
  return `Mot de passe incorrect. Il reste ${accord(restants, "essai", "essais")}.`;
}

export const DECONNEXION = {
  titre: "Se déconnecter de ce poste",
  texte:
    "Vos dossiers, vos documents et vos modifications restent sur ce poste, mais ne seront plus affichés. Pour les retrouver, connectez-vous en ligne avec le même compte.",
  confirmer: "Se déconnecter",
  annuler: "Rester connecté",
  enCours: "Déconnexion en cours",
} as const;

export const EFFACEMENT = {
  titre: "Effacer les données de ce poste",
  texte:
    "La base locale, les documents enregistrés sur ce poste et la session seront supprimés. Les données déjà envoyées restent sur le serveur du cabinet.",
  confirmer: "Effacer définitivement",
  annuler: "Garder les données",
  enCours: "Effacement en cours",
} as const;

export const VERROUILLAGE = {
  titre: "Verrouiller avec une saisie en cours",
  texte: "Un formulaire a été modifié et n'est pas enregistré. Le verrou ferme l'écran : cette saisie serait perdue.",
  confirmer: "Verrouiller et perdre la saisie",
  annuler: "Rester",
  enCours: "Verrouillage en cours",
} as const;

/** Ce que fait le poste entre deux écrans. */
export type PhaseAttente = "demarrage" | "ouverture" | "fermeture";
export const TEXTE_ATTENTE: Readonly<Record<PhaseAttente, string>> = {
  demarrage: "Ouverture de LEGAL OS",
  ouverture: "Ouverture de vos dossiers",
  fermeture: "Fermeture de vos dossiers",
};
export const TEXTE_ATTENTE_LONGUE =
  "La synchronisation précédente tarde à s'arrêter. Vos dossiers s'ouvriront ensuite. Vos modifications sont conservées sur ce poste.";

export const TEXTE_COMPTAGE = "Lecture du nombre de modifications non envoyées.";
export const TEXTE_SAISIE = "Une saisie en cours n'est pas enregistrée : elle sera perdue.";
export const TEXTE_TEMPS_ENREGISTRE =
  "Il rejoint les diligences du dossier. S'il n'est pas encore envoyé, il partira à votre prochaine connexion.";
export const TEXTE_TEMPS_GARDE = "Il reste sur ce poste. Vous le retrouverez, en pause, en vous reconnectant avec ce compte.";
export const TEXTE_TEMPS_NON_GARDE =
  "Le temps du chronomètre n'a pas pu être gardé sur ce poste. Enregistrez-le avant de vous déconnecter.";

function dureeEcrite(secondes: number): string {
  const minutes = Math.floor(secondes / 60);
  return minutes === 0 ? "moins d'une minute" : formaterDuree(minutes);
}

export function texteTempsEnCours(secondes: number): string {
  return `Le chronomètre compte ${dureeEcrite(secondes)}, pas encore enregistré.`;
}

/** Suite d'un avis de fermeture que l'utilisateur n'a pas demandée. */
export function texteChronometreFerme({ secondes, garde }: { secondes: number; garde: boolean }): string {
  const temps = `Le temps du chronomètre (${dureeEcrite(secondes)})`;
  return garde
    ? `${temps} est conservé sur ce poste : vous le retrouverez, en pause, en vous reconnectant avec ce compte.`
    : `${temps} n'a pas pu être conservé sur ce poste.`;
}

export function texteTempsNonEnregistre(cause: string): string {
  return `Le temps du chronomètre n'a pas pu être enregistré. ${cause} Vous pouvez aussi le garder.`;
}

/** Temps de chronomètre que l'effacement supprime, tous comptes confondus. Aucun : pas de phrase. */
export function texteTempsEffaces(nombre: number): string | null {
  if (nombre === 0) return null;
  return nombre === 1
    ? "Un temps de chronomètre, pas encore enregistré, sera perdu."
    : `${String(nombre)} temps de chronomètre, pas encore enregistrés, seront perdus.`;
}

const OPERATIONS_DECONNEXION: Readonly<Record<Operation, string>> = {
  mail: "L'envoi d'un mail est en cours. S'il n'aboutit pas, le message restera dans vos brouillons.",
  import:
    "Un import est en cours. Les fichiers pas encore envoyés resteront sur ce poste et partiront à votre prochaine connexion.",
  document:
    "Un document est en cours de versement. S'il n'est pas encore envoyé, il restera sur ce poste et partira à votre prochaine connexion.",
};
const OPERATIONS_EFFACEMENT: Readonly<Record<Operation, string>> = {
  mail: "L'envoi d'un mail est en cours : il serait interrompu.",
  import: "Un import est en cours : les fichiers pas encore envoyés ne seraient pas au dossier.",
  document: "Un document est en cours de versement : il serait perdu.",
};

export function texteOperation(operation: Operation, genre: "deconnexion" | "effacement"): string {
  return (genre === "effacement" ? OPERATIONS_EFFACEMENT : OPERATIONS_DECONNEXION)[operation];
}

export function texteNonEnvoyeesDeconnexion(nombre: number | null): string {
  if (nombre === null) return "Le nombre de modifications non envoyées n'a pas pu être lu.";
  if (nombre === 0) return "Toutes vos modifications sont envoyées.";
  const verbe = nombre > 1 ? "ne sont pas encore envoyées. Elles partiront" : "n'est pas encore envoyée. Elle partira";
  return `${accord(nombre, "modification", "modifications")} ${verbe} à votre prochaine connexion.`;
}

export function texteNonEnvoyeesEffacement(nombre: number | null): string {
  if (nombre === null) {
    return "Le nombre de modifications non envoyées n'a pas pu être lu. Elles seraient perdues définitivement.";
  }
  if (nombre === 0) return "Aucune modification ne sera perdue.";
  const verbe = nombre > 1 ? "non envoyées seront perdues" : "non envoyée sera perdue";
  return `${accord(nombre, "modification", "modifications")} ${verbe} définitivement.`;
}

/** Fichiers que l'utilisateur a mis à côté de documents ouverts depuis LEGAL OS. Aucun : pas de phrase. */
export function texteAnnexes(nombre: number | null): string | null {
  if (nombre === 0) return null;
  if (nombre === null) {
    return "Les fichiers enregistrés à côté de vos documents n'ont pas pu être comptés. Ils seraient supprimés aussi.";
  }
  const [fichiers, verbe] = nombre > 1 ? ["fichiers enregistrés", "seront supprimés"] : ["fichier enregistré", "sera supprimé"];
  return `${String(nombre)} ${fichiers} à côté de vos documents ${verbe}.`;
}

const SUITE_PROPRIETAIRE_INCONNU =
  "Le compte à qui sont ces données n'est pas connu : aucune connexion ne peut les envoyer. Pour utiliser ce poste, effacez ses données. Rien n'a été envoyé ni effacé.";

/** `connu` : le compte propriétaire des données est identifié. Sinon, « connectez-vous avec ce compte » serait faux. */
export function texteAutreCompte({ connu, nonEnvoyees }: { connu: boolean; nonEnvoyees: number | null }): string {
  if (nonEnvoyees === null) {
    const suite = connu
      ? "Fermez puis rouvrez LEGAL OS, et recommencez. Rien n'a été envoyé ni effacé."
      : SUITE_PROPRIETAIRE_INCONNU;
    return `Connexion refusée. Ce poste contient les données d'un autre compte, et le nombre de modifications non envoyées n'a pas pu être lu. ${suite}`;
  }
  const pluriel = nonEnvoyees > 1;
  const nombre = `${accord(nonEnvoyees, "modification", "modifications")} ${pluriel ? "non envoyées" : "non envoyée"}`;
  if (!connu) return `Connexion refusée. Ce poste contient ${nombre}. ${SUITE_PROPRIETAIRE_INCONNU}`;
  return `Connexion refusée. Ce poste contient ${nombre}, ${pluriel ? "faites" : "faite"} avec un autre compte. Connectez-vous avec ce compte pour ${pluriel ? "les envoyer" : "l'envoyer"}. Rien n'a été envoyé ni effacé.`;
}

export function texteAutreCompteAnnexes({ connu, annexes }: { connu: boolean; annexes: number | null }): string {
  if (annexes === null) {
    const suite = connu
      ? "Fermez puis rouvrez LEGAL OS, et recommencez. Rien n'a été effacé."
      : SUITE_PROPRIETAIRE_INCONNU;
    return `Connexion refusée. Ce poste contient les données d'un autre compte, et ses fichiers n'ont pas pu être comptés. ${suite}`;
  }
  const [fichiers, pronom] =
    annexes > 1 ? ["fichiers enregistrés", "les mettre ailleurs"] : ["fichier enregistré", "le mettre ailleurs"];
  const contenu = `Connexion refusée. Ce poste contient ${String(annexes)} ${fichiers} à côté des documents d'un autre compte.`;
  if (!connu) return `${contenu} ${SUITE_PROPRIETAIRE_INCONNU}`;
  return `${contenu} Connectez-vous avec ce compte pour ${pronom}, puis recommencez. Rien n'a été effacé.`;
}
