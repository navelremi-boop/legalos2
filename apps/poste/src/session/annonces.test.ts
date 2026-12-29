import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { annoncerEchec, creerAnnonces } from "./annonces.ts";

describe("comptes rendus de retour", () => {
  it("reste jusqu'à ce qu'on le ferme, sans se répéter", () => {
    const annonces = creerAnnonces();
    let rappels = 0;
    annonces.abonner(() => {
      rappels += 1;
    });
    annonces.ajouter("3 fichiers en attente.");
    annonces.ajouter("3 fichiers en attente.");
    annonces.ajouter("Mail pas envoyé.");
    assert.equal(rappels, 2);
    const [premiere] = annonces.lire();
    annonces.fermer(premiere?.cle ?? -1);
    assert.deepEqual(
      annonces.lire().map((a) => a.texte),
      ["Mail pas envoyé."],
    );
  });

  it("annonce l'échec d'une écriture, et se tait quand elle réussit", async () => {
    const annonces = creerAnnonces();
    annoncerEchec(Promise.resolve(), "Perdu.", annonces);
    annoncerEchec(Promise.reject(new Error("disk I/O error")), "L'intercalaire n'a pas pu être renommé.", annonces);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(
      annonces.lire().map((a) => a.texte),
      ["L'intercalaire n'a pas pu être renommé."],
    );
  });
});
