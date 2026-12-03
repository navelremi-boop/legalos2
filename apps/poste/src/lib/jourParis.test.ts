import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  anneeCouranteParis,
  anneeParis,
  aujourdhuiParis,
  heureMinuteParis,
  jourParis,
  jourParisDeTexte,
  minutesDepuisMinuitParis,
  minutesMaintenantParis,
  muralParis,
} from "./jourParis.ts";

const instant = (iso: string) => new Date(iso);

describe("jour civil à Paris : autour de minuit", () => {
  it("2026-03-28 23:30 UTC est déjà le 29 mars à Paris, à 0 h 30", () => {
    const t = instant("2026-03-28T23:30:00Z");
    assert.equal(t.toISOString().slice(0, 10), "2026-03-28");
    assert.equal(jourParis(t), "2026-03-29");
    assert.deepEqual(muralParis(t), { jour: "2026-03-29", heure: 0, minute: 30 });
  });

  it("en été, 22 h 59 UTC est déjà le lendemain à Paris (0 h 59), 21 h 59 UTC est encore la veille (23 h 59)", () => {
    assert.equal(jourParis(instant("2026-07-14T22:59:00Z")), "2026-07-15");
    assert.equal(jourParis(instant("2026-07-14T21:59:59Z")), "2026-07-14");
    assert.equal(jourParis(instant("2026-07-14T22:00:00Z")), "2026-07-15");
  });

  it("en hiver, le jour change à 23 h UTC : 22 h 59 UTC est encore la veille à Paris", () => {
    assert.equal(jourParis(instant("2026-12-31T22:59:00Z")), "2026-12-31");
    assert.equal(jourParis(instant("2026-12-31T23:00:00Z")), "2027-01-01");
  });

  it("passage à l'heure d'été (29 mars 2026) : 0 h 30 UTC est 1 h 30 à Paris, 1 h 00 UTC est 3 h 00", () => {
    assert.deepEqual(muralParis(instant("2026-03-29T00:30:00Z")), { jour: "2026-03-29", heure: 1, minute: 30 });
    assert.deepEqual(muralParis(instant("2026-03-29T01:00:00Z")), { jour: "2026-03-29", heure: 3, minute: 0 });
    assert.equal(minutesDepuisMinuitParis(instant("2026-03-29T01:00:00Z")), 180);
  });

  it("passage à l'heure d'hiver (25 octobre 2026) : le jour dure 25 heures, minuit tombe à 22 h UTC la veille puis à 23 h UTC", () => {
    assert.equal(jourParis(instant("2026-10-24T21:59:00Z")), "2026-10-24");
    assert.equal(jourParis(instant("2026-10-24T22:00:00Z")), "2026-10-25");
    assert.equal(jourParis(instant("2026-10-25T22:59:00Z")), "2026-10-25");
    assert.equal(jourParis(instant("2026-10-25T23:00:00Z")), "2026-10-26");
    // 2 h 30 se répète : 00 h 30 UTC (heure d'été) puis 1 h 30 UTC (heure d'hiver).
    assert.equal(minutesDepuisMinuitParis(instant("2026-10-25T00:30:00Z")), 150);
    assert.equal(minutesDepuisMinuitParis(instant("2026-10-25T01:30:00Z")), 150);
  });

  it("le dernier jour de l'année change l'année civile à Paris avant UTC", () => {
    assert.equal(anneeParis(instant("2026-12-31T23:30:00Z")), 2027);
    assert.equal(anneeParis(instant("2026-12-31T22:30:00Z")), 2026);
  });
});

describe("date du jour à Paris : horloge injectable", () => {
  it("rend la date civile de l'horloge passée, sans lire l'heure réelle", () => {
    assert.equal(aujourdhuiParis(() => instant("2026-03-28T23:30:00Z")), "2026-03-29");
    assert.equal(aujourdhuiParis(() => instant("2026-03-28T22:30:00Z")), "2026-03-28");
    assert.equal(minutesMaintenantParis(() => instant("2026-03-28T23:30:00Z")), 30);
    assert.equal(anneeCouranteParis(() => instant("2026-12-31T23:30:00Z")), 2027);
  });

  it("sans horloge, rend une date AAAA-MM-JJ", () => {
    assert.match(aujourdhuiParis(), /^\d{4}-\d{2}-\d{2}$/u);
  });

  it("ne dépend pas du fuseau de la machine", () => {
    const avant = process.env.TZ;
    try {
      for (const fuseau of ["UTC", "America/New_York", "Asia/Tokyo", "Pacific/Auckland"]) {
        process.env.TZ = fuseau;
        assert.equal(aujourdhuiParis(() => instant("2026-03-28T23:30:00Z")), "2026-03-29", fuseau);
        assert.equal(aujourdhuiParis(() => instant("2026-07-14T21:59:00Z")), "2026-07-14", fuseau);
        assert.equal(minutesMaintenantParis(() => instant("2026-07-14T22:59:00Z")), 59, fuseau);
      }
    } finally {
      if (avant === undefined) delete process.env.TZ;
      else process.env.TZ = avant;
    }
  });
});

describe("heure à Paris", () => {
  it("l'heure s'écrit sans zéro initial, les minutes sur deux chiffres", () => {
    assert.deepEqual(heureMinuteParis(instant("2026-03-28T23:05:00Z")), { heure: "0", minute: "05" });
    assert.deepEqual(heureMinuteParis(instant("2026-07-14T07:09:00Z")), { heure: "9", minute: "09" });
    assert.deepEqual(heureMinuteParis(instant("2026-12-01T14:26:00Z")), { heure: "15", minute: "26" });
  });
});

describe("jour à Paris d'un instant stocké en texte", () => {
  it("lit les formes du serveur et applique le fuseau de Paris", () => {
    assert.equal(jourParisDeTexte("2026-03-28 23:30:00+00"), "2026-03-29");
    assert.equal(jourParisDeTexte("2026-03-28T23:30:00Z"), "2026-03-29");
    assert.equal(jourParisDeTexte("2026-03-28T23:30:00.250Z"), "2026-03-29");
    assert.equal(jourParisDeTexte("2026-07-14T22:30:00+0000"), "2026-07-15");
    assert.equal(jourParisDeTexte("2026-07-15T00:30:00+02:00"), "2026-07-15");
    assert.equal(jourParisDeTexte("2026-07-14T21:59:00Z"), "2026-07-14");
  });

  it("une simple date reste telle quelle", () => {
    assert.equal(jourParisDeTexte("2026-10-02"), "2026-10-02");
  });

  it("essai négatif : un texte qui n'est pas une date ne donne aucun jour", () => {
    for (const texte of [null, undefined, "", "   ", "pas une date", "2026-13-45T10:00:00Z", "2026-10-02T25:61:00Z"]) {
      assert.equal(jourParisDeTexte(texte), null, String(texte));
    }
  });
});
