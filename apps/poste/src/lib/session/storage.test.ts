import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  loadCabinetId,
  loadInstanceUrl,
  loadLastInstanceUrl,
  oublierJetonAcces,
  purgerAnciennesCles,
  saveAccessToken,
  saveAccountEmail,
  saveInstanceUrl,
} from "./storage.ts";
import { installerStockageFictif } from "../../__tests__/tauri.ts";
import { definirCompte, utilisateurCourant } from "./utilisateurCourant.ts";

const COMPTE = {
  instance: "https://instance.example",
  cabinetId: "0195a000-1111-7222-8333-444444444444",
  utilisateurId: "0195a000-aaaa-7bbb-8ccc-dddddddddddd",
};

describe("ce que l'interface garde de la session", () => {
  let valeurs = new Map<string, string>();

  beforeEach(() => {
    valeurs = installerStockageFictif();
    definirCompte(null);
    oublierJetonAcces();
  });

  it("l'utilisateur, le cabinet et l'adresse viennent de l'état rendu par le Rust, sans jeton d'accès", () => {
    definirCompte(COMPTE);
    assert.equal(utilisateurCourant(), COMPTE.utilisateurId);
    assert.equal(loadCabinetId(), COMPTE.cabinetId);
    assert.equal(loadInstanceUrl(), COMPTE.instance);
  });

  it("essai négatif : sans session, un jeton en mémoire ne donne pas d'utilisateur", () => {
    const charge = Buffer.from(JSON.stringify({ sub: COMPTE.utilisateurId })).toString("base64url");
    saveAccessToken(`e30.${charge}.sig`);
    assert.equal(utilisateurCourant(), null);
    assert.equal(loadInstanceUrl(), null);
  });

  it("essai négatif : l'adresse du stockage préremplit le formulaire, elle ne sert jamais aux appels", () => {
    definirCompte(COMPTE);
    saveInstanceUrl("https://ailleurs.example");
    assert.equal(loadLastInstanceUrl(), "https://ailleurs.example");
    assert.equal(loadInstanceUrl(), COMPTE.instance);
  });

  it("seuls l'adresse et l'e-mail sont écrits dans le stockage du navigateur", () => {
    definirCompte(COMPTE);
    saveAccessToken("e30.e30.sig");
    saveInstanceUrl(COMPTE.instance);
    saveAccountEmail("alice@cabinet.example");
    assert.deepEqual([...valeurs.keys()].sort(), ["legalos.account_email", "legalos.instance_url"]);
  });

  it("les clés des anciennes versions sont supprimées, les autres restent", () => {
    for (const cle of [
      "legalos.access_token",
      "legalos.refresh_token",
      "legalos.cabinet_id",
      "legalos.situation",
      "legalos.initial_sync_done",
    ]) {
      valeurs.set(cle, "x");
    }
    valeurs.set("legalos.fusion.attente", "[]");
    purgerAnciennesCles();
    assert.deepEqual([...valeurs.keys()], ["legalos.fusion.attente"]);
  });
});
