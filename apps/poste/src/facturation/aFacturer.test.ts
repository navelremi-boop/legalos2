import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  agregerMontantsParDossier,
  lignesAFacturer,
  totalHtAFacturer,
  type DossierAFacturerBase,
} from "./aFacturer.ts";

const dossiers: DossierAFacturerBase[] = [
  {
    id: "d-b",
    nom: "Succession Moreau",
    reference: "2026-057",
    chemise: "vert-amande",
    client: "Mme Hélène Moreau",
    conventionManquante: false,
  },
  {
    id: "d-a",
    nom: "SCI Les Tilleuls",
    reference: "2026-042",
    chemise: "kraft",
    client: "SCI Les Tilleuls",
    conventionManquante: true,
  },
  {
    id: "d-vide",
    nom: "Sans diligence",
    reference: "2026-099",
    chemise: "bleu-classeur",
    client: null,
    conventionManquante: false,
  },
];

describe("agregerMontantsParDossier", () => {
  it("somme les montants HT par dossier et ignore les zéros", () => {
    const totaux = agregerMontantsParDossier([
      { dossierId: "d-a", minutes: 0, htCentimes: 10_000, etat: "libre", facturable: true },
      { dossierId: "d-a", minutes: 0, htCentimes: 2_500, etat: "libre", facturable: true },
      { dossierId: "d-b", minutes: 0, htCentimes: 0, etat: "libre", facturable: true },
      { dossierId: "d-b", minutes: 0, htCentimes: 7_000, etat: "libre", facturable: true },
    ]);
    assert.equal(totaux.get("d-a"), 12_500);
    assert.equal(totaux.get("d-b"), 7_000);
    assert.equal(totaux.has("d-vide"), false);
  });
});

describe("lignesAFacturer", () => {
  it("ne garde que les dossiers avec diligences et porte l'alerte convention", () => {
    const lignes = lignesAFacturer(
      [
        { dossierId: "d-a", minutes: 0, htCentimes: 12_500, etat: "libre", facturable: true },
        { dossierId: "d-b", minutes: 0, htCentimes: 7_000, etat: "libre", facturable: true },
      ],
      dossiers,
    );
    assert.equal(lignes.length, 2);
    assert.equal(lignes[0]?.dossierId, "d-a");
    assert.equal(lignes[0]?.montantHtCentimes, 12_500);
    assert.equal(lignes[0]?.conventionManquante, true);
    assert.equal(lignes[1]?.dossierId, "d-b");
    assert.equal(lignes[1]?.conventionManquante, false);
  });

  it("trie par référence numérique française", () => {
    const lignes = lignesAFacturer(
      [
        { dossierId: "d-b", minutes: 0, htCentimes: 100, etat: "libre", facturable: true },
        { dossierId: "d-a", minutes: 0, htCentimes: 100, etat: "libre", facturable: true },
      ],
      dossiers,
    );
    assert.deepEqual(
      lignes.map((ligne) => ligne.reference),
      ["2026-042", "2026-057"],
    );
  });
});

describe("totalHtAFacturer", () => {
  it("additionne les montants HT", () => {
    assert.equal(
      totalHtAFacturer([
        {
          dossierId: "d-a",
          nom: "A",
          reference: null,
          chemise: null,
          client: null,
          montantHtCentimes: 100,
          conventionManquante: false,
        },
        {
          dossierId: "d-b",
          nom: "B",
          reference: null,
          chemise: null,
          client: null,
          montantHtCentimes: 250,
          conventionManquante: false,
        },
      ]),
      350,
    );
  });
});
