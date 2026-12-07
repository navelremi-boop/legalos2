/**
 * Indicateurs du Tableau de bord — calculs purs hors composants (`docs/tableau-de-bord.md`).
 */

import { encoursParAnciennete, type FactureEncours, type SyntheseEncours } from "@/facturation/encours";

export type PeriodeTableau = {
  /** Début inclus AAAA-MM-JJ. */
  debut: string;
  /** Fin inclus AAAA-MM-JJ. */
  fin: string;
};

/** Mois civil contenant `jour` (AAAA-MM-JJ), bornes inclusives. */
export function periodeMoisCourant(jour: string): PeriodeTableau {
  const [annee, mois] = jour.split("-");
  const y = annee ?? "1970";
  const m = mois ?? "01";
  const dernier = new Date(Date.UTC(Number(y), Number(m), 0)).getUTCDate();
  return {
    debut: `${y}-${m}-01`,
    fin: `${y}-${m}-${String(dernier).padStart(2, "0")}`,
  };
}

/** Mois civil précédent. */
export function periodeMoisPrecedent(jour: string): PeriodeTableau {
  const [annee, mois] = jour.split("-");
  let y = Number(annee ?? "1970");
  let m = Number(mois ?? "01") - 1;
  if (m < 1) {
    m = 12;
    y -= 1;
  }
  const ym = `${String(y)}-${String(m).padStart(2, "0")}`;
  return periodeMoisCourant(`${ym}-15`);
}

export type FactureTableau = FactureEncours & {
  montantHtCentimes: number;
  type: string;
  statut: string;
  dossierId: string | null;
  dossierNom?: string | null;
  dossierReference?: string | null;
  dossierChemise?: string | null;
};

export type DiligenceTempsLibre = {
  dossierId: string;
  /** Quantité en milli-unités (60_000 = 1 h pour le temps passé). */
  quantiteMilli: number;
  montantHtCentimes: number;
  /** true si type temps passé. */
  tempsPasse: boolean;
  dossierNom?: string | null;
  dossierReference?: string | null;
};

export type RentabiliteDossier = {
  dossierId: string;
  dossierNom: string;
  dossierReference: string | null;
  minutesTemps: number;
  valeurTempsCentimes: number;
  factureHtCentimes: number;
  /** Pourcentage 0… ; 0 si valeur temps nulle. */
  pourcentage: number;
};

export type RentabiliteClient = {
  clientNom: string;
  factureHtCentimes: number;
  encaisseCentimes: number;
  encoursCentimes: number;
};

export type SyntheseTableau = {
  factureHtCentimes: number;
  nombreFacturesHorsAvoirs: number;
  encaisseCentimes: number;
  encours: SyntheseEncours;
  diligences: {
    minutesTemps: number;
    valeurHtCentimes: number;
    nombreDossiers: number;
  };
  rentabiliteDossiers: RentabiliteDossier[];
  rentabiliteClients: RentabiliteClient[];
};

function dansPeriode(date: string | null, periode: PeriodeTableau): boolean {
  if (!date) return false;
  return date >= periode.debut && date <= periode.fin;
}

/**
 * Synthèse TDB. `aujourdhui` = jour civil Paris pour l'encours.
 * Les factures et diligences reçues sont déjà limitées aux dossiers accessibles.
 */
export function synthetiserTableauDeBord(
  factures: readonly FactureTableau[],
  diligences: readonly DiligenceTempsLibre[],
  periode: PeriodeTableau,
  aujourdhui: string,
): SyntheseTableau {
  const validees = factures.filter((f) => f.statut !== "brouillon");
  const dePeriode = validees.filter((f) => dansPeriode(f.dateEmission, periode));

  let factureHt = 0;
  let nombreHorsAvoirs = 0;
  let encaissePeriode = 0;
  for (const f of dePeriode) {
    factureHt += f.montantHtCentimes;
    if (f.type !== "avoir") nombreHorsAvoirs += 1;
    encaissePeriode += f.encaisseCentimes;
  }

  const encours = encoursParAnciennete(validees, aujourdhui);

  const dossiersTemps = new Set<string>();
  let minutesTemps = 0;
  let valeurHt = 0;
  for (const d of diligences) {
    if (d.tempsPasse) {
      minutesTemps += Math.round(d.quantiteMilli / 1_000);
      dossiersTemps.add(d.dossierId);
    }
    valeurHt += d.montantHtCentimes;
  }

  const valeurParDossier = new Map<string, { minutes: number; valeur: number; nom: string; ref: string | null }>();
  for (const d of diligences) {
    if (!d.tempsPasse) continue;
    const actuel = valeurParDossier.get(d.dossierId) ?? {
      minutes: 0,
      valeur: 0,
      nom: d.dossierNom ?? "",
      ref: d.dossierReference ?? null,
    };
    actuel.minutes += Math.round(d.quantiteMilli / 1_000);
    actuel.valeur += d.montantHtCentimes;
    if (!actuel.nom && d.dossierNom) actuel.nom = d.dossierNom;
    if (!actuel.ref && d.dossierReference) actuel.ref = d.dossierReference;
    valeurParDossier.set(d.dossierId, actuel);
  }
  for (const f of validees) {
    if (!f.dossierId) continue;
    const meta = valeurParDossier.get(f.dossierId);
    if (!meta) continue;
    if (!meta.nom && f.dossierNom) meta.nom = f.dossierNom;
    if (!meta.ref && f.dossierReference) meta.ref = f.dossierReference;
  }

  const htParDossier = new Map<string, number>();
  for (const f of validees) {
    if (!f.dossierId) continue;
    htParDossier.set(f.dossierId, (htParDossier.get(f.dossierId) ?? 0) + f.montantHtCentimes);
  }

  const rentabiliteDossiers: RentabiliteDossier[] = [...valeurParDossier.entries()]
    .map(([dossierId, meta]) => {
      const factureHtCentimes = htParDossier.get(dossierId) ?? 0;
      const pourcentage =
        meta.valeur > 0 ? Math.round((factureHtCentimes / meta.valeur) * 100) : 0;
      return {
        dossierId,
        dossierNom: meta.nom || dossierId,
        dossierReference: meta.ref,
        minutesTemps: meta.minutes,
        valeurTempsCentimes: meta.valeur,
        factureHtCentimes,
        pourcentage,
      };
    })
    .sort((a, b) => b.factureHtCentimes - a.factureHtCentimes);

  const clients = new Map<string, RentabiliteClient>();
  for (const f of validees) {
    const nom = (f.clientNom ?? "").trim() || "Client non désigné";
    const ligne = clients.get(nom) ?? {
      clientNom: nom,
      factureHtCentimes: 0,
      encaisseCentimes: 0,
      encoursCentimes: 0,
    };
    ligne.factureHtCentimes += f.montantHtCentimes;
    ligne.encaisseCentimes += f.encaisseCentimes;
    if (!f.irrecouvrable) {
      ligne.encoursCentimes += Math.max(0, f.montantTtcCentimes - f.encaisseCentimes);
    }
    clients.set(nom, ligne);
  }
  const rentabiliteClients = [...clients.values()].sort(
    (a, b) => b.factureHtCentimes - a.factureHtCentimes,
  );

  return {
    factureHtCentimes: factureHt,
    nombreFacturesHorsAvoirs: nombreHorsAvoirs,
    encaisseCentimes: encaissePeriode,
    encours,
    diligences: {
      minutesTemps,
      valeurHtCentimes: valeurHt,
      nombreDossiers: dossiersTemps.size,
    },
    rentabiliteDossiers,
    rentabiliteClients,
  };
}

/** Filtre liste Factures (dette maquette). */
export type FiltreFactures =
  | "tous"
  | "brouillons"
  | "a-encaisser"
  | "encaissees"
  | "en-retard"
  | "avoirs";

export function factureCorrespondFiltre(
  facture: {
    type: string;
    statut: string;
    dateEcheance: string | null;
    montantTtcCentimes: number;
    encaisseCentimes: number;
    irrecouvrable?: boolean;
  },
  filtre: FiltreFactures,
  aujourdhui: string,
): boolean {
  const reste = Math.max(0, facture.montantTtcCentimes - facture.encaisseCentimes);
  switch (filtre) {
    case "tous":
      return true;
    case "brouillons":
      return facture.statut === "brouillon";
    case "avoirs":
      return facture.type === "avoir";
    case "a-encaisser":
      return (
        facture.statut !== "brouillon" &&
        facture.type !== "avoir" &&
        reste > 0 &&
        !facture.irrecouvrable
      );
    case "encaissees":
      return facture.statut !== "brouillon" && facture.type !== "avoir" && reste <= 0;
    case "en-retard":
      return (
        facture.statut !== "brouillon" &&
        facture.type !== "avoir" &&
        !facture.irrecouvrable &&
        reste > 0 &&
        facture.dateEcheance !== null &&
        facture.dateEcheance < aujourdhui
      );
  }
}

export function factureCorrespondRecherche(
  facture: {
    numero: string | null;
    clientNom: string | null;
    dossierNom: string | null;
    dossierReference: string | null;
    objet: string | null;
  },
  recherche: string,
): boolean {
  const q = recherche.trim().toLowerCase();
  if (!q) return true;
  const champs = [
    facture.numero,
    facture.clientNom,
    facture.dossierNom,
    facture.dossierReference,
    facture.objet,
  ];
  return champs.some((c) => (c ?? "").toLowerCase().includes(q));
}
