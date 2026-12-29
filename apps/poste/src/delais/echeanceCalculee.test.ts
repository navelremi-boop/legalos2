import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  augmentationRetenue,
  changementDeDate,
  dureeEnLettres,
  echeanceDuCalcul,
  etatCalcul,
  recalcul,
  titreApresChangement,
  titreEcheance,
  type CalculRange,
} from "./echeanceCalculee.ts";

/** Un mois depuis le 1er décembre 2026 : le 1er janvier est férié, puis la fin de semaine, donc lundi 4. */
function calcul(reste: Partial<CalculRange> = {}): CalculRange {
  return {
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
const duree = (annees_calcul: number, mois_calcul: number, jours_calcul: number) => dureeEnLettres({ annees_calcul, mois_calcul, jours_calcul });

describe("échéance calculée", () => {
  it("une échéance augmentée pour distance n'est pas périmée", () => {
    const augmentee = calcul({ augmentation_mois: 2, debut: "2027-03-01T08:00:00.000Z" });
    assert.deepEqual(etatCalcul(augmentee), { etat: "conforme", attendue: "2027-03-01" });
  });

  it("un recalcul garde l'augmentation rangée", () => {
    assert.equal(echeanceDuCalcul(calcul({ augmentation_mois: 2 }), 2, "2026-12-15"), "2027-03-15");
  });

  it("une augmentation inconnue est celle qui mène à la date actuelle", () => {
    assert.equal(augmentationRetenue(calcul({ augmentation_mois: null })), 0);
    assert.equal(augmentationRetenue(calcul({ augmentation_mois: null, debut: "2027-02-01T08:00:00Z" })), 1);
    assert.equal(augmentationRetenue(calcul({ augmentation_mois: null, debut: "2027-03-01T08:00:00Z" })), 2);
  });

  it("une augmentation inconnue et introuvable n'est pas devinée", () => {
    const deplacee = calcul({ augmentation_mois: null, debut: "2027-01-20T08:00:00Z" });
    assert.equal(augmentationRetenue(deplacee), null);
    assert.deepEqual(etatCalcul(deplacee), { etat: "perimee", attendue: null });
    assert.equal(augmentationRetenue(calcul({ augmentation_mois: null, debut: "illisible" })), null);
  });

  it("une date choisie à la main ne dit rien de l'augmentation, même sur un résultat du calcul", () => {
    const deplacee = calcul({ augmentation_mois: null, debut: "2027-02-01T08:00:00Z", debut_manuel: 1 });
    assert.equal(augmentationRetenue(deplacee), null);
    assert.deepEqual(etatCalcul(deplacee), { etat: "manuelle", attendue: null });
    assert.deepEqual(changementDeDate(deplacee, "2027-01-04"), { aConfirmer: true, debutManuel: 1 });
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
    assert.deepEqual(recalcul(ligne, "2026-12-15", 0), {
      origine_calcul: "2026-12-15",
      debut: "2027-01-15T13:30:00.000Z",
      rappel_le: "2027-01-14T13:30:00.000Z",
      titre: titreEcheance("2027-01-15"),
      debut_manuel: 0,
    });
    assert.equal(recalcul({ ...ligne, debut: "illisible", rappel_le: null }, "2026-12-15", 0).debut, "2027-01-15T08:00:00.000Z");
    assert.throws(() => recalcul(ligne, "", 0), /point de départ/u);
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
