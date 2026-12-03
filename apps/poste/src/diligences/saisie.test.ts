import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formaterDuree, parserDateDiligence, parserDureeMinutes } from "./saisie.ts";

describe("diligences — saisie date et durée", () => {
  it("parse aujourd'hui, hier et j/m/aaaa", () => {
    const auj = parserDateDiligence("aujourd'hui", "2026-10-05");
    assert.equal(auj.ok, true);
    if (auj.ok) assert.equal(auj.iso, "2026-10-05");

    const hier = parserDateDiligence("hier", "2026-10-05");
    assert.equal(hier.ok, true);
    if (hier.ok) assert.equal(hier.iso, "2026-10-04");

    const d = parserDateDiligence("2/10/2026", "2026-10-05");
    assert.equal(d.ok, true);
    if (d.ok) assert.equal(d.iso, "2026-10-02");
  });

  it("refuse une date postérieure à aujourd'hui", () => {
    const r = parserDateDiligence("6/10/2026", "2026-10-05");
    assert.equal(r.ok, false);
  });

  it("parse les durées de la maquette", () => {
    const h30 = parserDureeMinutes("1 h 30");
    assert.equal(h30.ok, true);
    if (h30.ok) assert.equal(h30.minutes, 90);

    const min = parserDureeMinutes("45 min");
    assert.equal(min.ok, true);
    if (min.ok) assert.equal(min.minutes, 45);

    const frac = parserDureeMinutes("0,75");
    assert.equal(frac.ok, true);
    if (frac.ok) assert.equal(frac.minutes, 45);

    assert.equal(formaterDuree(90), "1 h 30");
  });
});
