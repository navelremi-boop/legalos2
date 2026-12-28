import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { phraseOuvertureRefusee } from "./ouvertureSysteme.ts";

describe("phraseOuvertureRefusee", () => {
  it("dit pourquoi un fichier qui lancerait un programme n'est pas ouvert", () => {
    assert.match(phraseOuvertureRefusee("type_refuse", "a.exe"), /« a\.exe » peut lancer un programme/);
  });

  it("annonce l'échec pour toute autre cause, et dit que le document n'est pas perdu", () => {
    for (const code of ["ouverture_impossible", undefined, new Error("x")]) {
      assert.match(phraseOuvertureRefusee(code, "a.docx"), /n'a pu ouvrir « a\.docx »\. Le document reste/);
    }
  });
});
