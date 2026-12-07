import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encoursParAnciennete } from "./encours.ts";

describe("encoursParAnciennete", () => {
  it("total = factures − encaissements, hors irrécouvrable", () => {
    const synthese = encoursParAnciennete(
      [
        {
          id: "a",
          dateEcheance: "2026-11-01",
          montantTtcCentimes: 100_000,
          encaisseCentimes: 20_000,
        },
        {
          id: "b",
          dateEcheance: "2026-10-01",
          montantTtcCentimes: 50_000,
          encaisseCentimes: 0,
          irrecouvrable: true,
        },
      ],
      "2026-12-07",
    );
    assert.equal(synthese.totalCentimes, 80_000);
  });

  it("répartit par tranches d'âge depuis l'échéance", () => {
    const synthese = encoursParAnciennete(
      [
        { id: "1", dateEcheance: "2026-11-20", montantTtcCentimes: 10_000, encaisseCentimes: 0 },
        { id: "2", dateEcheance: "2026-10-20", montantTtcCentimes: 20_000, encaisseCentimes: 0 },
        { id: "3", dateEcheance: "2026-09-20", montantTtcCentimes: 30_000, encaisseCentimes: 0 },
        { id: "4", dateEcheance: "2026-08-01", montantTtcCentimes: 40_000, encaisseCentimes: 0 },
      ],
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

  it("ignore les factures non échues dans les buckets", () => {
    const synthese = encoursParAnciennete(
      [
        {
          id: "futur",
          dateEcheance: "2027-01-15",
          montantTtcCentimes: 12_000,
          encaisseCentimes: 0,
        },
      ],
      "2026-12-07",
    );
    assert.equal(synthese.totalCentimes, 12_000);
    assert.equal(
      synthese.buckets.reduce((s, b) => s + b.montantCentimes, 0),
      0,
    );
  });
});
