import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { retirerDocumentsFermes, type DependancesRetrait } from "./retirerDocuments.ts";

/** Documents du cache : `null` quand tout est envoyé, sinon le nom du fichier modifié. */
function banc(cache: Record<string, string | null>, base: string[], fermes: string[], tenus: string[] = []) {
  const reste = new Map(Object.entries(cache));
  const questions: string[] = [];
  const signales: string[] = [];
  const deps: DependancesRetrait = {
    recus: () => Promise.resolve([...reste.keys()]),
    connus: () => Promise.resolve(new Set(base)),
    ferme: (id) => {
      questions.push(id);
      return id === "injoignable" ? Promise.reject(new Error("réseau")) : Promise.resolve(fermes.includes(id));
    },
    retirer: (id) => {
      if (tenus.includes(id)) return Promise.reject(new Error("tenu par un autre programme"));
      const nom = reste.get(id) ?? null;
      reste.delete(id);
      return Promise.resolve(nom);
    },
    signaler: (id, nom) => {
      signales.push(`${id} ${nom}`);
      return Promise.resolve();
    },
  };
  return { deps, reste, questions, signales };
}

describe("documents d'un dossier fermé à l'utilisateur", () => {
  it("quittent le cache ; une modification perdue est dite", async () => {
    const { deps, reste, signales } = banc({ lu: null, modifie: "Acte.docx" }, [], ["lu", "modifie"]);
    await retirerDocumentsFermes(deps);
    assert.deepEqual([...reste.keys()], []);
    assert.deepEqual(signales, ["modifie Acte.docx"]);
  });

  it("essai négatif : présent dans la base, encore ouvert ou instance injoignable, un document reste", async () => {
    const { deps, reste, questions } = banc(
      { synchronise: null, verse: null, injoignable: "Acte.docx", ferme: null },
      ["synchronise"],
      ["synchronise", "ferme"],
    );
    await retirerDocumentsFermes(deps);
    assert.deepEqual([...reste.keys()], ["synchronise", "verse", "injoignable"]);
    assert.deepEqual(questions, ["verse", "injoignable", "ferme"], "rien n'est demandé pour un document de la base");
  });

  it("un fichier tenu par un autre programme n'arrête pas les suivants, et part à la passe d'après", async () => {
    const tenus = ["ouvert"];
    const { deps, reste } = banc({ ouvert: "Acte.docx", lu: null }, [], ["ouvert", "lu"], tenus);
    await retirerDocumentsFermes(deps);
    assert.deepEqual([...reste.keys()], ["ouvert"]);
    tenus.pop();
    await retirerDocumentsFermes(deps);
    assert.equal(reste.size, 0);
  });
});
