import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { libelleStatutFacture, resteDuCentimes } from "./factureAffichage.ts";

describe("libelleStatutFacture", () => {
  it("brouillon sans numéro", () => {
    assert.equal(
      libelleStatutFacture({
        statut: "brouillon",
        numero: null,
        montantTtcCentimes: 120_000,
        encaisseCentimes: 0,
      }),
      "Brouillon",
    );
  });

  it("encaissée quand le TTC est couvert", () => {
    assert.equal(
      libelleStatutFacture({
        statut: "validee",
        numero: "2026-0142",
        montantTtcCentimes: 120_000,
        encaisseCentimes: 120_000,
      }),
      "Encaissée",
    );
  });

  it("payée en partie", () => {
    assert.equal(
      libelleStatutFacture({
        statut: "validee",
        numero: "2026-0142",
        montantTtcCentimes: 120_000,
        encaisseCentimes: 40_000,
      }),
      "Payée en partie",
    );
  });

  it("à encaisser", () => {
    assert.equal(
      libelleStatutFacture({
        statut: "validee",
        numero: "2026-0142",
        montantTtcCentimes: 120_000,
        encaisseCentimes: 0,
      }),
      "À encaisser",
    );
  });

  it("irrécouvrable hors encours", () => {
    assert.equal(
      libelleStatutFacture({
        statut: "validee",
        numero: "2026-0142",
        montantTtcCentimes: 120_000,
        encaisseCentimes: 0,
        irrecouvrable: true,
      }),
      "Irrécouvrable",
    );
    assert.equal(
      resteDuCentimes({
        statut: "validee",
        numero: "2026-0142",
        montantTtcCentimes: 120_000,
        encaisseCentimes: 0,
        irrecouvrable: true,
      }),
      0,
    );
  });
});

describe("resteDuCentimes", () => {
  it("reste positif hors brouillon", () => {
    assert.equal(
      resteDuCentimes({
        statut: "validee",
        numero: "2026-0142",
        montantTtcCentimes: 120_000,
        encaisseCentimes: 20_000,
      }),
      100_000,
    );
  });

  it("zéro sur brouillon", () => {
    assert.equal(
      resteDuCentimes({
        statut: "brouillon",
        numero: null,
        montantTtcCentimes: 120_000,
        encaisseCentimes: 0,
      }),
      0,
    );
  });
});
