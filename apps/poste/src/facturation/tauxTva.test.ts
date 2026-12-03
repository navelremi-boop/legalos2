import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SECTIONS_REGLAGES } from "../screens/sectionsReglages.ts";
import {
  messageSansTauxTvaCabinet,
  pourcentDepuisTauxTvaBp,
  TAUX_TVA_BP_MAX,
  tauxTvaBpDepuisPourcent,
} from "./tauxTva.ts";

describe("taux de TVA du cabinet", () => {
  it("convertit un pourcentage saisi en points de base", () => {
    assert.equal(tauxTvaBpDepuisPourcent("20"), 2_000);
    assert.equal(tauxTvaBpDepuisPourcent("20,00"), 2_000);
    assert.equal(tauxTvaBpDepuisPourcent("20 %"), 2_000);
    assert.equal(tauxTvaBpDepuisPourcent("5,5"), 550);
    assert.equal(tauxTvaBpDepuisPourcent("0"), 0);
    assert.equal(tauxTvaBpDepuisPourcent("100"), TAUX_TVA_BP_MAX);
  });

  it("essaie négatif : saisie illisible ou hors borne refusée, sans valeur de repli", () => {
    for (const mauvais of ["", "  ", "abc", "20,001", "-1", "100,01", "20.123", ","]) {
      assert.equal(tauxTvaBpDepuisPourcent(mauvais), null, mauvais);
    }
  });

  it("réaffiche le pourcentage avec une virgule française", () => {
    assert.equal(pourcentDepuisTauxTvaBp(2_000), "20");
    assert.equal(pourcentDepuisTauxTvaBp(550), "5,5");
    assert.equal(pourcentDepuisTauxTvaBp(210), "2,1");
    assert.equal(pourcentDepuisTauxTvaBp(205), "2,05");
    assert.equal(pourcentDepuisTauxTvaBp(0), "0");
    assert.equal(pourcentDepuisTauxTvaBp(-1), "");
  });

  it("le message de refus nomme Identité du cabinet et ne cite pas une section non ouverte", () => {
    const message = messageSansTauxTvaCabinet();
    assert.match(message, /taux de TVA/u);
    assert.match(message, /Identité du cabinet/u);
    for (const section of SECTIONS_REGLAGES.filter((s) => !s.disponible)) {
      assert.equal(message.includes(section.titre), false, `section non ouverte citée : ${section.titre}`);
    }
  });
});
