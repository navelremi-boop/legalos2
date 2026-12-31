import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { libelleStatutFacture, phrasesPlateforme, type EtatPlateforme } from "./factureAffichage.ts";
import { resteDuCentimes } from "./resteDu.ts";

const FACTURE = { type: "facture", imputeCentimes: 0, annuleCentimes: 0, irrecouvrable: false };

describe("libelleStatutFacture", () => {
  it("brouillon sans numéro", () => {
    assert.equal(
      libelleStatutFacture({
        ...FACTURE,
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
        ...FACTURE,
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
        ...FACTURE,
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
        ...FACTURE,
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
        ...FACTURE,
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
        ...FACTURE,
        statut: "validee",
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
        ...FACTURE,
        statut: "validee",
        montantTtcCentimes: 120_000,
        encaisseCentimes: 20_000,
      }),
      100_000,
    );
  });

  it("zéro sur brouillon", () => {
    assert.equal(
      resteDuCentimes({
        ...FACTURE,
        statut: "brouillon",
        montantTtcCentimes: 120_000,
        encaisseCentimes: 0,
      }),
      0,
    );
  });
});

describe("phrasesPlateforme", () => {
  const etat = (valeurs: Partial<EtatPlateforme>) =>
    phrasesPlateforme({
      statut: "validee",
      statutPa: null,
      statutPaMotif: null,
      statutPaLe: null,
      reglementRefuse: null,
      ...valeurs,
    });

  it("dit ce que la plateforme a répondu, jamais plus", () => {
    // 23 h 30 UTC le 30 : le 31 à Paris.
    const statutPaLe = "2026-12-30 23:30:00.123+00";
    assert.deepEqual(etat({}), ["Plateforme agréée : aucun dépôt demandé."]);
    assert.deepEqual(etat({ statutPa: "a_deposer", statutPaLe }), [
      "Plateforme agréée : envoi en attente, retenté automatiquement.",
    ]);
    assert.deepEqual(etat({ statutPa: "deposee", statutPaLe }), [
      "Plateforme agréée : reçue le 31 décembre 2026, aucun avis de sa part.",
    ]);
    assert.deepEqual(etat({ statutPa: "deposee" }), ["Plateforme agréée : reçue, aucun avis de sa part."]);
    assert.deepEqual(etat({ statutPa: "acceptee", statutPaLe }), ["Plateforme agréée : acceptée le 31 décembre 2026."]);
    assert.deepEqual(etat({ statutPa: "rejetee", statutPaLe, statutPaMotif: "SIREN inconnu" }), [
      "Plateforme agréée : rejetée le 31 décembre 2026. Motif : SIREN inconnu",
    ]);
    assert.deepEqual(etat({ statutPa: "rejetee" }), ["Plateforme agréée : rejetée. Motif : non communiqué"]);
    assert.deepEqual(etat({ statut: "brouillon" }), []);
  });

  it("ajoute le règlement refusé à l'état de la facture", () => {
    assert.deepEqual(etat({ statutPa: "acceptee", reglementRefuse: "date illisible" }), [
      "Plateforme agréée : acceptée.",
      "Plateforme agréée : un règlement enregistré ici y a été refusé. Motif : date illisible",
    ]);
  });
});
