import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cheminAffiche,
  compterDocumentsSous,
  enfantsRepertoires,
  filEmplacement,
  lignesContenu,
  nomAvecSuffixeNumerique,
  nomDejaPris,
  nomLibreAvecSuffixe,
  rechercherDansClasseur,
  validerDeplacement,
  validerNomClasseur,
  type DocumentClasseur,
  type JeuClasseur,
  type RepertoireClasseur,
} from "./classeurLogique.ts";

function rep(
  partial: Partial<RepertoireClasseur> & Pick<RepertoireClasseur, "id" | "nom">,
): RepertoireClasseur {
  return {
    parent_id: null,
    ordre: 0,
    revision: 1,
    cree_le: "2026-01-01T00:00:00Z",
    supprime_le: null,
    supprime_par: null,
    parent_avant: null,
    ...partial,
  };
}

function doc(
  partial: Partial<DocumentClasseur> & Pick<DocumentClasseur, "id" | "nom">,
): DocumentClasseur {
  return {
    repertoire_id: null,
    cree_le: "2026-01-01T00:00:00Z",
    revision: 1,
    supprime_le: null,
    supprime_par: null,
    parent_avant: null,
    taille: 100,
    modifie_le: "2026-01-02T00:00:00Z",
    auteur_id: null,
    versions_count: 1,
    ...partial,
  };
}

describe("validerNomClasseur", () => {
  it("refuse un nom vide", () => {
    assert.equal(validerNomClasseur("  ").ok, false);
  });

  it("refuse les caractères interdits", () => {
    const r = validerNomClasseur("a/b");
    assert.equal(r.ok, false);
  });

  it("accepte un nom ordinaire", () => {
    const r = validerNomClasseur(" Procédure ");
    assert.deepEqual(r, { ok: true, nom: "Procédure" });
  });
});

describe("nomDejaPris", () => {
  const repertoires = [rep({ id: "r1", nom: "Procédure" }), rep({ id: "r2", nom: "Pièces", parent_id: "r1" })];
  const documents = [doc({ id: "d1", nom: "Assignation.pdf", repertoire_id: "r1" })];

  it("détecte un doublon de sous-chemise sans casse", () => {
    assert.equal(nomDejaPris("procédure", null, { repertoires, documents }), true);
  });

  it("détecte un doublon de document", () => {
    assert.equal(nomDejaPris("assignation.pdf", "r1", { repertoires, documents }), true);
  });

  it("ignore l'élément renommé", () => {
    assert.equal(nomDejaPris("Procédure", null, { repertoires, documents, saufId: "r1" }), false);
  });

  it("ignore la corbeille", () => {
    const avecCorb = [
      ...repertoires,
      rep({ id: "r3", nom: "Archive", parent_id: null, supprime_le: "2026-02-01T00:00:00Z" }),
    ];
    assert.equal(nomDejaPris("Archive", null, { repertoires: avecCorb, documents }), false);
  });
});

describe("arbre et contenu", () => {
  const repertoires = [
    rep({ id: "p", nom: "Procédure", ordre: 1 }),
    rep({ id: "p2", nom: "Appel", parent_id: "p", ordre: 2 }),
    rep({ id: "p1", nom: "Première instance", parent_id: "p", ordre: 1 }),
    rep({ id: "pi", nom: "Pièces", ordre: 2 }),
  ];
  const documents = [
    doc({ id: "d1", nom: "a.pdf", repertoire_id: "p2", modifie_le: "2026-03-01T00:00:00Z" }),
    doc({ id: "d2", nom: "b.pdf", repertoire_id: "p2", modifie_le: "2026-04-01T00:00:00Z" }),
    doc({ id: "d3", nom: "c.pdf", repertoire_id: "p1" }),
    doc({ id: "d4", nom: "racine.pdf", repertoire_id: null }),
  ];
  const jeu: JeuClasseur = { repertoires, documents, auteurs: new Map() };

  it("trie les enfants par ordre", () => {
    assert.deepEqual(
      enfantsRepertoires(repertoires, "p").map((r) => r.id),
      ["p1", "p2"],
    );
  });

  it("compte les documents sous une sous-chemise", () => {
    assert.equal(compterDocumentsSous("p", repertoires, documents), 3);
    assert.equal(compterDocumentsSous("p2", repertoires, documents), 2);
  });

  it("construit le fil d'emplacement", () => {
    assert.deepEqual(
      filEmplacement("p2", repertoires).map((r) => r.nom),
      ["Procédure", "Appel"],
    );
    assert.equal(cheminAffiche("p2", repertoires), "Procédure / Appel");
    assert.equal(cheminAffiche(null, repertoires), "Documents");
  });

  it("met les sous-chemises avant les documents", () => {
    const lignes = lignesContenu("p", jeu, "nom");
    assert.equal(lignes[0]?.kind, "repertoire");
    assert.equal(lignes[1]?.kind, "repertoire");
  });

  it("trie les documents par date de modification décroissante", () => {
    const lignes = lignesContenu("p2", jeu, "date").filter((l) => l.kind === "document");
    assert.deepEqual(
      lignes.map((l) => (l.kind === "document" ? l.document.id : "")),
      ["d2", "d1"],
    );
  });

  it("cherche par nom et emplacement", () => {
    const parNom = rechercherDansClasseur("racine", jeu, "nom");
    assert.equal(parNom.length, 1);
    const parChemin = rechercherDansClasseur("appel", jeu, "nom");
    assert.ok(parChemin.some((l) => l.kind === "document" && l.document.id === "d1"));
  });
});

describe("suffixe de nom à l'import", () => {
  const repertoires = [rep({ id: "r1", nom: "Procédure" })];
  const documents = [doc({ id: "d1", nom: "Assignation.pdf", repertoire_id: "r1" })];

  it("garde le nom s'il est libre", () => {
    assert.equal(
      nomLibreAvecSuffixe("Autre.pdf", "r1", { repertoires, documents }),
      "Autre.pdf",
    );
  });

  it("ajoute (2) puis (3) avant l'extension", () => {
    assert.equal(nomAvecSuffixeNumerique("Assignation.pdf", 2), "Assignation (2).pdf");
    const avecDeux = [
      ...documents,
      doc({ id: "d2", nom: "Assignation (2).pdf", repertoire_id: "r1" }),
    ];
    assert.equal(
      nomLibreAvecSuffixe("Assignation.pdf", "r1", { repertoires, documents: avecDeux }),
      "Assignation (3).pdf",
    );
  });

  it("suffixe un nom sans extension", () => {
    const docs = [doc({ id: "d9", nom: "Notes", repertoire_id: null })];
    assert.equal(nomLibreAvecSuffixe("Notes", null, { repertoires, documents: docs }), "Notes (2)");
  });
});

describe("validerDeplacement", () => {
  const repertoires = [
    rep({ id: "p", nom: "Procédure" }),
    rep({ id: "p1", nom: "Première instance", parent_id: "p" }),
    rep({ id: "p2", nom: "Appel", parent_id: "p" }),
    rep({ id: "pi", nom: "Pièces" }),
  ];
  const documents = [
    doc({ id: "d1", nom: "a.pdf", repertoire_id: "p1" }),
    doc({ id: "d2", nom: "b.pdf", repertoire_id: "pi" }),
  ];
  const jeu: JeuClasseur = { repertoires, documents, auteurs: new Map() };

  it("accepte un déplacement de document vers une autre sous-chemise", () => {
    const v = validerDeplacement({ kind: "document", id: "d1" }, "pi", jeu);
    assert.equal(v.ok, true);
  });

  it("refuse le cycle d'une sous-chemise dans sa descendance", () => {
    const v = validerDeplacement({ kind: "repertoire", id: "p" }, "p1", jeu);
    assert.equal(v.ok, false);
    if (!v.ok) assert.match(v.message, /descendance/);
  });

  it("refuse un doublon de nom à la destination", () => {
    const conflit = {
      ...jeu,
      documents: [...documents, doc({ id: "d3", nom: "a.pdf", repertoire_id: "pi" })],
    };
    const v = validerDeplacement({ kind: "document", id: "d1" }, "pi", conflit);
    assert.equal(v.ok, false);
    if (!v.ok) assert.match(v.message, /existe déjà/);
  });

  it("refuse de déposer sur soi-même (même parent)", () => {
    const v = validerDeplacement({ kind: "document", id: "d1" }, "p1", jeu);
    assert.equal(v.ok, false);
  });
});
