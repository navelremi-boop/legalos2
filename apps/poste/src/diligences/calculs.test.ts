import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  htHorsTempsCentimes,
  htRemiseCentimes,
  htTempsCentimes,
  milliVersQuantite,
  quantiteVersMilli,
  regrouperLignesFacture,
  totauxSelection,
  tvaCentimes,
} from "./calculs.ts";

describe("diligences — calculs (valeurs à la main)", () => {
  it("F0 : temps 90 min à 250 €/h → 37 500 centimes", () => {
    // 90 × 25000 / 60 = 37 500
    assert.equal(htTempsCentimes(90, 25_000), 37_500);
  });

  it("F0 : 1 min à 60 €/h → 100 centimes (troncature)", () => {
    // 1 × 6000 / 60 = 100
    assert.equal(htTempsCentimes(1, 6_000), 100);
  });

  it("F11 : 240 pages à 0,15 € → 3 600 centimes", () => {
    // 240 × 15 = 3 600 exact
    assert.equal(htHorsTempsCentimes(240_000, 15), 3_600);
  });

  it("F11 : demi-centime vers le haut (1,005 × 1 € → 101)", () => {
    // 1005 × 100 / 1000 = 100,5 → 101
    assert.equal(htHorsTempsCentimes(1_005, 100), 101);
  });

  it("F11 : 0,5 × 1 centime → 1 (demi vers le haut)", () => {
    assert.equal(htHorsTempsCentimes(500, 1), 1);
  });

  it("remise toujours négative", () => {
    assert.equal(htRemiseCentimes(1_000, 5_000), -5_000);
    assert.equal(htRemiseCentimes(-1_000, 5_000), -5_000);
  });

  it("F2 : TVA 20 % sur 10 001 → 2 000", () => {
    // (10001 × 2000 + 5000) / 10000 = 2000
    assert.equal(tvaCentimes(10_001, 2_000), 2_000);
  });

  it("F2 : TVA 20 % sur 10 003 → 2 001", () => {
    assert.equal(tvaCentimes(10_003, 2_000), 2_001);
  });

  it("totaux : honoraires + frais TVA, débours hors TVA", () => {
    const t = totauxSelection(
      [
        { nature: "honoraires", libelle: "temps", montantHtCentimes: 10_000 },
        { nature: "frais", libelle: "copies", montantHtCentimes: 360 },
        { nature: "debours", libelle: "plaidoirie", montantHtCentimes: 1_300 },
      ],
      2_000,
    );
    assert.equal(t.honorairesHt, 10_000);
    assert.equal(t.fraisHt, 360);
    assert.equal(t.debours, 1_300);
    assert.equal(t.totalHt, 11_660);
    // TVA sur 10 360 : (10360×2000+5000)/10000 = 2072
    assert.equal(t.tva, 2_072);
    assert.equal(t.totalTtc, 10_360 + 2_072 + 1_300);
  });

  it("regroupement : temps par intervenant/taux et copies cumulées", () => {
    const { lignes, nonFacturables } = regrouperLignesFacture([
      {
        typeCode: "temps_passe",
        typeLibelle: "temps passé",
        categorie: "honoraires",
        quantiteMilli: 150_000,
        prixUnitaireCentimes: 25_000,
        montantHtCentimes: 62_500,
        intervenantNom: "Me Julien Marchal",
        facturable: true,
      },
      {
        typeCode: "temps_passe",
        typeLibelle: "temps passé",
        categorie: "honoraires",
        quantiteMilli: 105_000,
        prixUnitaireCentimes: 25_000,
        montantHtCentimes: 43_750,
        intervenantNom: "Me Julien Marchal",
        facturable: true,
      },
      {
        typeCode: "copies",
        typeLibelle: "Copies",
        categorie: "frais",
        quantiteMilli: 240_000,
        prixUnitaireCentimes: 15,
        montantHtCentimes: 3_600,
        intervenantNom: "Me Julien Marchal",
        facturable: true,
      },
      {
        typeCode: "temps_passe",
        typeLibelle: "temps passé",
        categorie: "honoraires",
        quantiteMilli: 30_000,
        prixUnitaireCentimes: 25_000,
        montantHtCentimes: 12_500,
        intervenantNom: "Me Camille Roux",
        facturable: false,
      },
    ]);
    assert.equal(nonFacturables, 1);
    assert.equal(lignes.length, 2);
    const temps = lignes.find((l) => l.libelle.startsWith("Temps passé, Me Julien"));
    assert.ok(temps);
    assert.match(temps.libelle, /4 h 15/);
    assert.equal(temps.montantHtCentimes, 106_250);
    const copies = lignes.find((l) => l.libelle.startsWith("Copies"));
    assert.ok(copies);
    assert.match(copies.libelle, /240 pages/);
    assert.equal(copies.montantHtCentimes, 3_600);
  });

  it("quantité millièmes : trois décimales au plus", () => {
    assert.equal(quantiteVersMilli(1.5), 1_500);
    assert.equal(quantiteVersMilli(0.001), 1);
    assert.equal(quantiteVersMilli(0), null);
    assert.equal(milliVersQuantite(1_500), 1.5);
  });
});
