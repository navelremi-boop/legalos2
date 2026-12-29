import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composantesAffichees, estInstant, instantAgenda, instantDeParis, instantPourHeureParis } from "./fuseauParis.ts";

const ILLISIBLES = [
  "",
  "30/12/2026 14 h",
  "2026-12-30 14 h",
  "2026-13-45T09:00:00Z",
  "2026-02-30T09:00:00Z",
  "2026-02-30",
  "2026-12-30T25:00:00Z",
  "demain",
];

describe("instants de l'agenda", () => {
  it("une valeur illisible n'a ni jour ni heure, et n'arrête pas l'écran", () => {
    for (const valeur of ILLISIBLES) assert.equal(composantesAffichees(valeur), null, valeur);
  });

  it("lit à l'heure de Paris un instant, et telle quelle une heure sans fuseau", () => {
    assert.deepEqual(composantesAffichees("2026-12-30T13:00:00Z"), { jour: "2026-12-30", heure: 14, minute: 0 });
    assert.deepEqual(composantesAffichees("2026-12-30T23:30:00Z"), { jour: "2026-12-31", heure: 0, minute: 30 });
    assert.deepEqual(composantesAffichees("2026-07-01T14:00:00+02:00"), { jour: "2026-07-01", heure: 14, minute: 0 });
    assert.deepEqual(composantesAffichees("2026-12-30 13:00:00+00"), { jour: "2026-12-30", heure: 14, minute: 0 });
    assert.deepEqual(composantesAffichees("2026-12-30T14:00"), { jour: "2026-12-30", heure: 14, minute: 0 });
    assert.deepEqual(composantesAffichees("2026-12-30"), { jour: "2026-12-30", heure: null, minute: null });
  });

  it("reconnaît les instants que l'instance accepte, et eux seuls", () => {
    for (const valeur of ["2026-12-30T13:00:00Z", "2026-12-30T13:00:00.000Z", "2026-12-30T14:00:00+01:00"]) {
      assert.equal(estInstant(valeur), true, valeur);
    }
    for (const valeur of [...ILLISIBLES, "2026-12-30", "2026-12-30T14:00:00", "2026-12-30T14:00Z", "2026-12-30 13:00:00Z", "1 heure avant"]) {
      assert.equal(estInstant(valeur), false, valeur);
    }
  });

  it("le poste refuse d'écrire une date illisible", () => {
    for (const valeur of ILLISIBLES) assert.throws(() => instantAgenda(valeur), /illisible/u, valeur);
    assert.equal(instantAgenda("2026-12-30T14:00"), "2026-12-30T13:00:00.000Z");
    assert.equal(instantAgenda("2026-12-30T13:00:00Z"), "2026-12-30T13:00:00Z");
  });

  it("garde l'heure de Paris autour des changements d'heure", () => {
    assert.equal(instantPourHeureParis("2026-03-28", 9, 0), "2026-03-28T08:00:00.000Z");
    assert.equal(instantDeParis("2026-03-29", "09:00"), "2026-03-29T07:00:00.000Z");
    assert.equal(instantDeParis("2026-10-24", "09:00"), "2026-10-24T07:00:00.000Z");
    assert.equal(instantDeParis("2026-10-25", "09:00"), "2026-10-25T08:00:00.000Z");
  });

  it("une année mal tapée est dite illisible, pas prise pour un changement d'heure", () => {
    assert.throws(() => instantDeParis("0226-12-30", "14:00"), /année/u);
  });

  it("refuse une heure sautée par le passage à l'heure d'été", () => {
    assert.throws(() => instantDeParis("2026-03-29", "02:30"), /n'existe pas/u);
  });
});
