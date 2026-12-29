import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleRappel, corpsRappel, rappelsDus } from "./rappelsDus.ts";

const MAINTENANT = new Date("2026-12-29T10:00:00Z");
const A_VENIR = "2026-12-30T10:00:00Z";
const dus = (rappel_le: string, emis: [string, string][] = [], debut = A_VENIR) =>
  rappelsDus([{ id: "a", debut, rappel_le }], new Map(emis), MAINTENANT).length === 1;

describe("rappels à signaler", () => {
  it("un rappel échu sonne une fois, un rappel à venir attend", () => {
    assert.equal(dus("2026-12-29T09:00:00Z"), true);
    assert.equal(dus("2026-12-29T11:30:00+01:00"), false);
    assert.equal(dus("2026-12-29T10:30:00+01:00"), true);
    assert.equal(dus("2026-12-29T09:00:00Z", [[cleRappel("a", "2026-12-29T09:00:00.000Z"), "2026-12-29T09:00:01Z"]]), false);
  });

  it("un élément déplacé après son rappel sonne à son nouvel instant", () => {
    assert.equal(dus("2026-12-29T09:30:00Z", [[cleRappel("a", "2026-12-20T09:00:00Z"), "2026-12-20T09:00:01Z"]]), true);
  });

  it("un rappel émis avant ce suivi ne sonne pas de nouveau, sauf s'il a été déplacé après", () => {
    assert.equal(dus("2026-12-20T09:00:00Z", [["a", "2026-12-20T09:00:01.000Z"]]), false);
    assert.equal(dus("2026-12-29T09:00:00Z", [["a", "2026-12-20T09:00:01.000Z"]]), true);
  });

  it("un vieux rappel ne sonne que si l'élément est encore à venir", () => {
    assert.equal(dus("2026-12-20T09:00:00Z"), true);
    assert.equal(dus("2026-12-20T09:00:00Z", [], "2026-12-20T10:00:00Z"), false);
    assert.equal(dus("2026-12-28T10:00:00Z", [], "2026-12-28T11:00:00Z"), true);
    assert.equal(dus("2026-12-28T09:59:59Z", [], "2026-12-28T11:00:00Z"), false);
    assert.equal(dus("2026-12-20T09:00:00Z", [], "illisible"), false);
  });

  it("la notification dit le type et la date en clair", () => {
    const corps = corpsRappel({ type_element: "rendez_vous", origine_calcul: null, debut: "2026-12-30T13:00:00Z" }, MAINTENANT);
    assert.equal(corps.replaceAll(/[\u00a0\u202f]/gu, " "), "Rendez-vous, mercredi 30 décembre, 14 h 00");
  });

  it("un rappel illisible ne sonne pas", () => {
    assert.equal(dus("1 heure avant"), false);
  });
});
