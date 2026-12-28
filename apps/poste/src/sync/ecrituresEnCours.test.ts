import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  attendreOperations,
  avantFermeture,
  operationsEnCours,
  suivreOperation,
  viderEcritures,
} from "./ecrituresEnCours.ts";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("saisies à écrire avant la fermeture de la base", () => {
  it("le brouillon en attente de son délai est écrit, et son écriture est attendue", async () => {
    let ecrit = 0;
    const retirer = avantFermeture(async () => {
      await pause(20);
      ecrit += 1;
    });
    assert.equal(await viderEcritures(1_000), true);
    assert.equal(ecrit, 1);
    retirer();
    assert.equal(await viderEcritures(1_000), true);
    assert.equal(ecrit, 2, "dernière écriture au démontage");
    assert.equal(await viderEcritures(1_000), true);
    assert.equal(ecrit, 2, "plus rien après le retrait");
  });

  it("l'écriture lancée au démontage est attendue même si plus rien n'est déclaré", async () => {
    let ecrit = false;
    avantFermeture(async () => {
      await pause(20);
      ecrit = true;
    })();
    assert.equal(ecrit, false);
    assert.equal(await viderEcritures(1_000), true);
    assert.equal(ecrit, true);
  });

  it("essai négatif : une écriture qui ne finit pas ne retient pas la fermeture au-delà du délai", async () => {
    let finir = () => {};
    const retirer = avantFermeture(
      () =>
        new Promise<void>((resolve) => {
          finir = resolve;
        }),
    );
    const debut = Date.now();
    assert.equal(await viderEcritures(50), false);
    assert.ok(Date.now() - debut < 1_000);
    finir();
    retirer();
    finir();
  });

  it("une écriture qui échoue n'empêche pas les autres", async () => {
    let ecrit = false;
    const retraits = [
      avantFermeture(() => Promise.reject(new Error("base refusée"))),
      avantFermeture(() => {
        ecrit = true;
        return Promise.resolve();
      }),
    ];
    assert.equal(await viderEcritures(1_000), true);
    assert.equal(ecrit, true);
    for (const retirer of retraits) retirer();
  });
});

describe("opérations en ligne", () => {
  it("sont connues le temps qu'elles durent, sans retenir la fermeture de la base", async () => {
    let finir: (valeur: string) => void = () => {};
    const envoi = suivreOperation(
      "mail",
      () =>
        new Promise<string>((resolve) => {
          finir = resolve;
        }),
    );
    const importe = suivreOperation("import", () => Promise.reject(new Error("coupé")));
    assert.deepEqual(operationsEnCours(), ["mail", "import"]);
    await assert.rejects(importe, /coupé/u);
    assert.deepEqual(operationsEnCours(), ["mail"]);
    assert.equal(await viderEcritures(1_000), true);
    assert.equal(await attendreOperations(20), false);
    finir("parti");
    assert.equal(await envoi, "parti");
    assert.equal(await attendreOperations(20), true);
    assert.deepEqual(operationsEnCours(), []);
  });
});
