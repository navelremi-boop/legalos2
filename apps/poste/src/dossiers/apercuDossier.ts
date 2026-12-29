import { estLu } from "@/messagerie/classement";
import { formatDuree, formatMontant } from "@/lib/format";

export type EtatEtape = "fait" | "cours" | "futur";

export type EtapeProcedure = {
  code: string;
  libelle: string;
  etat: EtatEtape;
};

const CONTENTIEUX = [
  ["ouverture", "Ouverture"],
  ["instruction", "Instruction"],
  ["plaidoirie", "Plaidoirie"],
  ["jugement", "Jugement"],
  ["execution", "Exécution"],
  ["clos", "Clos"],
] as const;

const CONSEIL = [
  ["ouverture", "Ouverture"],
  ["instruction", "Instruction"],
  ["clos", "Clos"],
] as const;

/** Étapes du dossier, l'étape courante au milieu, les précédentes faites. */
export function etapesProcedure(typeDossier: string | null, etape: string | null): EtapeProcedure[] {
  const liste = typeDossier === "contentieux" ? CONTENTIEUX : CONSEIL;
  const index = liste.findIndex(([code]) => code === etape);
  return liste.map(([code, libelle], rang) => ({
    code,
    libelle,
    etat: index < 0 ? "futur" : rang < index ? "fait" : rang === index ? "cours" : "futur",
  }));
}

export type ElementRecent = {
  id: string;
  genre: "mail" | "piece" | "facture";
  titre: string;
  quand: string;
};

export function derniersElements(
  elements: readonly ElementRecent[],
  limite = 3,
): ElementRecent[] {
  return [...elements].sort((a, b) => b.quand.localeCompare(a.quand) || a.id.localeCompare(b.id)).slice(0, limite);
}

/** Facturation d'un dossier : temps non facturé, facturé HT (avoirs déduits) et encaissé TTC des factures validées. */
export type ResumeFacturation = { nonFactureMinutes: number; factureCentimes: number; encaisseCentimes: number };

/** Encaissements des factures validées, par dossier. */
export function encaisseParDossier(
  factures: readonly { dossierId: string | null; statut: string; encaisseCentimes: number }[],
): Map<string, number> {
  const totaux = new Map<string, number>();
  for (const { dossierId, statut, encaisseCentimes } of factures) {
    if (!dossierId || statut !== "validee") continue;
    totaux.set(dossierId, (totaux.get(dossierId) ?? 0) + encaisseCentimes);
  }
  return totaux;
}

/** `undefined` : le dossier n'a ni temps ni facture. */
export function texteFacturation(resume: ResumeFacturation | undefined): string {
  const { nonFactureMinutes = 0, factureCentimes = 0, encaisseCentimes = 0 } = resume ?? {};
  return `${formatDuree(nonFactureMinutes * 60)} non facturées, ${formatMontant(factureCentimes)} facturés HT, ${formatMontant(encaisseCentimes)} encaissés TTC`;
}

/** Client et adversaire, mêmes rôles que la fiche du dossier ouvert. */
export function nomsParties(
  parties: readonly { role: string | null; nom: string | null }[],
): { client: string; adversaire: string } {
  const nom = (partie: { nom: string | null }) => partie.nom?.trim() ?? "";
  const client =
    parties.find((partie) => partie.role === "client" && nom(partie) !== "")?.nom?.trim() ??
    parties.find((partie) => partie.role === "demandeur" && nom(partie) !== "")?.nom?.trim() ??
    "";
  const adversaire = parties
    .filter((partie) => (partie.role === "adversaire" || partie.role === "defendeur") && nom(partie) !== "")
    .map((partie) => nom(partie))
    .join(", ");
  return { client, adversaire };
}

/** Mails classés dans un dossier et encore non lus. */
export function nonLusParDossier(
  mails: readonly { dossier_id: string | null; lu: number | boolean | null }[],
): Map<string, number> {
  const comptes = new Map<string, number>();
  for (const mail of mails) {
    if (mail.dossier_id === null || mail.dossier_id === "" || estLu(mail)) continue;
    comptes.set(mail.dossier_id, (comptes.get(mail.dossier_id) ?? 0) + 1);
  }
  return comptes;
}
