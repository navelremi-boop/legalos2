import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  abandonner,
  champsDevances,
  EDITION_VIDE,
  instantsDeSaisie,
  libelleRappel,
  RAPPEL_GARDE,
  saisieDe,
  saisieEnCours,
  saisieNouvelle,
  toucher,
  type ElementModifiable,
} from "./saisieElement.ts";

const AUDIENCE: ElementModifiable = {
  titre: "Audience",
  debut: "2026-12-22T08:00:00.000Z",
  rappel_le: "2026-12-22T07:00:00.000Z",
  note: null,
};
const lisible = (texte: string | null) => texte?.replaceAll(/[\s\u00a0\u202f]/gu, " ") ?? null;

describe("saisie d'un élément d'agenda", () => {
  it("« Modifier » montre la date, l'heure de Paris et le rappel", () => {
    assert.deepEqual(saisieDe(AUDIENCE), { titre: "Audience", jour: "2026-12-22", heure: "09:00", rappel: "60", note: "" });
  });

  it("une date illisible se corrige : date et heure vides, et refus de les laisser vides", () => {
    const saisie = saisieDe({ ...AUDIENCE, debut: "30/12/2026 14 h", rappel_le: "1 heure avant" });
    assert.deepEqual([saisie.jour, saisie.heure, saisie.rappel], ["", "", "60"]);
    const actuel = { debut: "30/12/2026 14 h", rappel_le: "1 heure avant" };
    assert.throws(() => instantsDeSaisie(saisie, actuel), /illisible/u);
    assert.deepEqual(instantsDeSaisie({ ...saisie, jour: "2026-12-30", heure: "14:00" }, actuel), {
      debut: "2026-12-30T13:00:00.000Z",
      rappelLe: "2026-12-30T12:00:00.000Z",
    });
  });

  it("le rappel suit la date quand elle change", () => {
    const saisie = { ...saisieDe(AUDIENCE), jour: "2026-12-30", heure: "14:00" };
    assert.deepEqual(instantsDeSaisie(saisie, AUDIENCE), { debut: "2026-12-30T13:00:00.000Z", rappelLe: "2026-12-30T12:00:00.000Z" });
  });

  it("changer le titre ne réécrit ni la date ni le rappel", () => {
    const actuel = { debut: "2026-10-25T00:30:00Z", rappel_le: "2026-10-24T23:30:00Z" };
    // 2 h 30 existe deux fois cette nuit-là : l'instant d'origine est gardé.
    assert.deepEqual(instantsDeSaisie(saisieDe({ ...AUDIENCE, ...actuel }), actuel), { debut: actuel.debut, rappelLe: actuel.rappel_le });
  });

  it("un jour avant vaut 24 heures, même la nuit du changement d'heure", () => {
    const saisie = { ...saisieNouvelle(), jour: "2026-10-25", rappel: "1440" };
    assert.deepEqual(instantsDeSaisie(saisie), { debut: "2026-10-25T08:00:00.000Z", rappelLe: "2026-10-24T08:00:00.000Z" });
    assert.equal(saisieDe({ ...AUDIENCE, debut: "2026-10-25T08:00:00.000Z", rappel_le: "2026-10-24T08:00:00.000Z" }).rappel, "1440");
  });

  it("un rappel hors de la liste est gardé et montré tel quel", () => {
    const rappel_le = "2026-12-20T08:00:00.000Z";
    const saisie = saisieDe({ ...AUDIENCE, rappel_le });
    assert.equal(saisie.rappel, RAPPEL_GARDE);
    assert.equal(lisible(libelleRappel(AUDIENCE.debut, rappel_le, 2026)), "Le 20 décembre à 9 h 00");
    assert.equal(instantsDeSaisie({ ...saisie, jour: "2026-12-30" }, { ...AUDIENCE, rappel_le }).rappelLe, rappel_le);
  });

  it("enlever le rappel, et le dire", () => {
    assert.equal(instantsDeSaisie({ ...saisieDe(AUDIENCE), rappel: "" }, AUDIENCE).rappelLe, null);
    assert.equal(libelleRappel(AUDIENCE.debut, null, 2026), null);
    assert.equal(libelleRappel(AUDIENCE.debut, AUDIENCE.rappel_le, 2026), "1 heure avant");
    assert.equal(libelleRappel(AUDIENCE.debut, "bientôt", 2026), "Rappel illisible");
  });
});

describe("un autre poste change l'élément pendant la saisie", () => {
  const ouverte = saisieDe(AUDIENCE);
  /** L'audience avancée de 9 h à 8 h par un confrère. */
  const avancee = { ...AUDIENCE, debut: "2026-12-22T07:00:00.000Z", rappel_le: "2026-12-22T06:00:00.000Z" };

  it("la date non reprise suit l'autre poste, et n'est pas réécrite", () => {
    const edition = toucher(EDITION_VIDE, ouverte, { titre: "Audience de plaidoirie" });
    const saisie = saisieEnCours(edition, saisieDe(avancee));
    assert.deepEqual([saisie.titre, saisie.heure], ["Audience de plaidoirie", "08:00"]);
    assert.deepEqual(champsDevances(edition, saisieDe(avancee)), []);
    assert.deepEqual(instantsDeSaisie(saisie, avancee), { debut: avancee.debut, rappelLe: avancee.rappel_le });
  });

  it("la date reprise des deux côtés est signalée, puis gardée ou abandonnée", () => {
    const edition = toucher(EDITION_VIDE, ouverte, { heure: "14:00" });
    assert.deepEqual(champsDevances(edition, ouverte), []);
    assert.deepEqual(champsDevances(edition, saisieDe(avancee)), ["heure"]);
    assert.equal(saisieEnCours(edition, saisieDe(avancee)).heure, "14:00");
    const rendue = abandonner(edition, ["heure"]);
    assert.equal(saisieEnCours(rendue, saisieDe(avancee)).heure, "08:00");
    assert.deepEqual(champsDevances(rendue, saisieDe(avancee)), []);
  });

  it("reprendre l'heure garde le jour affiché, même si l'autre poste change le jour", () => {
    const edition = toucher(EDITION_VIDE, ouverte, { heure: "14:00" });
    const reportee = saisieDe({ ...AUDIENCE, debut: "2026-12-23T08:00:00.000Z" });
    assert.equal(saisieEnCours(edition, reportee).jour, "2026-12-22");
    assert.deepEqual(champsDevances(edition, reportee), ["jour"]);
  });

  it("la même valeur choisie des deux côtés n'est pas un conflit", () => {
    const edition = toucher(EDITION_VIDE, ouverte, { heure: "08:00" });
    assert.deepEqual(champsDevances(edition, saisieDe(avancee)), []);
  });
});

it("un rappel gardé après la date de l'élément le dit", () => {
  assert.equal(
    lisible(libelleRappel(AUDIENCE.debut, "2026-12-23T08:00:00.000Z", 2026)),
    "Le 23 décembre à 9 h 00, après la date de l'élément",
  );
});
