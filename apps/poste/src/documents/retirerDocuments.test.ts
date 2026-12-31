import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { retirerDocumentsFermes, retirerSiFerme, type DependancesRetrait, type Reponse } from "./retirerDocuments.ts";

const OUVERT: Reponse = { statut: 200, corps: {} };
const ABSENT: Reponse = { statut: 404, corps: { code: "not_found", message: "introuvable" } };
/** Page d'erreur du mandataire : l'instance n'a rien dit. */
const PAGE: Reponse = { statut: 404, corps: null };

type Entree = { modifie?: string; dossier?: string | null };

/** Documents du cache ; `reponses` par chemin, `ABSENT` sinon. */
function banc(cache: Record<string, Entree>, base: string[], reponses: Record<string, Reponse> = {}, tenus: string[] = []) {
  const reste = new Map(Object.entries(cache));
  const questions: string[] = [];
  const signales: string[] = [];
  const inconnus: string[] = [];
  const deps: DependancesRetrait = {
    recus: () =>
      Promise.resolve(
        [...reste].map(([id, { dossier = "ferme" }]) => ({ document_id: id, nom: `${id}.docx`, dossier_id: dossier })),
      ),
    connus: () => Promise.resolve(new Set(base)),
    lire: (chemin) => {
      questions.push(chemin);
      return chemin.includes("injoignable") ? Promise.reject(new Error("réseau")) : Promise.resolve(reponses[chemin] ?? ABSENT);
    },
    retirer: (id) => {
      if (tenus.includes(id)) return Promise.reject(new Error("tenu par un autre programme"));
      const nom = reste.get(id)?.modifie ?? null;
      reste.delete(id);
      return Promise.resolve(nom);
    },
    signaler: (id, nom) => {
      signales.push(`${id} ${nom}`);
      return Promise.resolve();
    },
    signalerInconnu: ({ nom }) => {
      inconnus.push(nom);
      return Promise.resolve();
    },
  };
  return { deps, reste, questions, signales, inconnus };
}

describe("documents d'un dossier fermé à l'utilisateur", () => {
  it("quittent le cache ; une modification perdue est dite", async () => {
    const { deps, reste, signales, inconnus } = banc({ lu: {}, modifie: { modifie: "Acte.docx" } }, []);
    await retirerDocumentsFermes(deps);
    assert.deepEqual([...reste.keys()], []);
    assert.deepEqual(signales, ["modifie Acte.docx"]);
    assert.deepEqual(inconnus, []);
  });

  it("essai négatif : présent dans la base, encore ouvert ou instance injoignable, un document reste", async () => {
    const { deps, reste, questions } = banc(
      { synchronise: {}, verse: {}, injoignable: { modifie: "Acte.docx" }, ferme: {} },
      ["synchronise"],
      { "/documents/verse/versions/1": OUVERT },
    );
    await retirerDocumentsFermes(deps);
    assert.deepEqual([...reste.keys()], ["synchronise", "verse", "injoignable"]);
    assert.ok(!questions.some((chemin) => chemin.includes("synchronise")), "rien n'est demandé pour un document de la base");
  });

  it("un fichier tenu par un autre programme n'arrête pas les suivants, et part à la passe d'après", async () => {
    const tenus = ["ouvert"];
    const { deps, reste } = banc({ ouvert: { modifie: "Acte.docx" }, lu: {} }, [], {}, tenus);
    await retirerDocumentsFermes(deps);
    assert.deepEqual([...reste.keys()], ["ouvert"]);
    tenus.pop();
    await retirerDocumentsFermes(deps);
    assert.equal(reste.size, 0);
  });
});

describe("documents que l'instance ne connaît plus", () => {
  it("restaurée d'une sauvegarde, elle n'a plus le document mais encore son dossier : le fichier reste, c'est dit", async () => {
    const { deps, reste, inconnus } = banc({ note: { modifie: "Note.docx", dossier: "d1" }, lu: { dossier: "d1" } }, [], {
      "/dossiers/d1/membres": OUVERT,
    });
    await retirerDocumentsFermes(deps);
    assert.deepEqual([...reste.keys()], ["note", "lu"]);
    assert.deepEqual(inconnus, ["note.docx", "lu.docx"]);
    assert.equal(await retirerSiFerme("note", deps), false, "le rejeu ne le retire pas non plus");
  });

  it("dossier inconnu du poste : le fichier reste, c'est dit", async () => {
    const { deps, reste, inconnus } = banc({ note: { dossier: null } }, []);
    await retirerDocumentsFermes(deps);
    assert.equal(reste.size, 1);
    assert.deepEqual(inconnus, ["note.docx"]);
  });

  it("le 404 d'un mandataire, pour le document ou pour son dossier, ne décide de rien", async () => {
    for (const chemin of ["/documents/note/versions/1", "/dossiers/ferme/membres"]) {
      const { deps, reste, inconnus } = banc({ note: { modifie: "Note.docx" } }, [], { [chemin]: PAGE });
      await retirerDocumentsFermes(deps);
      assert.equal(reste.size, 1);
      assert.deepEqual(inconnus, []);
    }
  });
});
