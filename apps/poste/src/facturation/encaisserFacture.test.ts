import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { installerTauriFictif } from "../__tests__/tauri.ts";
import { encaisserFacture, ouvrirSaisieEncaissement } from "./encaisserFacture.ts";

const vraiFetch = globalThis.fetch;

describe("encaissement d'une facture", () => {
  afterEach(() => {
    globalThis.fetch = vraiFetch;
  });

  it("renvoyé après minuit, le règlement garde la clé et la date de la saisie", async () => {
    installerTauriFictif(() => `e30.${Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString("base64url")}.sig`);
    const corps: { cle_idempotence: string; date_reglement: string }[] = [];
    globalThis.fetch = (_url, init) => {
      corps.push(JSON.parse(String(init?.body)) as (typeof corps)[number]);
      // L'instance a reçu le règlement, sa réponse se perd la première fois.
      return corps.length === 1 ? Promise.reject(new TypeError("coupure")) : Promise.resolve(new Response("{}", { status: 200 }));
    };
    const saisie = ouvrirSaisieEncaissement(() => new Date("2026-12-30T22:59:00Z"));
    const envoyer = () => encaisserFacture({ instanceUrl: "https://instance.example", factureId: "f", montantCentimes: 5_000, saisie });
    assert.equal((await envoyer()).ok, false);
    assert.equal((await envoyer()).ok, true);
    assert.equal(corps[0]?.date_reglement, "2026-12-30");
    assert.deepEqual(corps[1], corps[0]);
  });

  it("deux ouvertures du formulaire sont deux règlements", () => {
    assert.notEqual(ouvrirSaisieEncaissement().id, ouvrirSaisieEncaissement().id);
  });
});
