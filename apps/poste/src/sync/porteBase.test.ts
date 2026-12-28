import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BaseFermee, creerPorteBase } from "./porteBase.ts";

/** Base fictive dont l'ouverture et la fermeture se terminent à la demande. */
function banc() {
  const journal: string[] = [];
  let numero = 0;
  const echecs = { ouverture: 0, fermeture: 0 };
  const porte = creerPorteBase<{ numero: number }>({
    ouvrir: async () => {
      numero += 1;
      const n = numero;
      journal.push(`ouvre ${String(n)}`);
      await new Promise((r) => setTimeout(r, 5));
      if (echecs.ouverture > 0) {
        echecs.ouverture -= 1;
        throw new Error("ouverture ratée");
      }
      journal.push(`ouverte ${String(n)}`);
      return { numero: n };
    },
    fermer: async (base) => {
      journal.push(`ferme ${String(base.numero)}`);
      await new Promise((r) => setTimeout(r, 5));
      if (echecs.fermeture > 0) {
        echecs.fermeture -= 1;
        throw new Error("fermeture ratée");
      }
      journal.push(`fermée ${String(base.numero)}`);
    },
  });
  return { porte, journal, echecs };
}

describe("accès à la base locale", () => {
  it("essai négatif : refusé tant que la session ne l'autorise pas, et après la fermeture", async () => {
    const { porte, journal } = banc();
    await assert.rejects(porte.obtenir(), BaseFermee);
    porte.autoriser();
    assert.equal((await porte.obtenir()).numero, 1);
    const fermeture = porte.fermer();
    await assert.rejects(porte.obtenir(), BaseFermee, "refusé dès la demande de fermeture");
    await fermeture;
    await assert.rejects(porte.obtenir(), BaseFermee);
    assert.deepEqual(journal, ["ouvre 1", "ouverte 1", "ferme 1", "fermée 1"]);
  });

  it("les demandes simultanées partagent la même base", async () => {
    const { porte, journal } = banc();
    porte.autoriser();
    const bases = await Promise.all([porte.obtenir(), porte.obtenir()]);
    assert.equal(bases[0], bases[1]);
    assert.equal(journal.length, 2);
  });

  it("verrouiller puis déverrouiller aussitôt : la réouverture attend la fin de la fermeture", async () => {
    const { porte, journal } = banc();
    porte.autoriser();
    await porte.obtenir();
    const fermeture = porte.fermer();
    porte.autoriser();
    assert.equal((await porte.obtenir()).numero, 2, "jamais la base en cours de fermeture");
    await fermeture;
    assert.deepEqual(journal.slice(2), ["ferme 1", "fermée 1", "ouvre 2", "ouverte 2"]);
  });

  it("une fermeture demandée pendant l'ouverture ferme la base une fois ouverte", async () => {
    const { porte, journal } = banc();
    porte.autoriser();
    void porte.obtenir();
    await porte.fermer();
    assert.deepEqual(journal, ["ouvre 1", "ouverte 1", "ferme 1", "fermée 1"]);
  });

  it("une ouverture ratée n'est pas gardée : l'appel suivant recommence", async () => {
    const { porte, echecs } = banc();
    porte.autoriser();
    echecs.ouverture = 1;
    await assert.rejects(porte.obtenir(), /ouverture ratée/u);
    assert.equal((await porte.obtenir()).numero, 2);
  });

  it("une fermeture ratée se voit, et n'empêche pas la suite", async () => {
    const { porte, echecs } = banc();
    porte.autoriser();
    await porte.obtenir();
    echecs.fermeture = 1;
    await assert.rejects(porte.fermer(), /fermeture ratée/u);
    porte.autoriser();
    assert.equal((await porte.obtenir()).numero, 2);
    await porte.fermer();
    await porte.fermer();
  });
});
