import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { estUrgent, joursOuvresRestants } from "./joursOuvres.ts";

describe("jours ouvrés restants", () => {
  it("compte les jours ouvrés après aujourd'hui, jour de l'échéance compris", () => {
    // Mardi 6 octobre 2026.
    assert.equal(joursOuvresRestants("2026-10-06", "2026-10-06"), 0);
    assert.equal(joursOuvresRestants("2026-10-06", "2026-10-07"), 1);
    assert.equal(joursOuvresRestants("2026-10-06", "2026-10-09"), 3);
    assert.equal(joursOuvresRestants("2026-10-06", "2026-10-12"), 4);
  });

  it("ne compte ni les fins de semaine ni les fériés", () => {
    // Vendredi : samedi, dimanche, puis lundi.
    assert.equal(joursOuvresRestants("2026-10-09", "2026-10-11"), 0);
    assert.equal(joursOuvresRestants("2026-10-09", "2026-10-12"), 1);
    // Jeudi 24 décembre 2026 : Noël un vendredi, puis la fin de semaine.
    assert.equal(joursOuvresRestants("2026-12-24", "2026-12-28"), 1);
    // Vendredi 3 avril 2026 : lundi de Pâques férié.
    assert.equal(joursOuvresRestants("2026-04-03", "2026-04-07"), 1);
  });

  it("est négatif pour une échéance dépassée, même d'un seul jour non ouvré", () => {
    assert.equal(joursOuvresRestants("2026-10-12", "2026-10-09"), -1);
    assert.equal(joursOuvresRestants("2026-10-11", "2026-10-10"), -1);
    assert.equal(joursOuvresRestants("2026-10-16", "2026-10-12"), -4);
  });

  it("l'urgence commence à deux jours ouvrés, quel que soit le nombre de jours civils", () => {
    // Mardi 29 décembre 2026 : jeudi 31 est le deuxième jour ouvré, lundi 4 janvier le troisième.
    assert.equal(estUrgent("2026-12-29", "2026-12-31"), true);
    assert.equal(estUrgent("2026-12-29", "2027-01-04"), false);
    // Jeudi 31 décembre : mardi 5 janvier est à cinq jours civils, mais à deux jours ouvrés.
    assert.equal(estUrgent("2026-12-31", "2027-01-05"), true);
    assert.equal(estUrgent("2026-12-31", "2027-01-06"), false);
    assert.equal(estUrgent("2026-12-29", "2026-12-29"), true);
    assert.equal(estUrgent("2026-12-29", "2020-01-01"), true);
    assert.equal(estUrgent("2026-12-29", "9999-12-31"), false);
  });
});
