import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { choixElements, lignesIntercalaire, titreFacture, type ElementDossier, type LienIntercalaire } from "./elementsChrono.ts";

const BAIL: ElementDossier = { type: "piece", id: "bail", titre: "Bail commercial.pdf", jour: "2026-11-02" };
const CONVOCATION: ElementDossier = { type: "mail", id: "convocation", titre: "Convocation à l'état des lieux", jour: "2026-11-05" };
const PROVISION: ElementDossier = { type: "facture", id: "provision", titre: "Facture en brouillon, provision", jour: null };
const ELEMENTS = [BAIL, CONVOCATION, PROVISION];
const lien = (type_element: string, element_id: string): LienIntercalaire => ({ id: `lien-${element_id}`, intercalaire_id: "annexes", type_element, element_id });

describe("éléments d'un intercalaire", () => {
  it("donne à chaque lien son élément, et dit lequel n'existe plus", () => {
    const lignes = lignesIntercalaire([lien("piece", "bail"), lien("piece", "disparue"), lien("note", "bail")], ELEMENTS);
    assert.deepEqual(lignes.map((ligne) => ligne.element?.titre ?? null), ["Bail commercial.pdf", null, null]);
  });

  it("montre une audience déjà rattachée, sans la proposer", () => {
    const audience: ElementDossier = { type: "audience", id: "plaidoirie", titre: "Plaidoirie", jour: "2026-12-30" };
    assert.equal(lignesIntercalaire([lien("audience", "plaidoirie")], [...ELEMENTS, audience])[0]?.element?.titre, "Plaidoirie");
    assert.equal(choixElements([...ELEMENTS, audience], [], "").length, ELEMENTS.length);
  });

  it("propose tout le dossier, du plus récent au plus ancien, et marque ce qui est déjà là", () => {
    assert.deepEqual(
      choixElements(ELEMENTS, [lien("piece", "bail")], "").map(({ id, dejaPresent }) => [id, dejaPresent]),
      [["provision", false], ["convocation", false], ["bail", true]],
    );
  });

  it("cherche sans tenir compte de la casse ni des accents", () => {
    assert.deepEqual(choixElements(ELEMENTS, [], " ETAT ").map(({ id }) => id), ["convocation"]);
  });

  it("nomme une facture par son numéro et son objet, jamais par son identifiant", () => {
    assert.equal(titreFacture({ numero: "2026-0012", type: "facture", objet: "Provision" }), "Facture 2026-0012, Provision");
    assert.equal(titreFacture({ numero: null, type: "facture", objet: null }), "Facture en brouillon");
    assert.equal(titreFacture({ numero: "2026-0013", type: "avoir", objet: "" }), "Avoir 2026-0013");
  });
});
