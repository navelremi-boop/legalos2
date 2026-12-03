import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  corpsModificationIdentite,
  identiteDepuisJson,
  identiteVide,
  messageErreurIdentite,
  validerIdentite,
  type IdentiteLue,
} from "./identiteCabinet.ts";

const reponse = {
  denomination: "Cabinet d'essai",
  siren: "732829320",
  delai_paiement_jours: 30,
  taux_tva_bp: 2_000,
  complete: false,
  champs_manquants: [
    { champ: "iban", libelle: "IBAN" },
    { champ: "bic", libelle: "BIC" },
  ],
  revision: 4,
};

function lue(): IdentiteLue {
  const lue = identiteDepuisJson(reponse);
  assert.notEqual(lue, null);
  return lue as IdentiteLue;
}

describe("identité du cabinet côté poste", () => {
  it("lit la réponse de l'API : champs, manquants, version", () => {
    const l = lue();
    assert.equal(l.identite.denomination, "Cabinet d'essai");
    assert.equal(l.identite.siren, "732829320");
    assert.equal(l.identite.delai_paiement_jours, "30");
    assert.equal(l.identite.taux_tva_pourcent, "20");
    assert.equal(l.identite.iban, "");
    assert.deepEqual(l.manquants, ["IBAN", "BIC"]);
    assert.equal(l.complete, false);
    assert.equal(l.revision, 4);
  });

  it("refuse une réponse sans version", () => {
    assert.equal(identiteDepuisJson({ denomination: "x" }), null);
    assert.equal(identiteDepuisJson(null), null);
  });

  it("n'envoie rien quand rien ne change, et seulement les champs changés sinon", () => {
    const l = lue();
    assert.equal(corpsModificationIdentite(l, { ...l.identite, iban: "  " }, "cle"), null);
    const corps = corpsModificationIdentite(
      l,
      {
        ...l.identite,
        iban: " FR7630006000011234567890189 ",
        denomination: "",
        delai_paiement_jours: "45",
        taux_tva_pourcent: "5,5",
      },
      "cle",
    );
    assert.deepEqual(corps, {
      base_revision: 4,
      idempotence_cle: "cle",
      iban: "FR7630006000011234567890189",
      denomination: null,
      delai_paiement_jours: 45,
      taux_tva_bp: 550,
    });
  });

  it("contrôle le délai de paiement, le taux de TVA et la longueur des textes", () => {
    assert.deepEqual(validerIdentite(identiteVide()), {});
    assert.equal(validerIdentite({ ...identiteVide(), delai_paiement_jours: "0" }).delai_paiement_jours, undefined);
    for (const mauvais of ["-1", "abc", "30,5", "366"]) {
      assert.notEqual(validerIdentite({ ...identiteVide(), delai_paiement_jours: mauvais }).delai_paiement_jours, undefined, mauvais);
    }
    assert.equal(validerIdentite({ ...identiteVide(), taux_tva_pourcent: "20" }).taux_tva_pourcent, undefined);
    assert.equal(validerIdentite({ ...identiteVide(), taux_tva_pourcent: "5,5" }).taux_tva_pourcent, undefined);
    for (const mauvais of ["abc", "-1", "100,01", "20,001"]) {
      assert.notEqual(validerIdentite({ ...identiteVide(), taux_tva_pourcent: mauvais }).taux_tva_pourcent, undefined, mauvais);
    }
    assert.notEqual(validerIdentite({ ...identiteVide(), mentions_paiement: "x".repeat(501) }).mentions_paiement, undefined);
  });

  it("garde le message de l'API, sinon un texte par code", () => {
    assert.equal(messageErreurIdentite(400, { message: "Le SIREN est invalide." }), "Le SIREN est invalide.");
    assert.match(messageErreurIdentite(403, null), /administrateurs/);
    assert.match(messageErreurIdentite(409, null), /entretemps/);
    assert.match(messageErreurIdentite(0, null), /injoignable/);
  });
});
