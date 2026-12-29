import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compteurs,
  filtrer,
  grouper,
  panneauDroit,
  resumeListe,
  vueDossier,
  type DossierBrut,
} from "./listeDossiers.ts";
import { etatEcheances } from "../agenda/aSurveiller.ts";
import { elementFictif } from "../screens/journeeDemo.ts";

const AUJOURDHUI = "2026-10-09";

/** L'agenda d'un dossier réduit à une échéance de ce jour. */
const echeance = (jour: string) =>
  etatEcheances(
    [elementFictif({ id: "e", dossier_id: "d", type_element: "echeance", titre: "Conclusions", debut: `${jour}T09:00` })],
    AUJOURDHUI,
  );

function dossier(partiel: Partial<DossierBrut> & Pick<DossierBrut, "id" | "nom">): DossierBrut {
  return {
    chemise: "kraft",
    reference: null,
    typeDossier: "contentieux",
    etape: "instruction",
    juridiction: null,
    numeroRg: null,
    restreint: false,
    creeLe: "2026-10-01T00:00:00Z",
    echeances: { etat: "aucune" },
    parties: "",
    ...partiel,
  };
}

describe("liste des dossiers", () => {
  const actif = vueDossier(
    dossier({
      id: "a",
      nom: "SCI Les Tilleuls",
      reference: "2026-042",
      numeroRg: "25/04417",
      echeances: echeance("2026-10-14"),
      parties: "Banque Rhodanienne",
    }),
  );
  const loin = vueDossier(
    dossier({
      id: "b",
      nom: "Holding Perrache",
      reference: "2026-021",
      echeances: echeance("2026-11-20"),
      restreint: true,
      parties: "Olivier Perrache",
    }),
  );
  const sans = vueDossier(dossier({ id: "c", nom: "Bail commercial", reference: "2026-038" }));
  const clos = vueDossier(
    dossier({
      id: "d",
      nom: "Association Les Jardins",
      reference: "2025-118",
      etape: "clos",
      numeroRg: "RG-CLOS",
    }),
  );
  const passe = vueDossier(
    dossier({ id: "e", nom: "Échéance passée", echeances: echeance("2026-10-01") }),
  );
  const tous = [actif, loin, sans, clos, passe];

  it("compte les actifs, l'échéance proche, les restreints et les clos", () => {
    assert.deepEqual(compteurs(tous), { actifs: 4, proche: 2, restreints: 1, clos: 1 });
  });

  it("une échéance dépassée reste la première à surveiller", () => {
    assert.equal(passe.jours, -8);
    assert.equal(actif.jours, 5);
    assert.deepEqual(filtrer(tous, "proche", "").map((d) => d.id), ["a", "e"]);
  });

  it("groupe par prochaine échéance, les dépassées d'abord", () => {
    const titres = grouper(filtrer(tous, "actifs", ""), "echeance").map((g) => g.titre);
    assert.deepEqual(titres, ["Échéance dépassée", "Cette semaine", "Dans les semaines qui viennent", "Sans échéance"]);
  });

  it("une lecture en échec ou une date illisible n'est pas « sans échéance »", () => {
    const nonLu = vueDossier(dossier({ id: "f", nom: "Non lu", echeances: { etat: "non-lues" } }));
    const illisible = vueDossier(dossier({ id: "g", nom: "Illisible", echeances: echeance("30/12/2026") }));
    assert.deepEqual(
      grouper([nonLu, illisible], "echeance").map((g) => [g.titre, g.dossiers.map((d) => d.id)]),
      [["Date illisible, à corriger", ["g"]], ["Échéances non lues", ["f"]]],
    );
    assert.equal(resumeListe([nonLu], false), "1 dossier actif, échéances non lues");
    assert.equal(resumeListe(tous, true), "4 dossiers actifs, 1 échéance cette semaine, 1 dépassée");
  });

  it("la recherche inclut les dossiers clos et ignore le filtre", () => {
    const trouves = filtrer(tous, "actifs", "rg-clos");
    assert.deepEqual(
      trouves.map((d) => d.id),
      ["d"],
    );
    const parNom = filtrer(tous, "clos", "tilleuls");
    assert.deepEqual(
      parNom.map((d) => d.id),
      ["a"],
    );
  });

  it("la création laisse la liste visible et change seulement le panneau", () => {
    assert.equal(panneauDroit(false), "apercu");
    assert.equal(panneauDroit(true), "creation");
  });
});
