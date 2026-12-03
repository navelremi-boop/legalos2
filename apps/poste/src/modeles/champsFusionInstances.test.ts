import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { champsFicheVides, type ContactListe } from "../contacts/listeContacts.ts";
import {
  champsInstancesFusion,
  designationAdministration,
} from "./champsFusionInstances.ts";

function org(partiel: Partial<ContactListe> & Pick<ContactListe, "id" | "nom">): ContactListe {
  return {
    siren: null,
    numeroTva: null,
    typeClient: "professionnel",
    professionReglementee: false,
    ...champsFicheVides(),
    nature: "morale",
    natureAnnuaire: "organisme",
    ...partiel,
  };
}

describe("champsInstancesFusion", () => {
  const ca = org({
    id: "ca",
    nom: "Cour d'appel de Lyon",
    organismeGenre: "juridiction",
    adresseNormalisee: "1 rue du Palais de Justice, 69005 Lyon",
  });
  const tj = org({
    id: "tj",
    nom: "Tribunal judiciaire de Lyon",
    organismeGenre: "juridiction",
    adresseNormalisee: "67 rue Servient, 69003 Lyon",
  });

  it("prend la dernière instance et la précédente", () => {
    const champs = champsInstancesFusion({
      contacts: [ca, tj],
      instances: [
        {
          ordre: 1,
          degre: "premiere_instance",
          juridictionContactId: "tj",
          chambre: "4e chambre civile",
          numeroRg: "23/06118",
          dateDecision: "2026-06-12",
          natureDecision: "jugement",
        },
        {
          ordre: 2,
          degre: "appel",
          juridictionContactId: "ca",
          chambre: "1re chambre civile",
          numeroRg: "26/04417",
          dateDecision: null,
          natureDecision: null,
        },
      ],
    });
    assert.equal(champs.juridiction_nom, "Cour d'appel de Lyon");
    assert.equal(champs.juridiction_adresse, "1 rue du Palais de Justice, 69005 Lyon");
    assert.equal(champs.chambre, "1re chambre civile");
    assert.equal(champs.rg, "26/04417");
    assert.equal(champs.instance_precedente_nom, "Tribunal judiciaire de Lyon");
    assert.equal(champs.instance_precedente_rg, "23/06118");
    assert.equal(champs.instance_precedente_decision, "jugement du 2026-06-12");
  });

  it("désignation administration proposée vs validée", () => {
    const proposee = org({
      id: "sie",
      nom: "SIE Lyon 1",
      organismeGenre: "administration",
      designationProposee: "Le comptable public…",
      designationEtat: "proposee",
    });
    const validee = { ...proposee, designationEtat: "validee" as const };
    assert.equal(designationAdministration(proposee), "");
    assert.equal(designationAdministration(validee), "Le comptable public…");
  });
});
