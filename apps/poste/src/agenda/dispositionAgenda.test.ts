import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { grilleMois, joursSemaineAffiches, semaineDe } from "./navigationAgenda.ts";
import {
  categorieAgenda,
  dansLaGrille,
  joursOccupes,
  sousTitrePeriode,
  placerSimultanes,
  positionGrille,
  HAUTEUR_HEURE,
} from "./dispositionAgenda.ts";

describe("grille du mois", () => {
  it("commence un lundi et couvre octobre 2026", () => {
    const cases = grilleMois("2026-10-14");
    assert.equal(cases[0]?.jour, "2026-09-28");
    assert.equal(cases[0]?.dansMois, false);
    assert.equal(cases.find((c) => c.jour === "2026-10-01")?.dansMois, true);
    assert.equal(cases.at(-1)?.jour, "2026-11-01");
    assert.equal(cases.at(-1)?.dansMois, false);
  });
});

describe("éléments simultanés", () => {
  it("laisse toute la largeur à des horaires séparés", () => {
    const places = placerSimultanes([
      { id: "a", debutMinute: 9 * 60, dureeMinute: 60 },
      { id: "b", debutMinute: 11 * 60, dureeMinute: 30 },
    ]);
    assert.deepEqual(
      places.map((p) => [p.id, p.colonne, p.colonnes]),
      [
        ["a", 0, 1],
        ["b", 0, 1],
      ],
    );
  });

  it("met côte à côte deux audiences qui se recouvrent", () => {
    const places = placerSimultanes([
      { id: "a", debutMinute: 9 * 60, dureeMinute: 60 },
      { id: "b", debutMinute: 9 * 60 + 30, dureeMinute: 60 },
    ]);
    assert.equal(places.find((p) => p.id === "a")?.colonne, 0);
    assert.equal(places.find((p) => p.id === "b")?.colonne, 1);
    assert.equal(places[0]?.colonnes, 2);
    assert.equal(places[1]?.colonnes, 2);
  });
});

describe("grille horaire", () => {
  it("place 9 h 30 à une heure et demie sous 8 h", () => {
    const place = positionGrille(9 * 60 + 30, 60);
    assert.equal(place?.top, 1.5 * HAUTEUR_HEURE);
    assert.equal(place?.hauteur, HAUTEUR_HEURE - 4);
  });

  it("écarte un élément entièrement avant 8 h", () => {
    assert.equal(positionGrille(6 * 60, 30), null);
  });
});

describe("filtres", () => {
  it("résume la période, au singulier", () => {
    assert.equal(
      sousTitrePeriode({ audience: 1, rendez_vous: 1, echeance: 0 }, "aujourd'hui"),
      "1 audience, 1 rendez-vous aujourd'hui",
    );
    assert.equal(
      sousTitrePeriode({ audience: 0, rendez_vous: 0, echeance: 0 }, "cette semaine"),
      "Rien de prévu cette semaine",
    );
  });

  it("range une échéance calculée à part de son type", () => {
    assert.equal(categorieAgenda("audience", "2026-01-06"), "echeance");
    assert.equal(categorieAgenda("rendez_vous", null), "rendez_vous");
  });

  it("range une échéance saisie à la main avec les échéances", () => {
    assert.equal(categorieAgenda("echeance", null), "echeance");
    assert.equal(categorieAgenda("tache", null), "tache");
  });

  it("l'invitation d'un samedi garde sa colonne dans la semaine", () => {
    const occupes = joursOccupes([{ debut: "2026-12-29T09:00" }, { debut: "illisible" }], [{ jour: "2027-01-02" }]);
    assert.deepEqual(joursSemaineAffiches(semaineDe("2026-12-29"), occupes).slice(4), ["2027-01-01", "2027-01-02"]);
  });

  it("une heure hors de la grille ne masque pas l'élément", () => {
    assert.deepEqual([null, 7 * 60 + 30, 8 * 60, 18 * 60 + 59, 19 * 60, 21 * 60].map(dansLaGrille), [false, false, true, true, false, false]);
  });
});
