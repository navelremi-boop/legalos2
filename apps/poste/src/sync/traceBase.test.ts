import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { creerTraceBase } from "./traceBase.ts";

function stockage() {
  const valeurs = new Map<string, string>();
  return {
    getItem: (cle: string) => valeurs.get(cle) ?? null,
    setItem: (cle: string, valeur: string) => void valeurs.set(cle, valeur),
    removeItem: (cle: string) => void valeurs.delete(cle),
  };
}

describe("traceBase", () => {
  it("signale une base laissée ouverte par la page précédente, une seule fois", () => {
    const partage = stockage();
    creerTraceBase(() => partage).ouverte();
    const pageRechargee = creerTraceBase(() => partage);
    assert.equal(pageRechargee.laisseeOuverte(), true);
    assert.equal(pageRechargee.laisseeOuverte(), false);
  });

  it("ne signale rien après une fermeture, ni au premier lancement", () => {
    const partage = stockage();
    const trace = creerTraceBase(() => partage);
    assert.equal(trace.laisseeOuverte(), false);
    trace.ouverte();
    trace.fermee();
    assert.equal(trace.laisseeOuverte(), false);
  });
});
