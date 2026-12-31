import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  factureCorrespondFiltre,
  factureCorrespondRecherche,
  synthetiserTableauDeBord,
  type FactureTableau,
} from "./tableauDeBord.ts";

const periode = { debut: "2026-09-01", fin: "2026-09-30" };

function f(partial: Partial<FactureTableau> & { id: string }): FactureTableau {
  return {
    dateEmission: "2026-09-15",
    montantTtcCentimes: 12_000,
    montantHtCentimes: 10_000,
    encaisseCentimes: 0,
    imputeCentimes: 0,
    annuleCentimes: 0,
    irrecouvrable: false,
    type: "facture",
    statut: "validee",
    dossierId: "d1",
    clientNom: "Martin",
    ...partial,
  };
}

describe("synthetiserTableauDeBord", () => {
  it("facture HT et encaissé sur la période ; avoirs déduits", () => {
    const synthese = synthetiserTableauDeBord(
      [
        f({ id: "1", montantHtCentimes: 10_000, encaisseCentimes: 3_000 }),
        f({ id: "2", type: "avoir", montantHtCentimes: 2_000, montantTtcCentimes: 2_400 }),
        f({ id: "3", dateEmission: "2026-08-01", montantHtCentimes: 50_000 }),
      ],
      [],
      periode,
      "2026-10-05",
    );
    assert.equal(synthese.factureHtCentimes, 8_000);
    assert.equal(synthese.nombreFacturesHorsAvoirs, 1);
    assert.equal(synthese.encaisseCentimes, 3_000);
  });

  it("encours à ce jour depuis l'émission + par client", () => {
    const synthese = synthetiserTableauDeBord(
      [
        f({
          id: "a",
          dateEmission: "2026-09-20",
          montantTtcCentimes: 10_000,
          encaisseCentimes: 0,
          clientNom: "A",
        }),
        f({
          id: "b",
          dateEmission: "2026-07-01",
          montantTtcCentimes: 20_000,
          encaisseCentimes: 5_000,
          clientNom: "B",
        }),
      ],
      [],
      periode,
      "2026-10-05",
    );
    assert.equal(synthese.encours.totalCentimes, 25_000);
    assert.equal(synthese.encours.parClient.length, 2);
  });

  it("diligences non facturées : minutes et valeur", () => {
    const synthese = synthetiserTableauDeBord(
      [],
      [
        {
          dossierId: "d1",
          minutes: 120,
          htCentimes: 56_000,
          etat: "libre",
          facturable: true,
        },
        {
          dossierId: "d1",
          minutes: 0,
          htCentimes: 3_000,
          etat: "libre",
          facturable: true,
        },
      ],
      periode,
      "2026-10-05",
    );
    assert.equal(synthese.diligences.minutesTemps, 120);
    assert.equal(synthese.diligences.valeurHtCentimes, 59_000);
    assert.equal(synthese.diligences.nombreDossiers, 1);
  });
});

describe("filtres et recherche Factures", () => {
  it("en-retard et avoirs", () => {
    assert.equal(
      factureCorrespondFiltre(
        {
          ...f({ id: "x" }),
          type: "facture",
          statut: "validee",
          dateEcheance: "2026-09-01",
          montantTtcCentimes: 100,
          encaisseCentimes: 0,
        },
        "en-retard",
        "2026-10-05",
      ),
      true,
    );
    assert.equal(
      factureCorrespondFiltre(
        {
          ...f({ id: "x" }),
          type: "avoir",
          statut: "validee",
          dateEcheance: null,
          montantTtcCentimes: -100,
          encaisseCentimes: 0,
        },
        "avoirs",
        "2026-10-05",
      ),
      true,
    );
  });

  it("recherche numéro / client", () => {
    assert.equal(
      factureCorrespondRecherche(
        {
          numero: "2026-0142",
          clientNom: "SCI Les Tilleuls",
          dossierNom: "Bail",
          dossierReference: "2026-042",
          objet: "Provision",
        },
        "tilleuls",
      ),
      true,
    );
    assert.equal(
      factureCorrespondRecherche(
        {
          numero: "2026-0142",
          clientNom: "SCI",
          dossierNom: null,
          dossierReference: null,
          objet: null,
        },
        "xyz",
      ),
      false,
    );
  });
});
