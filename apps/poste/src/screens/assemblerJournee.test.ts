import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assemblerAgenda,
  libelleHeure,
  libelleProchainRendezVous,
  ligneMail,
  ligneTemps,
  minutesDepuisLibelle,
  partAnneau,
} from "./assemblerJournee.ts";
import { libelleEcart } from "../agenda/aSurveiller.ts";
import type { LigneAgenda } from "../agenda/lireAgenda.ts";

function element(id: string, debut: string, reste: Partial<LigneAgenda> = {}): LigneAgenda {
  return {
    id,
    dossier_id: "d1",
    type_element: "echeance",
    titre: `Élément ${id}`,
    debut,
    rappel_le: null,
    note: null,
    origine_calcul: null,
    jours_calcul: null,
    mois_calcul: null,
    annees_calcul: null,
    augmentation_mois: null,
    debut_manuel: 0,
    fait_le: null,
    cree_le: null,
    ...reste,
  };
}
const DOSSIER = { nom: "Ferrand Métal", chemise: "kraft", reference: "2026-042" } as const;
const assembler = (lignes: LigneAgenda[], aujourdhui: string) => assemblerAgenda(lignes, () => DOSSIER, aujourdhui);

describe("la journée", () => {
  it("marque Calculé seulement les délais du moteur", () => {
    const { delais } = assembler(
      [element("1", "2026-01-26T09:00", { origine_calcul: "2026-01-06" }), element("2", "2026-01-27T09:00")],
      "2026-01-21",
    );
    assert.deepEqual(delais.map((delai) => [delai.calcule, delai.jours]), [[true, 5], [false, 6]]);
    assert.equal(libelleEcart(5), "dans 5 jours");
    assert.equal(libelleEcart(1), "dans 1 jour");
    assert.equal(libelleHeure(9, 30), "9 h 30");
    assert.equal(minutesDepuisLibelle("14 h 00"), 14 * 60);
    assert.equal(libelleProchainRendezVous(9 * 60, [14 * 60]).replaceAll("\u00a0", " "), "Prochain rendez-vous dans 5 h");
    assert.equal(libelleProchainRendezVous(15 * 60, [9 * 60 + 30, 14 * 60]), "Plus de rendez-vous aujourd'hui");
    assert.ok(partAnneau(0) > partAnneau(30));
    assert.equal(partAnneau(-12), 1);
  });

  it("propose le classement en un clic quand un dossier est suggéré", () => {
    const avec = ligneMail({
      id: "m1",
      objet: "Pièces",
      expediteur: "a@example.com",
      suggestionDossierId: "d1",
    });
    assert.deepEqual(avec.classer, { messageId: "m1", dossierId: "d1" });
    const sans = ligneMail({
      id: "m2",
      objet: "Autre",
      expediteur: "b@example.com",
      suggestionDossierId: null,
    });
    assert.equal(sans.classer, undefined);
    assert.equal(
      ligneMail({ id: "m3", objet: "Pièces", expediteur: "c@example.com", suggestionDossierId: "d1", extrait: "  Jointes. " }).extrait,
      "Jointes.",
    );
    assert.equal(
      ligneMail({ id: "m4", objet: "Vide", expediteur: "d@example.com", suggestionDossierId: null, extrait: "   " }).extrait,
      undefined,
    );
  });

  it("distingue le temps tiré d'un mail de celui tiré de l'agenda", () => {
    assert.equal(ligneTemps({ id: "t1", libelle: "Lecture", minutes: 6, origine: "mail" }).meta, "Relevé sur vos mails");
    assert.equal(
      ligneTemps({ id: "t2", libelle: "Audience", minutes: 30, origine: "agenda" }).meta,
      "Relevé sur votre agenda",
    );
  });

  it("la date affichée et le nombre de jours restent d'accord au changement de mois et d'heure", () => {
    const cas = [
      ["2026-10-28", "2026-10-30", 2, "échéance le 30 oct."],
      ["2026-09-30", "2026-10-02", 2, "échéance le 2 oct."],
      ["2026-01-31", "2026-02-01", 1, "échéance le 1er févr."],
      ["2026-10-24", "2026-10-26", 2, "échéance le 26 oct."],
      ["2026-03-28", "2026-03-30", 2, "échéance le 30 mars"],
    ] as const;
    for (const [page, date, jours, libelle] of cas) {
      const delai = assembler([element("a", `${date}T09:00`)], page).delais[0];
      assert.equal(delai?.jours, jours);
      assert.equal(delai.meta, libelle);
      assert.equal(delai.jour, date);
    }
  });

  it("« Aujourd'hui » suit l'heure, et laisse les échéances aux délais", () => {
    const jour = "2026-10-28";
    const { audiences, delais, autresDelais } = assembler(
      [
        element("soir", `${jour}T16:00`, { type_element: "rendez_vous" }),
        element("matin", `${jour}T09:30`, { type_element: "audience" }),
        element("tache", `${jour}T18:00`, { type_element: "tache", fait_le: "2026-10-28T08:00:00Z" }),
        element("echeance", `${jour}T09:00`, { type_element: "tache", origine_calcul: "2026-10-01" }),
        element("demain", "2026-10-29T09:00", { type_element: "audience" }),
      ],
      jour,
    );
    assert.deepEqual(audiences.map((ligne) => [ligne.id, ligne.heure, ligne.faite]), [
      ["matin", "9 h 30", false],
      ["soir", "16 h 00", false],
      ["tache", undefined, true],
    ]);
    assert.deepEqual(delais.map((ligne) => [ligne.id, ligne.meta]), [["echeance", "échéance le 28 oct."], ["demain", "audience le 29 oct."]]);
    assert.equal(autresDelais, 0);
  });
});
