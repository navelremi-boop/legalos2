import { decalerJour } from "@/agenda/navigationAgenda";
import type { ApercuChrono, ChronoItem, ChronoPeriode } from "@/coque/chrono/types";
import { titreFacture } from "@/dossiers/elementsChrono";
import { libelleStatutFacture } from "@/facturation/factureAffichage";
import { resteDuCentimes, type LigneMontantsDus } from "@/facturation/resteDu";
import { formatDateActe, formatDateCourte, formatMontant } from "@/lib/format";
import { jourParis } from "@/lib/jourParis";
import { dossierImap } from "@/messagerie/dossiersImap";
import { analyserCorrespondant, destinatairesAffiches, nomAffiche } from "@/messagerie/expediteurs";
import { horodatageLecture, horodatageListe, listePieces, normaliserHorodatage, paragraphes } from "@/messagerie/listeMails";

/** Longueur du texte lu pour l'aperçu d'un mail ; au-delà, l'aperçu finit par « … ». */
export const DEBUT_MAIL = 600;

export type LigneMail = {
  id: string;
  objet: string | null;
  expediteur: string | null;
  destinataires_texte: string | null;
  pieces_texte: string | null;
  debut_texte: string | null;
  dossier_imap: string | null;
  cree_le: string | null;
};

export type LignePiece = {
  id: string;
  nom: string | null;
  cree_le: string | null;
};

export type LigneBrouillon = {
  id: string;
  libelle: string | null;
  ht_centimes: number | null;
  cree_le: string | null;
};

export type LigneFacture = LigneMontantsDus & {
  id: string;
  numero: string;
  type: string | null;
  statut: string;
  objet: string | null;
  montant_ttc_centimes: number | null;
  irrecouvrable: number | null;
  date_emission: string | null;
  date_echeance: string | null;
};

export type LignesChrono = {
  mails: readonly LigneMail[];
  /** Adresses des boîtes du poste : un mail qui en part est un mail envoyé. */
  adresses: readonly string[];
  pieces: readonly LignePiece[];
  brouillons: readonly LigneBrouillon[];
  /** Factures et avoirs validés, encaissements compris. */
  factures: readonly LigneFacture[];
};

function dateDe(valeur: string | null): Date | null {
  if (valeur === null || valeur === "") return null;
  const date = new Date(normaliserHorodatage(valeur));
  return Number.isNaN(date.getTime()) ? null : date;
}

function periodeDe(valeur: string | null, maintenant: Date): ChronoPeriode {
  const date = dateDe(valeur);
  if (date === null) return "plus-tot";
  const jour = jourParis(date);
  const aujourdhui = jourParis(maintenant);
  if (jour >= aujourdhui) return "aujourdhui";
  if (jour >= decalerJour(aujourdhui, -6)) return "cette-semaine";
  return "plus-tot";
}

/** Place d'un élément dans le temps : son groupe, l'horodatage de sa ligne et celui de son aperçu. */
function situer(valeur: string | null, maintenant: Date): { periode: ChronoPeriode; heure: string | undefined; quand: string } {
  return {
    periode: periodeDe(valeur, maintenant),
    heure: horodatageListe(valeur, maintenant) || undefined,
    quand: horodatageLecture(valeur, maintenant),
  };
}

function instantDe(valeur: string | null): number {
  return dateDe(valeur)?.getTime() ?? 0;
}

function monoDe(texte: string): string {
  const base = texte.split("@")[0] ?? texte;
  const lettres = base.replace(/[^A-Za-zÀ-ÿ]/g, "");
  return (lettres.slice(0, 2) || "M").toUpperCase();
}

function texteMail(debut: string | null): string[] {
  const texte = debut ?? "";
  return paragraphes(texte.length === DEBUT_MAIL ? `${texte}…` : texte);
}

/**
 * Rangé dans « Envoyés », ou parti d'une boîte du poste. Dans la boîte de réception, un tel mail a aussi été reçu, sauf
 * la copie classée d'un envoi : le serveur l'y range par défaut, sans destinataires.
 */
function estEnvoye(ligne: LigneMail, adresses: ReadonlySet<string>): boolean {
  const { cle } = dossierImap(ligne.dossier_imap);
  if (cle === "envoyes") return true;
  if (cle === "brouillons" || !adresses.has(analyserCorrespondant(ligne.expediteur).adresse.toLowerCase())) return false;
  return cle !== "reception" || (ligne.destinataires_texte?.trim() ?? "") === "";
}

function itemMail(ligne: LigneMail, adresses: ReadonlySet<string>, maintenant: Date): ChronoItem {
  const titre = ligne.objet?.trim() || "(sans objet)";
  const { periode, heure, quand } = situer(ligne.cree_le, maintenant);
  const commun = {
    quand,
    titre,
    corps: texteMail(ligne.debut_texte),
    piecesJointes: listePieces(ligne),
  };
  const base = { id: `mail-${ligne.id}`, type: "mail" as const, periode, titre };
  if (estEnvoye(ligne, adresses)) {
    const destinataires = destinatairesAffiches(ligne.destinataires_texte, []);
    const vers = destinataires === "" ? "Destinataire inconnu" : `À ${destinataires}`;
    return {
      ...base,
      metadonnees: vers,
      badge: "Envoyé",
      apercu: {
        ...commun,
        mono: "Vous",
        qui: "Mail envoyé",
        sousTitre: vers,
        encart: { variante: "definitif", titre: "Envoyé", detail: "La copie du mail est classée dans ce dossier." },
      },
    };
  }
  const qui = ligne.expediteur?.trim() || "Expéditeur inconnu";
  const correspondant = analyserCorrespondant(ligne.expediteur);
  return {
    ...base,
    metadonnees: qui,
    heure,
    apercu: {
      ...commun,
      mono: monoDe(qui),
      qui: nomAffiche(correspondant) || qui,
      sousTitre: correspondant.adresse || qui,
      encart: {
        variante: "classement",
        titre: "Classé dans ce dossier",
        detail: "Le mail synchronisé est rattaché à ce dossier.",
      },
    },
  };
}

function itemPiece(ligne: LignePiece, maintenant: Date): ChronoItem {
  const titre = ligne.nom?.trim() || "(pièce sans nom)";
  const { periode, heure, quand } = situer(ligne.cree_le, maintenant);
  return {
    id: `piece-${ligne.id}`,
    type: "piece",
    periode,
    titre,
    metadonnees: "Pièce du dossier",
    heure,
    apercu: {
      mono: "P",
      qui: "Pièce",
      sousTitre: titre,
      quand,
      titre,
      encart: { variante: "note", titre: "Pièce synchronisée", detail: "Rangée dans ce dossier." },
    },
  };
}

function itemBrouillon(ligne: LigneBrouillon, maintenant: Date): ChronoItem {
  const titre = ligne.libelle?.trim() || "Brouillon de facture";
  const montant = formatMontant(ligne.ht_centimes ?? 0);
  const { periode, heure, quand } = situer(ligne.cree_le, maintenant);
  return {
    id: `facture-${ligne.id}`,
    type: "facture",
    periode,
    titre,
    metadonnees: `${montant} HT`,
    heure,
    apercu: {
      mono: "F",
      qui: "Brouillon de facture",
      sousTitre: montant,
      quand,
      titre,
      chiffres: [{ libelle: "Montant HT", valeur: montant }],
      encart: { variante: "note", titre: "Brouillon", detail: "Facture non encore validée." },
    },
  };
}

function apercuFacture(ligne: LigneFacture): ApercuChrono {
  const ttc = ligne.montant_ttc_centimes ?? 0;
  const etat = {
    statut: ligne.statut,
    numero: ligne.numero,
    montantTtcCentimes: ttc,
    encaisseCentimes: ligne.encaisse_centimes,
    imputeCentimes: ligne.impute_centimes,
    annuleCentimes: ligne.annule_centimes,
    irrecouvrable: ligne.irrecouvrable === 1,
    type: ligne.type ?? "facture",
  };
  const statut = libelleStatutFacture(etat);
  const avoir = statut === "Avoir";
  const nom = `${avoir ? "Avoir" : "Facture"} ${ligne.numero}`;
  const montant = { libelle: "Montant TTC", valeur: formatMontant(ttc) };
  return {
    mono: "F",
    qui: nom,
    sousTitre: ligne.date_echeance && !avoir ? `Échéance le ${formatDateActe(ligne.date_echeance)}` : montant.valeur,
    quand: ligne.date_emission ? formatDateCourte(ligne.date_emission) : "",
    titre: ligne.objet?.trim() || nom,
    chiffres: avoir
      ? [montant]
      : [
          montant,
          ...(etat.imputeCentimes > 0
            ? [{ libelle: "Provisions imputées", valeur: formatMontant(etat.imputeCentimes) }]
            : []),
          { libelle: "Encaissé", valeur: formatMontant(ligne.encaisse_centimes) },
          { libelle: "Reste dû", valeur: formatMontant(resteDuCentimes(etat)) },
        ],
    progres: avoir || ttc <= 0 ? undefined : Math.min(1, (ligne.encaisse_centimes + ligne.impute_centimes) / ttc),
    encart: {
      variante: "definitif",
      titre: statut,
      detail: avoir ? "Validé, il ne peut plus être modifié." : "Validée, elle ne peut plus être modifiée.",
    },
  };
}

function itemFacture(ligne: LigneFacture, maintenant: Date): ChronoItem {
  const apercu = apercuFacture(ligne);
  return {
    id: `facture-${ligne.id}`,
    type: "facture",
    periode: periodeDe(ligne.date_emission, maintenant),
    titre: titreFacture(ligne),
    metadonnees: `${formatMontant(ligne.montant_ttc_centimes ?? 0)} TTC`,
    badge: apercu.encart.titre === "Encaissée" ? "Encaissée" : "Validée",
    apercu,
  };
}

/** Éléments du chrono, du plus récent au plus ancien. */
export function assemblerChrono(lignes: LignesChrono, maintenant: Date): ChronoItem[] {
  const { mails, adresses, pieces, brouillons, factures } = lignes;
  const propres = new Set(adresses.map((adresse) => adresse.trim().toLowerCase()));
  const dates: [ChronoItem, string | null][] = [
    ...mails.map((ligne): [ChronoItem, string | null] => [itemMail(ligne, propres, maintenant), ligne.cree_le]),
    ...pieces.map((ligne): [ChronoItem, string | null] => [itemPiece(ligne, maintenant), ligne.cree_le]),
    ...brouillons.map((ligne): [ChronoItem, string | null] => [itemBrouillon(ligne, maintenant), ligne.cree_le]),
    ...factures.map((ligne): [ChronoItem, string | null] => [itemFacture(ligne, maintenant), ligne.date_emission]),
  ];
  return dates.sort((a, b) => instantDe(b[1]) - instantDe(a[1])).map(([item]) => item);
}
