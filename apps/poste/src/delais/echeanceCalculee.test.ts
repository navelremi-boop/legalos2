import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  changementDeDate,
  contradictionDuCalcul,
  dureeEnLettres,
  etatCalcul,
  estPerimee,
  lignesDuCalcul,
  parametresDuCalcul,
  recalcul,
  titreApresChangement,
  titreEcheance,
  type CalculRange,
} from "./echeanceCalculee.ts";

const SANS_PARAMETRES = {
  type_delai_calcul: null,
  regime_distance_calcul: null,
  siege_calcul: null,
  departement_siege_calcul: null,
  lieu_partie_calcul: null,
  departement_partie_calcul: null,
  role_partie_calcul: null,
  date_expedition_calcul: null,
  date_remise_calcul: null,
};

/** Un mois depuis le 1er décembre 2026, en métropole : le 1er janvier est férié, puis la fin de semaine, donc lundi 4. */
function calcul(reste: Partial<CalculRange> = {}): CalculRange {
  return {
    ...SANS_PARAMETRES,
    type_delai_calcul: "appel-538",
    regime_distance_calcul: "oui",
    siege_calcul: "metropole",
    lieu_partie_calcul: "metropole",
    debut: "2027-01-04T08:00:00.000Z",
    origine_calcul: "2026-12-01",
    jours_calcul: 0,
    mois_calcul: 1,
    annees_calcul: 0,
    augmentation_mois: 0,
    debut_manuel: 0,
    ...reste,
  };
}
const ancien = (reste: Partial<CalculRange> = {}) => calcul({ ...SANS_PARAMETRES, augmentation_mois: null, ...reste });
const ligneDe = (range: CalculRange) => ({ ...range, titre: "Appel", rappel_le: null });
const lignes = (range: CalculRange) => lignesDuCalcul(range).map((ligne) => ligne.map((texte) => texte.replaceAll("\u00a0", " ")));
const duree = (annees_calcul: number, mois_calcul: number, jours_calcul: number) => dureeEnLettres({ annees_calcul, mois_calcul, jours_calcul });

describe("échéance calculée", () => {
  it("relit les paramètres : même délai, trois lieux, trois dates", () => {
    for (const [lieu, attendue, augmentation] of [
      ["metropole", "2027-01-04", 0],
      ["outre-mer", "2027-02-01", 1],
      ["etranger", "2027-03-01", 2],
    ] as const) {
      const range = calcul({ lieu_partie_calcul: lieu, augmentation_mois: augmentation, debut: `${attendue}T08:00:00.000Z` });
      assert.deepEqual(etatCalcul(range), { etat: "conforme", attendue }, lieu);
      assert.equal(contradictionDuCalcul(range), null, lieu);
      const refait = recalcul(ligneDe({ ...range, origine_calcul: "2026-11-02" }), "2026-12-01");
      assert.equal(refait.debut, `${attendue}T08:00:00.000Z`, lieu);
      assert.equal(refait.augmentation_mois, augmentation, lieu);
    }
  });

  it("applique le siège, les départements et le régime rangés, pas la métropole", () => {
    const antilles = { siege_calcul: "collectivite-644", departement_siege_calcul: "971", lieu_partie_calcul: "outre-mer" };
    const attendue = (reste: Partial<CalculRange>) => etatCalcul(calcul({ augmentation_mois: null, ...reste })).attendue;
    assert.equal(attendue({ ...antilles, departement_partie_calcul: "971" }), "2027-01-04");
    assert.equal(attendue({ ...antilles, departement_partie_calcul: "972" }), "2027-02-01");
    assert.equal(attendue({ ...antilles, lieu_partie_calcul: "metropole" }), "2027-02-01");
    assert.equal(attendue({ lieu_partie_calcul: "etranger", regime_distance_calcul: "non" }), "2027-01-04");
  });

  it("dit que l'augmentation rangée contredit les paramètres, et suit les paramètres", () => {
    const contredit = calcul({ lieu_partie_calcul: "outre-mer", augmentation_mois: 0 });
    assert.deepEqual(etatCalcul(contredit), { etat: "perimee", attendue: "2027-02-01" });
    assert.equal(contradictionDuCalcul(contredit), "L'augmentation enregistrée (aucune) ne correspond pas aux paramètres du calcul (un mois).");
    const refait = recalcul(ligneDe(contredit), "2026-12-01");
    assert.equal(refait.augmentation_mois, 1);
    assert.equal(contradictionDuCalcul({ ...contredit, ...refait }), null);
  });

  it("sans paramètres : aucune métropole par défaut, pas de recalcul", () => {
    for (const range of [ancien(), ancien({ augmentation_mois: 2 }), calcul({ lieu_partie_calcul: null }), calcul({ siege_calcul: "inconnu" })]) {
      assert.equal(parametresDuCalcul(range), null);
      assert.equal(contradictionDuCalcul(range), null);
      assert.throws(() => recalcul(ligneDe(range), "2026-12-15"), /Paramètres du calcul non enregistrés/u);
    }
    // L'augmentation rangée suffit à vérifier la date, pas à refaire le calcul.
    assert.deepEqual(etatCalcul(ancien({ augmentation_mois: 2, debut: "2027-03-01T08:00:00Z" })), { etat: "conforme", attendue: "2027-03-01" });
    assert.deepEqual(etatCalcul(ancien({ augmentation_mois: 2 })), { etat: "perimee", attendue: "2027-03-01" });
  });

  it("sans paramètres ni augmentation : la date n'est dite périmée que si aucun lieu n'y mène, et rien n'est affirmé", () => {
    for (const debut of ["2027-01-04", "2027-02-01", "2027-03-01"]) {
      const range = ancien({ debut: `${debut}T08:00:00Z` });
      assert.deepEqual(etatCalcul(range), { etat: "conforme", attendue: null });
      assert.deepEqual(lignes(range).at(-1), ["Pour la distance", "non enregistrée"]);
    }
    assert.deepEqual(etatCalcul(ancien({ debut: "2027-01-20T08:00:00Z" })), { etat: "perimee", attendue: null });
    assert.deepEqual(etatCalcul(ancien({ debut: "illisible" })), { etat: "perimee", attendue: null });
  });

  it("une date choisie à la main ne dit rien de l'augmentation, même sur un résultat du calcul", () => {
    const deplacee = ancien({ debut: "2027-02-01T08:00:00Z", debut_manuel: 1 });
    assert.deepEqual(etatCalcul(deplacee), { etat: "manuelle", attendue: null });
    assert.deepEqual(changementDeDate(deplacee, "2027-01-04"), { aConfirmer: true, debutManuel: 1 });
  });

  it("montre les paramètres et les textes appliqués", () => {
    assert.deepEqual(lignes(calcul()), [
      ["Type de délai", "Appel (art. 538, 1 mois)"],
      ["Point de départ", "1er décembre 2026"],
      ["Délai", "un mois"],
      ["Siège de la juridiction", "France métropolitaine"],
      ["Lieu où demeure la partie", "Métropole"],
      ["Pour la distance", "aucune augmentation"],
    ]);
    const lointain = calcul({
      type_delai_calcul: "conclusions-908",
      regime_distance_calcul: "regime-special",
      siege_calcul: "collectivite-644",
      departement_siege_calcul: "971",
      lieu_partie_calcul: "outre-mer",
      departement_partie_calcul: "988",
      role_partie_calcul: "destinataire",
      date_expedition_calcul: "2026-11-20",
      date_remise_calcul: "2026-12-01",
    });
    assert.deepEqual(lignes(lointain), [
      ["Type de délai", "Conclusions d'appelant (art. 908, 3 mois), art. 908, 915-4"],
      ["Partie concernée", "destinataire de la notification"],
      ["Point de départ", "1er décembre 2026, date de remise (art. 647-1)"],
      ["Date d'expédition", "20 novembre 2026, sans effet sur ce calcul"],
      ["Délai", "un mois"],
      ["Siège de la juridiction", "Collectivité (art. 644), département 971"],
      ["Lieu où demeure la partie", "Outre-mer, 988"],
      ["Pour la distance", "un mois de plus (art. 915-4)"],
    ]);
  });

  it("un recalcul déplace la date de notification dont part le délai, et elle seule", () => {
    const dates = { date_expedition_calcul: "2026-12-01", date_remise_calcul: "2026-12-09" };
    const de = (role_partie_calcul: string | null, reste = dates) => {
      const refait = recalcul(ligneDe(calcul({ lieu_partie_calcul: "etranger", role_partie_calcul, ...reste })), "2026-12-15");
      return [refait.origine_calcul, refait.date_expedition_calcul, refait.date_remise_calcul];
    };
    assert.deepEqual(de("expediteur"), ["2026-12-15", "2026-12-15", "2026-12-09"]);
    assert.deepEqual(de("destinataire"), ["2026-12-15", "2026-12-01", "2026-12-15"]);
    assert.deepEqual(de(null), ["2026-12-15", "2026-12-01", "2026-12-09"]);
  });

  it("deux recalculs reçus ensemble : la date de l'un, le point de départ de l'autre, sont dits à vérifier", () => {
    const premier = recalcul(ligneDe(calcul()), "2026-12-01");
    const second = recalcul(ligneDe(calcul()), "2026-12-15");
    const melange = calcul({ origine_calcul: premier.origine_calcul, debut: second.debut, debut_manuel: 0 });
    assert.equal(estPerimee(melange), true);
    assert.equal(estPerimee(calcul({ ...premier })), false);
    assert.equal(estPerimee({ ...melange, debut_manuel: 1 }), false, "date choisie à la main");
    assert.equal(estPerimee({ ...melange, origine_calcul: null }), false, "échéance saisie, sans calcul");
  });

  it("distingue une date changée à la main d'une échéance périmée", () => {
    const debut = "2027-01-20T08:00:00Z";
    assert.deepEqual(etatCalcul(calcul({ debut })), { etat: "perimee", attendue: "2027-01-04" });
    assert.deepEqual(etatCalcul(calcul({ debut, debut_manuel: 1 })), { etat: "manuelle", attendue: "2027-01-04" });
    assert.equal(etatCalcul(calcul({ debut_manuel: 1 })).etat, "conforme");
  });

  it("une date changée à la main est à confirmer, sauf si c'est celle du calcul", () => {
    assert.deepEqual(changementDeDate(calcul(), "2027-01-06"), { aConfirmer: true, debutManuel: 1 });
    assert.deepEqual(changementDeDate(calcul(), "2027-01-04"), { aConfirmer: false, debutManuel: 0 });
    const manuelle = calcul({ debut: "2027-01-06T08:00:00Z", debut_manuel: 1 });
    assert.deepEqual(changementDeDate(manuelle, "2027-01-06"), { aConfirmer: false, debutManuel: 1 });
    assert.deepEqual(changementDeDate(manuelle, "2027-01-04"), { aConfirmer: false, debutManuel: 0 });
    assert.equal(changementDeDate(calcul({ debut: "illisible" }), "2027-01-06").aConfirmer, true);
    assert.deepEqual(changementDeDate(calcul({ origine_calcul: null }), "2027-01-06"), { aConfirmer: false, debutManuel: 0 });
  });

  it("recalculer garde l'heure, et fait suivre le rappel et le titre", () => {
    const ligne = { ...calcul({ debut_manuel: 1, debut: "2027-01-04T13:30:00Z" }), titre: titreEcheance("2027-01-04"), rappel_le: "2027-01-03T13:30:00Z" };
    assert.deepEqual(recalcul(ligne, "2026-12-15"), {
      origine_calcul: "2026-12-15",
      date_expedition_calcul: null,
      date_remise_calcul: null,
      augmentation_mois: 0,
      debut: "2027-01-15T13:30:00.000Z",
      rappel_le: "2027-01-14T13:30:00.000Z",
      titre: titreEcheance("2027-01-15"),
      debut_manuel: 0,
    });
    assert.equal(recalcul({ ...ligne, debut: "illisible", rappel_le: null }, "2026-12-15").debut, "2027-01-15T08:00:00.000Z");
    assert.throws(() => recalcul(ligne, ""), /point de départ/u);
  });

  it("dit la durée en toutes lettres", () => {
    assert.equal(duree(0, 1, 0), "un mois");
    assert.equal(duree(0, 0, 15), "quinze jours");
    assert.equal(duree(0, 0, 1), "un jour");
    assert.equal(duree(0, 2, 5), "deux mois et cinq jours");
    assert.equal(duree(1, 2, 5), "un an, deux mois et cinq jours");
    assert.equal(duree(2, 0, 0), "deux ans");
    const jours = (n: number) => duree(0, 0, n).replace(" jours", "");
    assert.deepEqual([20, 21, 30, 45, 60, 61, 71, 77, 80, 81, 90, 91, 99, 120].map(jours), [
      "vingt",
      "vingt et un",
      "trente",
      "quarante-cinq",
      "soixante",
      "soixante et un",
      "soixante et onze",
      "soixante-dix-sept",
      "quatre-vingts",
      "quatre-vingt-un",
      "quatre-vingt-dix",
      "quatre-vingt-onze",
      "quatre-vingt-dix-neuf",
      "120",
    ]);
  });

  it("un titre qui dit la date suit la date, un titre choisi reste", () => {
    assert.equal(titreApresChangement(titreEcheance("2027-01-04"), "2027-02-01"), titreEcheance("2027-02-01"));
    assert.equal(titreApresChangement("Conclusions d'appelant", "2027-02-01"), "Conclusions d'appelant");
    assert.equal(titreApresChangement("Échéance du mardi 5 janvier, à confirmer", "2027-02-01"), "Échéance du mardi 5 janvier, à confirmer");
  });
});
