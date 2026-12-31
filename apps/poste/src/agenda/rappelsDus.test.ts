import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CalculRange } from "@/delais/echeanceCalculee";
import { cleRappel, corpsRappel, rappelsDus } from "./rappelsDus.ts";

const SANS_CALCUL: CalculRange = {
  debut: "",
  origine_calcul: null,
  jours_calcul: null,
  mois_calcul: null,
  annees_calcul: null,
  augmentation_mois: null,
  debut_manuel: null,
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
    const corps = corpsRappel({ ...SANS_CALCUL, type_element: "rendez_vous", debut: "2026-12-30T13:00:00Z" }, MAINTENANT);
    assert.equal(corps.replaceAll(/[\u00a0\u202f]/gu, " "), "Rendez-vous, mercredi 30 décembre, 14 h 00");
  });

  it("la notification prévient quand la date ne suit pas son calcul", () => {
    const echeance = { ...SANS_CALCUL, type_element: "echeance", origine_calcul: "2026-12-01", mois_calcul: 1, augmentation_mois: 0 };
    assert.doesNotMatch(corpsRappel({ ...echeance, debut: "2027-01-04T08:00:00Z" }, MAINTENANT), /à vérifier/u);
    assert.match(corpsRappel({ ...echeance, debut: "2027-01-18T08:00:00Z" }, MAINTENANT), /à vérifier/u);
  });

  it("un rappel illisible ne sonne pas", () => {
    assert.equal(dus("1 heure avant"), false);
  });
});
