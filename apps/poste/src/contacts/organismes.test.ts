import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  champsFicheVides,
  correspondFiltre,
  compteursFiltres,
  estOrganisme,
  libelleRessort,
  sousTitreAnnuaire,
  type ContactListe,
} from "./listeContacts.ts";

function contact(partiel: Partial<ContactListe> & Pick<ContactListe, "id" | "nature" | "nom">): ContactListe {
  return {
    natureAnnuaire: partiel.natureAnnuaire ?? partiel.nature,
    siren: null,
    numeroTva: null,
    typeClient: "professionnel",
    professionReglementee: false,
    ...champsFicheVides(),
    ...partiel,
  };
}

describe("filtre organismes", () => {
  const tj = contact({
    id: "1",
    nature: "morale",
    natureAnnuaire: "organisme",
    organismeGenre: "juridiction",
    nom: "Tribunal judiciaire de Lyon",
  });
  const pm = contact({ id: "2", nature: "morale", nom: "SAS Exemple" });
  const pp = contact({ id: "3", nature: "physique", nom: "Dupont" });

  it("filtre Juridictions et administrations", () => {
    assert.equal(correspondFiltre(tj, "organismes"), true);
    assert.equal(correspondFiltre(pm, "organismes"), false);
    assert.equal(correspondFiltre(pp, "personnes"), true);
    assert.equal(correspondFiltre(tj, "personnes"), false);
    assert.equal(correspondFiltre(tj, "societes"), false);
  });

  it("compte et sous-titre", () => {
    const tous = [tj, pm, pp];
    assert.equal(compteursFiltres(tous).organismes, 1);
    assert.equal(compteursFiltres(tous).societes, 1);
    assert.equal(estOrganisme(tj), true);
    assert.match(sousTitreAnnuaire(tous), /2 contacts/);
    assert.match(sousTitreAnnuaire(tous), /1 juridiction/);
  });

  it("libellé du ressort", () => {
    assert.equal(libelleRessort([]), null);
    assert.equal(libelleRessort(["69383"]), "1 commune");
    assert.equal(libelleRessort(["a", "b", "c"]), "3 communes");
  });

  it("natureAnnuaire survit à champsFicheVides si posé après le spread", () => {
    const efface = {
      nature: "morale" as const,
      natureAnnuaire: "organisme" as const,
      ...champsFicheVides(),
    };
    assert.equal(estOrganisme(efface), false);
    const conserve = {
      nature: "morale" as const,
      ...champsFicheVides(),
      natureAnnuaire: "organisme" as const,
    };
    assert.equal(estOrganisme(conserve), true);
  });
});
