import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sectionsVisibles } from "./sectionsReglages.ts";

describe("sections des réglages", () => {
  it("n'affiche pas une section dont la fonction n'existe pas encore", () => {
    const titres = sectionsVisibles().map((section) => section.titre);
    for (const absent of [
      "Collaborateurs et droits",
      "Taux et facturation",
      "Postes et sécurité",
    ]) {
      assert.equal(titres.includes(absent), false, absent);
    }
  });

  it("affiche les sections déjà livrées", () => {
    const ids = sectionsVisibles().map((section) => section.id);
    for (const present of [
      "cabinet",
      "identite-cabinet",
      "referentiel",
      "utilisateurs",
      "messagerie",
      "apparence",
      "reference",
      "modeles",
      "modeles-arborescence",
      "qualites",
    ]) {
      assert.equal(ids.includes(present), true, present);
    }
  });

  it("masque Utilisateurs et l'identité du cabinet à un collaborateur, les affiche à un administrateur ou tant que le rôle est inconnu", () => {
    const ids = (administrateur: boolean | null) => sectionsVisibles(administrateur).map((section) => section.id);
    for (const reservee of ["utilisateurs", "identite-cabinet", "referentiel", "modeles-arborescence"]) {
      assert.equal(ids(false).includes(reservee), false, reservee);
      assert.equal(ids(true).includes(reservee), true, reservee);
      assert.equal(ids(null).includes(reservee), true, reservee);
    }
    assert.equal(ids(false).includes("cabinet"), true);
  });
});
