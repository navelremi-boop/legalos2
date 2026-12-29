import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aSurveiller,
  datesIllisibles,
  delaisJournee,
  etatEcheances,
  libelleAutres,
  libelleDate,
  libelleEcart,
  libelleListe,
  partEcoulee,
  type LigneSurveillable,
} from "./aSurveiller.ts";
import { decalerJour } from "./navigationAgenda.ts";

/** Mardi. */
const AUJOURDHUI = "2026-12-29";

function ligne(id: string, dans: number | string, reste: Partial<LigneSurveillable> = {}): LigneSurveillable {
  return {
    id,
    type_element: "echeance",
    debut: typeof dans === "string" ? dans : `${decalerJour(AUJOURDHUI, dans)}T08:00:00Z`,
    origine_calcul: null,
    fait_le: null,
    ...reste,
  };
}
const ids = (lignes: readonly { ligne: { id: string } }[]) => lignes.map(({ ligne: l }) => l.id);

describe("éléments à surveiller", () => {
  it("toute échéance non faite, calculée ou saisie à la main, et toute audience à venir", () => {
    const lignes = [
      ligne("main", 10),
      ligne("calculee-ancienne", 11, { type_element: "tache", origine_calcul: "2026-12-01" }),
      ligne("audience", 12, { type_element: "audience" }),
      ligne("audience-du-jour", 0, { type_element: "audience" }),
      ligne("audience-passee", -1, { type_element: "audience" }),
      ligne("rdv", 1, { type_element: "rendez_vous" }),
      ligne("tache", 1, { type_element: "tache" }),
      ligne("faite", 1, { fait_le: "2026-12-28T09:00:00Z" }),
      ligne("depassee", -5),
      ligne("depassee-faite", -5, { fait_le: "2026-12-28T09:00:00Z" }),
    ];
    assert.deepEqual(ids(aSurveiller(lignes, AUJOURDHUI)), ["depassee", "audience-du-jour", "main", "calculee-ancienne", "audience"]);
  });

  it("trie par instant et non par texte, et compte en jours civils de Paris", () => {
    const lignes = [
      ligne("minuit-passe", "2026-12-30T23:30:00Z"),
      ligne("matin", "2026-12-31T08:00:00+01:00"),
      ligne("veille", "2026-12-30T22:30:00Z"),
    ];
    const surveilles = aSurveiller(lignes, AUJOURDHUI);
    assert.deepEqual(ids(surveilles), ["veille", "minuit-passe", "matin"]);
    assert.deepEqual(surveilles.map((s) => s.jours), [1, 2, 2]);
  });

  it("l'urgence suit les jours ouvrés, pas les jours civils", () => {
    const vus = aSurveiller([ligne("lundi", 6), ligne("jeudi", 2), ligne("passee", -1)], AUJOURDHUI);
    assert.deepEqual(vus.map((s) => s.urgent), [true, true, false]);
  });

  it("garde à part les dates illisibles, faites ou non", () => {
    const lignes = [ligne("lisible", 1), ligne("illisible", "30/12/2026 14 h"), ligne("impossible", "2026-02-30T09:00:00Z")];
    assert.deepEqual(datesIllisibles(lignes).map((l) => l.id), ["illisible", "impossible"]);
    assert.deepEqual(ids(aSurveiller(lignes, AUJOURDHUI)), ["lisible"]);
  });
});

describe("échéance d'un dossier", () => {
  it("distingue une lecture en échec, rien à venir et une date illisible", () => {
    assert.equal(etatEcheances(null, AUJOURDHUI).etat, "non-lues");
    assert.equal(etatEcheances([], AUJOURDHUI).etat, "aucune");
    assert.equal(etatEcheances([ligne("rdv", "demain", { type_element: "rendez_vous" })], AUJOURDHUI).etat, "aucune");
    assert.equal(etatEcheances([ligne("a", "demain")], AUJOURDHUI).etat, "illisible");
    const lue = etatEcheances([ligne("a", "demain"), ligne("b", 40), ligne("c", 3)], AUJOURDHUI);
    assert.equal(lue.etat === "prochaine" ? lue.prochaine.ligne.id : lue.etat, "c");
  });

  it("dit l'écart au singulier, et depuis quand une échéance est dépassée", () => {
    assert.deepEqual([5, 1, 0, -1, -12].map(libelleEcart), [
      "dans 5 jours",
      "dans 1 jour",
      "aujourd'hui",
      "dépassée depuis 1 jour",
      "dépassée depuis 12 jours",
    ]);
  });

  it("nomme la date selon l'élément, et compte la liste", () => {
    const audience = ligne("a", 5, { type_element: "audience" });
    assert.equal(libelleDate(audience, "2027-01-03"), "audience le 3 janv.");
    assert.equal(libelleDate({ type_element: "audience", origine_calcul: "2026-12-01" }, "2027-02-01"), "échéance le 1er févr.");
    const compter = (...lignes: LigneSurveillable[]) => libelleListe(aSurveiller(lignes, AUJOURDHUI));
    assert.equal(compter(), "Aucune échéance à surveiller");
    assert.equal(compter(ligne("b", 1)), "1 échéance à surveiller");
    assert.equal(compter(audience), "1 audience à surveiller");
    assert.equal(compter(audience, ligne("b", 1), ligne("c", -1)), "3 échéances et audiences à surveiller, dont 1 dépassée");
    assert.equal(compter(ligne("b", -3), ligne("c", -1)), "2 échéances à surveiller, dont 2 dépassées");
  });

  it("mesure la part écoulée depuis le point de départ, à défaut depuis la saisie", () => {
    const depuis = (origine_calcul: string | null, cree_le: string | null, echeance = "2027-01-08") =>
      partEcoulee({ origine_calcul, cree_le }, echeance, AUJOURDHUI);
    assert.equal(depuis("2026-12-19", "2026-12-28T09:00:00Z"), 0.5);
    assert.equal(depuis(null, "2026-12-18 23:30:00+00"), 0.5);
    assert.equal(depuis("2027-01-02", null), 0);
    assert.equal(depuis("2026-12-01", null, "2026-12-20"), 1);
    assert.equal(depuis("2026-12-20", null, "2026-12-20"), 1);
    assert.equal(depuis(null, null), 0);
  });
});

describe("délais de La journée", () => {
  const choisir = (lignes: LigneSurveillable[]) => {
    const { affiches, autres } = delaisJournee(aSurveiller(lignes, AUJOURDHUI));
    return { affiches: ids(affiches), autres };
  };

  it("une échéance au lendemain enregistrée en dernier est en tête", () => {
    const lignes = [40, 50, 60, 70, 80, 1].map((n) => ligne(`j${String(n)}`, n));
    assert.deepEqual(choisir(lignes), { affiches: ["j1", "j40", "j50", "j60"], autres: 2 });
  });

  it("les dépassées et toutes celles des sept prochains jours sont affichées", () => {
    const lignes = [8, 7, 6, 5, 4, 3, -20, -1].map((n) => ligne(`j${String(n)}`, n));
    assert.deepEqual(choisir(lignes), { affiches: ["j-20", "j-1", "j3", "j4", "j5", "j6", "j7"], autres: 1 });
  });

  it("moins de quatre : tout est affiché, rien d'autre n'est annoncé", () => {
    assert.deepEqual(choisir([ligne("a", 90), ligne("b", 2)]), { affiches: ["b", "a"], autres: 0 });
    assert.deepEqual(choisir([]), { affiches: [], autres: 0 });
  });

  it("une audience du jour est déjà dans « Aujourd'hui », une échéance du jour est un délai", () => {
    const lignes = [
      ligne("audience", 0, { type_element: "audience" }),
      ligne("echeance", 0),
      ligne("audience-demain", 1, { type_element: "audience" }),
    ];
    assert.deepEqual(choisir(lignes), { affiches: ["echeance", "audience-demain"], autres: 0 });
  });

  it("annonce les autres au singulier et au pluriel", () => {
    assert.equal(libelleAutres(1), "et 1 autre");
    assert.equal(libelleAutres(12), "et 12 autres");
  });
});
