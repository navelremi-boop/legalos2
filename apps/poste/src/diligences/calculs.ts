/**
 * Calculs des diligences (hors composants). Hypothèses F0, F2 et F11.
 * Montants en centimes entiers ; quantité hors temps en millièmes (1,5 → 1500).
 */

/** HT temps passé : (minutes × taux) / 60, troncature. F0. */
export function htTempsCentimes(minutes: number, tauxCentimesHeure: number): number {
  return Math.trunc((minutes * tauxCentimesHeure) / 60);
}

/**
 * HT hors temps : quantité × prix unitaire, arrondi au centime le plus proche,
 * demi-centime vers le haut (+∞). F11.
 * `quantiteMilli` = quantité × 1000 (trois décimales au plus).
 */
export function htHorsTempsCentimes(quantiteMilli: number, prixUnitaireCentimes: number): number {
  const produit = quantiteMilli * prixUnitaireCentimes;
  // Demi-centime vers le haut (+∞) : floor((produit + 500) / 1000).
  return Math.floor((produit + 500) / 1000);
}

/** Remise : montant toujours négatif (valeur absolue du HT hors temps, signée −). */
export function htRemiseCentimes(quantiteMilli: number, prixUnitaireCentimes: number): number {
  const brut = htHorsTempsCentimes(Math.abs(quantiteMilli), Math.abs(prixUnitaireCentimes));
  return brut === 0 ? 0 : -Math.abs(brut);
}

/** TVA F2 : (base × taux_bp + 5 000) / 10 000. */
export function tvaCentimes(baseHtCentimes: i64Like, tauxBp: number): number {
  return Math.trunc((asInt(baseHtCentimes) * tauxBp + 5_000) / 10_000);
}

type i64Like = number;

function asInt(n: number): number {
  return Math.trunc(n);
}

export type LigneRegroupement = {
  nature: "honoraires" | "frais" | "debours";
  libelle: string;
  montantHtCentimes: number;
};

/**
 * Totaux d'une sélection : honoraires et frais soumis à TVA ; débours hors TVA.
 * Les lignes non facturables sont écartées du total HT taxable / TTC (comptées à part).
 */
export function totauxSelection(
  lignes: readonly LigneRegroupement[],
  tauxTvaBp: number,
): {
  honorairesHt: number;
  fraisHt: number;
  debours: number;
  totalHt: number;
  tva: number;
  totalTtc: number;
} {
  let honorairesHt = 0;
  let fraisHt = 0;
  let debours = 0;
  for (const l of lignes) {
    if (l.nature === "honoraires") honorairesHt += l.montantHtCentimes;
    else if (l.nature === "frais") fraisHt += l.montantHtCentimes;
    else debours += l.montantHtCentimes;
  }
  const taxable = honorairesHt + fraisHt;
  const tva = tvaCentimes(taxable, tauxTvaBp);
  const totalHt = taxable + debours;
  return {
    honorairesHt,
    fraisHt,
    debours,
    totalHt,
    tva,
    totalTtc: taxable + tva + debours,
  };
}

/** Quantité affichée / saisie → millièmes (au plus trois décimales). */
export function quantiteVersMilli(quantite: number): number | null {
  if (!Number.isFinite(quantite) || quantite === 0) return null;
  const milli = Math.round(quantite * 1000);
  if (Math.abs(quantite * 1000 - milli) > 1e-9) return null;
  return milli;
}

export function milliVersQuantite(milli: number): number {
  return milli / 1000;
}

export type DiligencePourRegroupement = {
  typeCode: string;
  typeLibelle: string;
  unite: string;
  categorie: "honoraires" | "frais" | "debours";
  quantiteMilli: number;
  prixUnitaireCentimes: number;
  montantHtCentimes: number;
  intervenantNom: string;
  facturable: boolean;
};

/** Formate « 4 h 15 » à partir de minutes. */
export function formaterHeuresMinutes(minutes: number): string {
  const h = Math.floor(Math.abs(minutes) / 60);
  const m = Math.abs(minutes) % 60;
  return `${String(h)} h ${String(m).padStart(2, "0")}`;
}

function eurosLibelle(centimes: number): string {
  const n = Math.abs(centimes) / 100;
  const s = n.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f");
  return `${s}\u00a0€`;
}

/** Unité du type, accordée ; même règle que `unite_facturee` de l'instance, qui imprime la facture. */
function uniteFacturee(unite: string, milli: number): string {
  if (unite === "km") return "km";
  const singulier = { page: "page", envoi: "envoi", acte: "acte", heure: "heure" }[unite] ?? "unité";
  return Math.abs(milli) >= 2_000 ? `${singulier}s` : singulier;
}

function quantiteAffichee(milli: number): string {
  const q = milliVersQuantite(milli);
  return Number.isInteger(q) ? String(q) : String(q).replace(".", ",");
}

type GroupeTemps = {
  nature: "honoraires";
  intervenantNom: string;
  prixUnitaireCentimes: number;
  minutes: number;
  montantHtCentimes: number;
};

type GroupeType = {
  nature: LigneRegroupement["nature"];
  typeLibelle: string;
  unite: string;
  prixUnitaireCentimes: number;
  quantiteMilli: number;
  montantHtCentimes: number;
};

/**
 * Regroupe les diligences facturables par type ; le temps passé par intervenant et par taux.
 * Les non facturables sont écartées et comptées à part.
 */
export function regrouperLignesFacture(diligences: readonly DiligencePourRegroupement[]): {
  lignes: LigneRegroupement[];
  nonFacturables: number;
} {
  let nonFacturables = 0;
  const temps = new Map<string, GroupeTemps>();
  const autres = new Map<string, GroupeType>();

  for (const d of diligences) {
    if (!d.facturable) {
      nonFacturables += 1;
      continue;
    }
    if (d.typeCode === "temps_passe") {
      const minutes = Math.trunc(d.quantiteMilli / 1_000);
      const cle = `${d.intervenantNom}\0${String(d.prixUnitaireCentimes)}`;
      const g = temps.get(cle);
      if (g) {
        g.minutes += minutes;
        g.montantHtCentimes += d.montantHtCentimes;
      } else {
        temps.set(cle, {
          nature: "honoraires",
          intervenantNom: d.intervenantNom,
          prixUnitaireCentimes: d.prixUnitaireCentimes,
          minutes,
          montantHtCentimes: d.montantHtCentimes,
        });
      }
      continue;
    }
    const cle = `${d.typeCode}\0${String(d.prixUnitaireCentimes)}`;
    const g = autres.get(cle);
    if (g) {
      g.quantiteMilli += d.quantiteMilli;
      g.montantHtCentimes += d.montantHtCentimes;
    } else {
      autres.set(cle, {
        nature: d.categorie,
        typeLibelle: d.typeLibelle,
        unite: d.unite,
        prixUnitaireCentimes: d.prixUnitaireCentimes,
        quantiteMilli: d.quantiteMilli,
        montantHtCentimes: d.montantHtCentimes,
      });
    }
  }

  const lignes: LigneRegroupement[] = [];
  for (const g of temps.values()) {
    lignes.push({
      nature: "honoraires",
      libelle: `Temps passé, ${g.intervenantNom}, ${formaterHeuresMinutes(g.minutes)} au taux de ${eurosLibelle(g.prixUnitaireCentimes)}`,
      montantHtCentimes: g.montantHtCentimes,
    });
  }
  for (const g of autres.values()) {
    lignes.push({
      nature: g.nature,
      libelle: `${g.typeLibelle}, ${quantiteAffichee(g.quantiteMilli)} ${uniteFacturee(g.unite, g.quantiteMilli)} à ${eurosLibelle(g.prixUnitaireCentimes)}`,
      montantHtCentimes: g.montantHtCentimes,
    });
  }
  return { lignes, nonFacturables };
}
