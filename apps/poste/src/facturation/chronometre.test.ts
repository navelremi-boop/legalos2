import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { basculerPause, demarrerChrono } from "./chronoTemps.ts";
import { creerChronometre } from "./chronometre.ts";

describe("chronomètre du poste", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setInterval"] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it("continue sans aucun écran abonné : le verrou démonte la coque, pas le chronomètre", () => {
    const chronometre = creerChronometre();
    let rappels = 0;
    const desabonner = chronometre.abonner(() => {
      rappels += 1;
    });
    chronometre.modifier(demarrerChrono("dossier-1"));
    mock.timers.tick(3_000);
    assert.equal(chronometre.lire().secondes, 3);
    assert.equal(rappels, 4);
    desabonner();
    mock.timers.tick(5_000);
    assert.deepEqual(chronometre.lire(), { phase: "en-cours", secondes: 8, dossierId: "dossier-1", libelle: "" });
    assert.equal(rappels, 4);
  });

  it("la pause arrête le compte, la reprise le poursuit sans le doubler", () => {
    const chronometre = creerChronometre();
    chronometre.modifier(demarrerChrono("d"));
    mock.timers.tick(2_000);
    chronometre.modifier(basculerPause(chronometre.lire()));
    mock.timers.tick(10_000);
    assert.equal(chronometre.lire().secondes, 2);
    chronometre.modifier(basculerPause(chronometre.lire()));
    mock.timers.tick(2_000);
    assert.equal(chronometre.lire().secondes, 4);
  });

  it("la fermeture de la session le remet à zéro, dossier compris, et il ne repart pas", () => {
    const chronometre = creerChronometre();
    chronometre.modifier(demarrerChrono("dossier-1"));
    mock.timers.tick(2_000);
    assert.equal(chronometre.remettreAZero(), 2, "le temps perdu est rendu, pour être annoncé");
    mock.timers.tick(5_000);
    assert.deepEqual(chronometre.lire(), { phase: "arrete", secondes: 0, dossierId: null, libelle: "" });
    assert.equal(chronometre.remettreAZero(), 0);
  });
});
