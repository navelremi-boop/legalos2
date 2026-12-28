import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { attendreFileEnvoiVide } from "./attendreEnvoi.ts";

function file(comptes: number[]) {
  let rang = 0;
  return { getUploadQueueStats: () => Promise.resolve({ count: comptes[Math.min(rang++, comptes.length - 1)] ?? 0 }) };
}

describe("attente de la file d'envoi avant une validation", () => {
  it("rend vrai dès que la file est vide", async () => {
    assert.equal(await attendreFileEnvoiVide(file([2, 1, 0]), { delaiMs: 100, pauseMs: 1 }), true);
  });

  it("essai négatif : une file qui ne se vide pas (hors ligne) rend faux, sans attendre indéfiniment", async () => {
    assert.equal(await attendreFileEnvoiVide(file([3]), { delaiMs: 5, pauseMs: 1 }), false);
  });
});
