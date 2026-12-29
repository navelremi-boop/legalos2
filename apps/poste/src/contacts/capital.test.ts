import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  controlerExcedent,
  etatADate,
  formaterPourcentage,
  liensAssociesDerives,
  messageExcedent,
  mouvementsCapital,
  participationEnVigueur,
  repartir,
  sourceDuCapital,
  valeurNominaleCentimes,
  votePourParticipation,
  type EtatCapital,
  type GroupeParticipation,
  type Participation,
} from "./capital.ts";

const catA = {
  id: "cat-a",
  libelle: "Actions ordinaires",
  nombreTitres: 1000,
  voixParTitre: 1,
};
const catDouble = {
  id: "cat-d",
  libelle: "Actions à droit de vote double",
  nombreTitres: 100,
  voixParTitre: 2,
};
const catSansVote = {
  id: "cat-z",
  libelle: "Actions sans droit de vote",
  nombreTitres: 200,
  voixParTitre: 0,
};

function etat(partiel: Partial<EtatCapital> & Pick<EtatCapital, "id" | "dateEffet">): EtatCapital {
  return {
    societeId: "soc",
    montantCentimes: 100_000_00,
    monnaie: "EUR",
    capitalVariable: false,
    natureTitres: "actions",
    regimeVote: "legal",
    regimeVoteTexte: null,
    source: null,
    categories: [catA],
    ...partiel,
  };
}

describe("capital — valeur nominale et dates", () => {
  it("valeur nominale = montant ÷ titres (centimes tronqués)", () => {
    // 100 000,00 € / 1 000 titres = 100,00 € = 10 000 centimes
    assert.equal(valeurNominaleCentimes(etat({ id: "e1", dateEffet: "2024-01-01" })), 10_000);
    assert.equal(
      valeurNominaleCentimes(
        etat({ id: "e2", dateEffet: "2024-01-01", montantCentimes: 100_001, categories: [catA] }),
      ),
      100,
    );
  });

  it("état à date : le plus récent ≤ date", () => {
    const etats = [
      etat({ id: "ancien", dateEffet: "2020-01-01", montantCentimes: 50_000_00 }),
      etat({ id: "actuel", dateEffet: "2024-06-01", montantCentimes: 100_000_00 }),
      etat({ id: "futur", dateEffet: "2027-01-01", montantCentimes: 200_000_00 }),
    ];
    assert.equal(etatADate(etats, "2023-12-31")?.id, "ancien");
    assert.equal(etatADate(etats, "2024-06-01")?.id, "actuel");
    assert.equal(etatADate(etats, "2026-12-03")?.id, "actuel");
    assert.equal(etatADate(etats, "2019-01-01"), null);
  });

  it("source du capital affiché : l'état en vigueur de la société, au même montant", () => {
    const etats = [
      etat({ id: "ancien", dateEffet: "2020-01-01", source: "les statuts" }),
      etat({ id: "actuel", dateEffet: "2024-06-01", montantCentimes: 200_000_00, source: "le procès-verbal du 1er juin 2024" }),
      etat({ id: "autre", societeId: "autre", dateEffet: "2025-01-01", source: "autre société" }),
    ];
    assert.equal(sourceDuCapital(etats, "soc", 200_000_00, "2026-12-29"), "le procès-verbal du 1er juin 2024");
    assert.equal(sourceDuCapital(etats, "soc", 100_000_00, "2023-01-01"), "les statuts");
    assert.equal(sourceDuCapital(etats, "soc", 250_000_00, "2026-12-29"), null, "capital modifié depuis sur la fiche");
    assert.equal(sourceDuCapital([], "soc", null, "2026-12-29"), null);
  });

  it("participation en vigueur", () => {
    const p: Participation = {
      id: "p1",
      societeId: "soc",
      detenteurId: "a",
      categorieId: "cat-a",
      nombreTitres: 10,
      mode: "pleine_propriete",
      groupeId: null,
      dateEntree: "2024-01-01",
      dateSortie: "2025-01-01",
    };
    assert.equal(participationEnVigueur(p, "2024-06-01"), true);
    assert.equal(participationEnVigueur(p, "2025-01-01"), false);
    assert.equal(participationEnVigueur(p, "2023-12-31"), false);
  });
});

describe("capital — répartition (valeurs calculées à la main)", () => {
  it("pleine propriété simple : 600 + 300, reste 100 non renseigné", () => {
    const e = etat({ id: "e", dateEffet: "2024-01-01" });
    const participations: Participation[] = [
      {
        id: "1",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 600,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "2",
        societeId: "soc",
        detenteurId: "bob",
        categorieId: "cat-a",
        nombreTitres: 300,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
    ];
    const r = repartir({ etat: e, participations, groupes: [], aDate: "2026-01-01" });
    assert.equal(r.totalTitres, 1000);
    assert.equal(r.titresNonRenseignes, 100);
    assert.equal(formaterPourcentage(600, 1000), "60");
    assert.equal(formaterPourcentage(300, 1000), "30");
    assert.equal(formaterPourcentage(100, 1000), "10");
  });

  it("démembrement régime légal : voix au nu-propriétaire, part hachurée", () => {
    // 200 titres démembrés : usufruit U, nue-propriété N ; 800 pleine à A.
    const e = etat({ id: "e", dateEffet: "2024-01-01", regimeVote: "legal" });
    const groupes: GroupeParticipation[] = [
      { id: "g1", categorieId: "cat-a", nature: "demembrement", nombreTitres: 200 },
    ];
    const participations: Participation[] = [
      {
        id: "u",
        societeId: "soc",
        detenteurId: "usufruitier",
        categorieId: "cat-a",
        nombreTitres: 200,
        mode: "usufruit",
        groupeId: "g1",
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "n",
        societeId: "soc",
        detenteurId: "nu",
        categorieId: "cat-a",
        nombreTitres: 200,
        mode: "nue_propriete",
        groupeId: "g1",
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "a",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 800,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
    ];
    assert.equal(votePourParticipation("nue_propriete", "legal"), "detenteur");
    assert.equal(votePourParticipation("usufruit", "legal"), "aucun");
    const r = repartir({ etat: e, participations, groupes, aDate: "2026-01-01" });
    const nu = r.parts.find((p) => p.detenteurId === "nu");
    const alice = r.parts.find((p) => p.detenteurId === "alice");
    assert.ok(nu);
    assert.equal(nu.titres, 200);
    assert.equal(nu.voix, 200);
    assert.equal(nu.demembree, true);
    assert.ok(alice);
    assert.equal(alice.titres, 800);
    assert.equal(alice.voix, 800);
    assert.equal(r.titresNonRenseignes, 0);
    // Pourcentages capital : 20 % démembrés, 80 % Alice
    assert.equal(formaterPourcentage(200, 1000), "20");
    assert.equal(formaterPourcentage(800, 1000), "80");
  });

  it("indivision : titres du groupe comptés une fois, répartis au prorata", () => {
    // 300 titres indivis (alice 2/3, bob 1/3) + 700 pleine Charlie = 1000.
    const e = etat({ id: "e", dateEffet: "2024-01-01", regimeVote: "legal" });
    const groupes: GroupeParticipation[] = [
      { id: "g-ind", categorieId: "cat-a", nature: "indivision", nombreTitres: 300 },
    ];
    const participations: Participation[] = [
      {
        id: "ia",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 2,
        mode: "indivision",
        groupeId: "g-ind",
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "ib",
        societeId: "soc",
        detenteurId: "bob",
        categorieId: "cat-a",
        nombreTitres: 1,
        mode: "indivision",
        groupeId: "g-ind",
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "c",
        societeId: "soc",
        detenteurId: "charlie",
        categorieId: "cat-a",
        nombreTitres: 700,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
    ];
    const r = repartir({ etat: e, participations, groupes, aDate: "2026-01-01" });
    const alice = r.parts.find((p) => p.detenteurId === "alice");
    const bob = r.parts.find((p) => p.detenteurId === "bob");
    const charlie = r.parts.find((p) => p.detenteurId === "charlie");
    assert.ok(alice);
    assert.equal(alice.titres, 200);
    assert.equal(alice.voix, 200);
    assert.equal(alice.demembree, false);
    assert.ok(bob);
    assert.equal(bob.titres, 100);
    assert.equal(bob.voix, 100);
    assert.ok(charlie);
    assert.equal(charlie.titres, 700);
    assert.equal(r.titresNonRenseignes, 0);
    assert.equal(
      controlerExcedent({ etat: e, participations, groupes, aDate: "2026-01-01" }).length,
      0,
    );
  });

  it("régime statutaire : même attribution de vote que le légal par défaut", () => {
    assert.equal(votePourParticipation("nue_propriete", "statutaire"), "detenteur");
    assert.equal(votePourParticipation("usufruit", "statutaire"), "aucun");
    const e = etat({ id: "e", dateEffet: "2024-01-01", regimeVote: "statutaire" });
    const groupes: GroupeParticipation[] = [
      { id: "g1", categorieId: "cat-a", nature: "demembrement", nombreTitres: 100 },
    ];
    const participations: Participation[] = [
      {
        id: "u",
        societeId: "soc",
        detenteurId: "usufruitier",
        categorieId: "cat-a",
        nombreTitres: 100,
        mode: "usufruit",
        groupeId: "g1",
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "n",
        societeId: "soc",
        detenteurId: "nu",
        categorieId: "cat-a",
        nombreTitres: 100,
        mode: "nue_propriete",
        groupeId: "g1",
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "a",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 900,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
    ];
    const r = repartir({ etat: e, participations, groupes, aDate: "2026-01-01" });
    const nu = r.parts.find((p) => p.detenteurId === "nu");
    assert.ok(nu);
    assert.equal(nu.voix, 100);
    assert.equal(nu.demembree, true);
  });

  it("actions sans vote et droit de vote double", () => {
    const e = etat({
      id: "e",
      dateEffet: "2024-01-01",
      categories: [catA, catDouble, catSansVote],
      // 1000 + 100 + 200 = 1300 titres ; voix = 1000*1 + 100*2 + 200*0 = 1200
      montantCentimes: 130_000_00,
    });
    const participations: Participation[] = [
      {
        id: "1",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 1000,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "2",
        societeId: "soc",
        detenteurId: "bob",
        categorieId: "cat-d",
        nombreTitres: 100,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "3",
        societeId: "soc",
        detenteurId: "carole",
        categorieId: "cat-z",
        nombreTitres: 200,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
    ];
    const r = repartir({ etat: e, participations, groupes: [], aDate: "2026-01-01" });
    assert.equal(r.totalTitres, 1300);
    assert.equal(r.totalVoix, 1200);
    const alice = r.parts.find((p) => p.detenteurId === "alice");
    const bob = r.parts.find((p) => p.detenteurId === "bob");
    const carole = r.parts.find((p) => p.detenteurId === "carole");
    assert.equal(alice?.voix, 1000);
    assert.equal(bob?.voix, 200);
    assert.equal(carole?.voix, 0);
    // Droits de vote : Alice 1000/1200 ≈ 83,3 % ; Bob 200/1200 ≈ 16,7 %
    assert.equal(formaterPourcentage(1000, 1200), "83,3");
    assert.equal(formaterPourcentage(200, 1200), "16,7");
  });

  it("capital modifié dans le temps : participations filtrées par date", () => {
    const e = etat({ id: "e", dateEffet: "2020-01-01" });
    const participations: Participation[] = [
      {
        id: "old",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 1000,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2020-01-01",
        dateSortie: "2024-01-01",
      },
      {
        id: "new",
        societeId: "soc",
        detenteurId: "bob",
        categorieId: "cat-a",
        nombreTitres: 1000,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
    ];
    const avant = repartir({ etat: e, participations, groupes: [], aDate: "2023-06-01" });
    assert.equal(avant.parts[0]?.detenteurId, "alice");
    assert.equal(avant.titresNonRenseignes, 0);
    const apres = repartir({ etat: e, participations, groupes: [], aDate: "2024-06-01" });
    assert.equal(apres.parts[0]?.detenteurId, "bob");
  });

  it("ignore les participations d'une autre société (même libellé de catégorie)", () => {
    const e = etat({ id: "e", dateEffet: "2024-01-01" });
    const participations: Participation[] = [
      {
        id: "1",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 600,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "autre",
        societeId: "autre-soc",
        detenteurId: "bob",
        categorieId: "cat-a",
        nombreTitres: 900,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
    ];
    const r = repartir({ etat: e, participations, groupes: [], aDate: "2026-01-01" });
    assert.equal(r.parts.length, 1);
    assert.equal(r.parts[0]?.detenteurId, "alice");
    assert.equal(r.titresNonRenseignes, 400);
    assert.equal(controlerExcedent({ etat: e, participations, groupes: [], aDate: "2026-01-01" }).length, 0);
  });

  it("refus d'excédent avec message en français", () => {
    const e = etat({ id: "e", dateEffet: "2024-01-01" });
    const participations: Participation[] = [
      {
        id: "1",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 700,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "2",
        societeId: "soc",
        detenteurId: "bob",
        categorieId: "cat-a",
        nombreTitres: 400,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
    ];
    const exc = controlerExcedent({
      etat: e,
      participations,
      groupes: [],
      aDate: "2026-06-15",
    });
    assert.equal(exc.length, 1);
    assert.equal(exc[0]?.excedent, 100);
    assert.match(messageExcedent(exc[0]!), /15\/06\/2026|2026-06-15/);
    assert.match(messageExcedent(exc[0]!), /Actions ordinaires/);
    assert.match(messageExcedent(exc[0]!), /100/);
  });
});

describe("capital — mouvements datés", () => {
  it("liste états et entrées/sorties ; le plus récent en tête", () => {
    const e = etat({ id: "e1", dateEffet: "2024-01-01", source: "statuts" });
    const participations: Participation[] = [
      {
        id: "p1",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 600,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: "2025-06-01",
        origine: "souscription",
        source: "ordre de mouvement",
      },
    ];
    const mvts = mouvementsCapital({
      societeId: "soc",
      etats: [e],
      participations,
      noms: new Map([["alice", "Martin"]]),
    });
    assert.equal(mvts[0]?.date, "2025-06-01");
    assert.match(mvts[0]?.libelle ?? "", /Sortie/);
    assert.ok(mvts.some((m) => m.date === "2024-01-01" && /État du capital/.test(m.libelle)));
    assert.ok(mvts.some((m) => /Entrée/.test(m.libelle) && m.source === "ordre de mouvement"));
  });
});

describe("capital — lien associé dérivé", () => {
  it("une participation en cours produit un seul lien associé, sans les sorties", () => {
    const contacts = [
      { id: "alice", nom: "Martin", civilite: "Mme", prenoms: "Alice" },
      { id: "soc", nom: "SAS Essai", civilite: null, prenoms: null },
      { id: "bob", nom: "Bernard", civilite: "M.", prenoms: "Bob" },
    ];
    const participations: Participation[] = [
      {
        id: "1",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 600,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-01-01",
        dateSortie: null,
      },
      {
        id: "2",
        societeId: "soc",
        detenteurId: "alice",
        categorieId: "cat-a",
        nombreTitres: 50,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2024-06-01",
        dateSortie: null,
      },
      {
        id: "3",
        societeId: "soc",
        detenteurId: "bob",
        categorieId: "cat-a",
        nombreTitres: 100,
        mode: "pleine_propriete",
        groupeId: null,
        dateEntree: "2020-01-01",
        dateSortie: "2023-12-31",
      },
    ];
    const liens = liensAssociesDerives({
      participations,
      aDate: "2026-01-01",
      contacts,
    });
    assert.equal(liens.length, 1);
    assert.equal(liens[0]?.typeLien, "associe");
    assert.equal(liens[0]?.sourceId, "alice");
    assert.equal(liens[0]?.cibleId, "soc");
    assert.equal(liens[0]?.debut, "2024-01-01");
    assert.equal(liens[0]?.sourceNom, "Martin");
    assert.equal(liens[0]?.cibleNom, "SAS Essai");
  });
});
