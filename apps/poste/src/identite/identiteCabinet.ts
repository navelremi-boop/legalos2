import type { CorpsRequete, Recu } from "@/api/contrat";
import { pourcentDepuisTauxTvaBp, tauxTvaBpDepuisPourcent } from "@/facturation/tauxTva";

/**
 * Identité du cabinet, vendeur de ses factures (`GET` et `PATCH /cabinet/identite`). Elle ne se synchronise pas
 * (l'IBAN ne descend jamais sur un poste) : elle se lit et s'écrit en ligne, avec le jeton d'un administrateur.
 * Les contrôles ci-dessous préviennent l'utilisateur ; l'API les refait (SIREN, n° de TVA, IBAN, BIC, taux de TVA).
 * Le taux de TVA du cabinet (points de base côté API) se saisit ici en pourcentage : la section « Taux et
 * facturation » n'est pas ouverte.
 */

export type IdentiteCabinet = {
  denomination: string;
  forme_juridique: string;
  siren: string;
  numero_tva: string;
  adresse_ligne: string;
  code_postal: string;
  ville: string;
  pays: string;
  iban: string;
  bic: string;
  /** Texte saisi ; vide quand rien n'est renseigné. */
  delai_paiement_jours: string;
  /** Pourcentage saisi (ex. « 20 » ou « 5,5 ») ; vide quand rien n'est renseigné. */
  taux_tva_pourcent: string;
  /** `normal` ou `franchise` (art. 293 B, F16). */
  regime_tva: string;
  mentions_paiement: string;
};

export type ChampIdentite = keyof IdentiteCabinet;

export type IdentiteLue = {
  identite: IdentiteCabinet;
  complete: boolean;
  /** Libellés français des mentions encore absentes, dans l'ordre de l'écran. */
  manquants: string[];
  revision: number;
};

export const LONGUEUR_MAX_TEXTE_IDENTITE = 500;
export const DELAI_PAIEMENT_MAX_JOURS = 365;

/** Champs dans l'ordre d'envoi et de contrôle. */
export const CHAMPS_IDENTITE: readonly ChampIdentite[] = [
  "denomination",
  "forme_juridique",
  "siren",
  "numero_tva",
  "regime_tva",
  "adresse_ligne",
  "code_postal",
  "ville",
  "pays",
  "iban",
  "bic",
  "delai_paiement_jours",
  "taux_tva_pourcent",
  "mentions_paiement",
];

export const LIBELLES_IDENTITE: Record<ChampIdentite, string> = {
  denomination: "Dénomination",
  forme_juridique: "Forme juridique",
  siren: "SIREN",
  numero_tva: "Numéro de TVA intracommunautaire",
  adresse_ligne: "Adresse",
  code_postal: "Code postal",
  ville: "Ville",
  pays: "Pays (code à deux lettres)",
  iban: "IBAN",
  bic: "BIC",
  delai_paiement_jours: "Délai de paiement (jours)",
  taux_tva_pourcent: "Taux de TVA (%)",
  regime_tva: "Régime de TVA",
  mentions_paiement: "Mentions de paiement",
};

export function identiteVide(): IdentiteCabinet {
  return {
    denomination: "",
    forme_juridique: "",
    siren: "",
    numero_tva: "",
    adresse_ligne: "",
    code_postal: "",
    ville: "",
    pays: "",
    iban: "",
    bic: "",
    delai_paiement_jours: "",
    taux_tva_pourcent: "",
    regime_tva: "normal",
    mentions_paiement: "",
  };
}

function texte(valeur: unknown): string {
  return typeof valeur === "string" ? valeur.trim() : "";
}

/** Identité lue dans une réponse de l'API (valeurs lues sans confiance) ; `null` si la version manque. */
export function identiteDepuisJson(json: unknown): IdentiteLue | null {
  if (json === null || typeof json !== "object") return null;
  const brut = json as Recu<"IdentiteCabinetResponse">;
  if (typeof brut.revision !== "number") return null;
  const manquants: string[] = [];
  if (Array.isArray(brut.champs_manquants)) {
    for (const entree of brut.champs_manquants as unknown[]) {
      if (entree === null || typeof entree !== "object") continue;
      const libelle = texte((entree as Recu<"ChampManquant">).libelle);
      if (libelle !== "") manquants.push(libelle);
    }
  }
  const delai = typeof brut.delai_paiement_jours === "number" ? String(brut.delai_paiement_jours) : "";
  const tauxBp = typeof brut.taux_tva_bp === "number" ? brut.taux_tva_bp : null;
  return {
    identite: {
      denomination: texte(brut.denomination),
      forme_juridique: texte(brut.forme_juridique),
      siren: texte(brut.siren),
      numero_tva: texte(brut.numero_tva),
      adresse_ligne: texte(brut.adresse_ligne),
      code_postal: texte(brut.code_postal),
      ville: texte(brut.ville),
      pays: texte(brut.pays),
      iban: texte(brut.iban),
      bic: texte(brut.bic),
      delai_paiement_jours: delai,
      taux_tva_pourcent: tauxBp === null ? "" : pourcentDepuisTauxTvaBp(tauxBp),
      regime_tva:
        brut.regime_tva === "franchise" || brut.regime_tva === "normal"
          ? brut.regime_tva
          : "normal",
      mentions_paiement: texte(brut.mentions_paiement),
    },
    complete: brut.complete === true,
    manquants,
    revision: brut.revision,
  };
}

export function identiteNette(saisie: IdentiteCabinet): IdentiteCabinet {
  const nette = identiteVide();
  for (const champ of CHAMPS_IDENTITE) nette[champ] = saisie[champ].trim();
  return nette;
}

/** Erreurs par champ, en français ; objet vide quand la saisie est recevable. */
export function validerIdentite(saisie: IdentiteCabinet): Partial<Record<ChampIdentite, string>> {
  const nette = identiteNette(saisie);
  const erreurs: Partial<Record<ChampIdentite, string>> = {};
  for (const champ of CHAMPS_IDENTITE) {
    if (champ === "delai_paiement_jours" || champ === "taux_tva_pourcent" || champ === "regime_tva") {
      continue;
    }
    if (Array.from(nette[champ]).length > LONGUEUR_MAX_TEXTE_IDENTITE) {
      erreurs[champ] = `${LIBELLES_IDENTITE[champ]} : ${String(LONGUEUR_MAX_TEXTE_IDENTITE)} caractères au plus.`;
    }
  }
  const delai = nette.delai_paiement_jours;
  if (delai !== "") {
    const nombre = Number(delai);
    if (!/^\d+$/.test(delai) || !Number.isInteger(nombre) || nombre > DELAI_PAIEMENT_MAX_JOURS) {
      erreurs.delai_paiement_jours = `Le délai de paiement est un nombre entier de jours, de 0 à ${String(DELAI_PAIEMENT_MAX_JOURS)}.`;
    }
  }
  const taux = nette.taux_tva_pourcent;
  if (taux !== "" && tauxTvaBpDepuisPourcent(taux) === null) {
    erreurs.taux_tva_pourcent = "Le taux de TVA est un pourcentage entre 0 et 100, avec deux décimales au plus (par exemple 20 ou 5,5).";
  }
  if (nette.regime_tva !== "normal" && nette.regime_tva !== "franchise") {
    erreurs.regime_tva = "Le régime de TVA est « normal » ou « franchise ».";
  }
  return erreurs;
}

/**
 * Corps de la modification : seuls les champs changés partent, `null` efface. `base_revision` est la version lue
 * juste avant ; `null` quand rien ne change (l'appelant n'envoie alors rien).
 */
export function corpsModificationIdentite(
  lue: IdentiteLue,
  saisie: IdentiteCabinet,
  idempotenceCle: string,
): CorpsRequete<"ModifierIdentiteCabinetRequest"> | null {
  const nette = identiteNette(saisie);
  const corps: CorpsRequete<"ModifierIdentiteCabinetRequest"> = {
    base_revision: lue.revision,
    idempotence_cle: idempotenceCle,
  };
  let change = false;
  for (const champ of CHAMPS_IDENTITE) {
    if (nette[champ] === lue.identite[champ]) continue;
    change = true;
    if (champ === "delai_paiement_jours") {
      corps.delai_paiement_jours = nette[champ] === "" ? null : Number(nette[champ]);
    } else if (champ === "taux_tva_pourcent") {
      corps.taux_tva_bp = nette[champ] === "" ? null : tauxTvaBpDepuisPourcent(nette[champ]);
    } else {
      corps[champ] = nette[champ] === "" ? null : nette[champ];
    }
  }
  return change ? corps : null;
}

/** Message affiché pour une réponse de l'API en erreur : le message de l'API (déjà en français) sinon un texte par code. */
export function messageErreurIdentite(statut: number, json: unknown): string {
  const duServeur =
    json !== null && typeof json === "object" && typeof (json as { message?: unknown }).message === "string"
      ? (json as { message: string }).message.trim()
      : "";
  if (statut === 401) return "La session a expiré. Reconnectez-vous.";
  if (statut === 403) return "L'identité du cabinet est réservée aux administrateurs.";
  if (statut === 0) return "Le serveur du cabinet est injoignable. Réessayez en ligne.";
  if (statut === 409) {
    return duServeur !== ""
      ? duServeur
      : "L'identité a été modifiée entretemps par un autre administrateur. Rechargez-la puis recommencez.";
  }
  if (duServeur !== "") return duServeur;
  if (statut === 400) return "L'identité n'a pas été enregistrée : une valeur est refusée.";
  return "L'identité n'a pas pu être enregistrée.";
}