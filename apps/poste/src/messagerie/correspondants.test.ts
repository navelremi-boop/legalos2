import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adressesDuContact, correspondantsDuDossier, type AdresseContact, type IntervenantDossier } from "./correspondants.ts";

const intervenant = (id: string, codeQualite: string, nom: string, rattacheA: string | null = null, prenoms: string | null = null): IntervenantDossier => ({
  id,
  contactId: `contact-${id}`,
  codeQualite,
  libelleQualite: codeQualite.replace("_", " "),
  prenoms,
  nom,
  accord: null,
  rattacheA,
});
const adresse = (id: string, valeur: string, principale = true): AdresseContact => ({ contactId: `contact-${id}`, valeur, principale });

describe("à qui écrire depuis un dossier", () => {
  it("propose le client et le confrère adverse, ni l'adversaire ni l'avocat de notre client", () => {
    const lignes = [
      intervenant("client", "client", "SAS Vasseur"),
      intervenant("adverse", "adversaire", "SARL Dupuis"),
      intervenant("confrere", "avocat", "Perrin", "adverse", "Anne"),
      intervenant("postulant", "avocat_postulant", "Garnier", "client"),
    ];
    const adresses = [
      adresse("client", "vasseur@example.com"),
      adresse("adverse", "dupuis@example.com"),
      adresse("confrere", "perrin@example.com"),
      adresse("postulant", "garnier@example.com"),
    ];
    assert.deepEqual(
      correspondantsDuDossier([], lignes, adresses).map((c) => [c.libelle, c.destinataire?.adresse]),
      [
        ["SAS Vasseur, client", "vasseur@example.com"],
        ["Me Anne Perrin, avocat de SARL Dupuis", "perrin@example.com"],
      ],
    );
  });

  it("dit qu'une adresse manque au lieu de taire la personne", () => {
    const [client, confrere] = correspondantsDuDossier(
      [
        { role: "client", nom: "Mme Moreau", contactId: null },
        { role: "confrere", nom: "Me Lucas Garnier", contactId: "contact-garnier" },
        { role: "adversaire", nom: "M. Moreau", contactId: null },
      ],
      [],
      [{ contactId: "contact-garnier", valeur: "pas une adresse", principale: true }],
    );
    assert.equal(client?.libelle, "Mme Moreau, client");
    assert.equal(client?.destinataire, null);
    assert.equal(confrere?.destinataire, null);
  });

  it("ne propose qu'une fois une personne à la fois partie et intervenante", () => {
    const lignes = [intervenant("client", "client", "SAS Vasseur")];
    const parties = [{ role: "client", nom: "SAS Vasseur", contactId: "contact-client" }];
    assert.equal(correspondantsDuDossier(parties, lignes, []).length, 1);
  });

  it("met l'adresse principale d'abord, puis les autres", () => {
    const adresses = [adresse("x", "factures@example.com", false), adresse("x", "etude@example.com"), adresse("y", "autre@example.com")];
    assert.deepEqual(
      adressesDuContact("contact-x", "Étude", adresses).map((d) => d.adresse),
      ["etude@example.com", "factures@example.com"],
    );
  });
});
