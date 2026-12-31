import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encoursParAnciennete, type FactureEncours } from "./encours.ts";

const DUE = { type: "facture", statut: "validee", imputeCentimes: 0, annuleCentimes: 0, irrecouvrable: false };
const dues = (factures: (Omit<FactureEncours, keyof typeof DUE> & Partial<FactureEncours>)[]): FactureEncours[] =>
  factures.map((facture) => ({ ...DUE, ...facture }));

describe("encoursParAnciennete", () => {
  it("total = factures − encaissements, hors irrécouvrable", () => {
    const synthese = encoursParAnciennete(
      dues([
        {
          id: "a",
          dateEmission: "2026-11-01",
          montantTtcCentimes: 100_000,
          encaisseCentimes: 20_000,
          clientNom: "Martin",
        },
        {
          id: "b",
          dateEmission: "2026-10-01",
          montantTtcCentimes: 50_000,
          encaisseCentimes: 0,
          irrecouvrable: true,
          clientNom: "Martin",
        },
      ]),
      "2026-12-07",
    );
    assert.equal(synthese.totalCentimes, 80_000);
    assert.deepEqual(synthese.parClient, [
      { clientNom: "Martin", montantCentimes: 80_000, nombre: 1 },
    ]);
  });

  it("répartit par tranches d'âge depuis l'émission", () => {
    const synthese = encoursParAnciennete(
      dues([
        { id: "1", dateEmission: "2026-11-20", montantTtcCentimes: 10_000, encaisseCentimes: 0 },
        { id: "2", dateEmission: "2026-10-20", montantTtcCentimes: 20_000, encaisseCentimes: 0 },
        { id: "3", dateEmission: "2026-09-20", montantTtcCentimes: 30_000, encaisseCentimes: 0 },
        { id: "4", dateEmission: "2026-08-01", montantTtcCentimes: 40_000, encaisseCentimes: 0 },
      ]),
      "2026-12-07",
    );
    assert.equal(synthese.totalCentimes, 100_000);
    assert.deepEqual(
      synthese.buckets.map((b) => [b.tranche, b.montantCentimes, b.nombre]),
      [
        ["0-30", 10_000, 1],
        ["31-60", 20_000, 1],
        ["61-90", 30_000, 1],
        ["90+", 40_000, 1],
      ],
    );
  });

  it("ignore les factures sans émission dans les buckets ; ventile par client", () => {
    const synthese = encoursParAnciennete(
      dues([
        {
          id: "sans",
          dateEmission: null,
          montantTtcCentimes: 12_000,
          encaisseCentimes: 0,
          clientNom: "Bernard",
        },
        {
          id: "autre",
          dateEmission: "2026-12-01",
          montantTtcCentimes: 5_000,
          encaisseCentimes: 0,
          clientNom: "Martin",
        },
      ]),
      "2026-12-07",
    );
    assert.equal(synthese.totalCentimes, 17_000);
    assert.equal(
      synthese.buckets.reduce((s, b) => s + b.montantCentimes, 0),
      5_000,
    );
    assert.deepEqual(
      synthese.parClient.map((c) => [c.clientNom, c.montantCentimes, c.nombre]),
      [
        ["Bernard", 12_000, 1],
        ["Martin", 5_000, 1],
      ],
    );
  });
});
