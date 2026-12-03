import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SECTIONS_REGLAGES } from "../screens/sectionsReglages.ts";
import { messageSansTauxHoraire, resoudreTauxHoraire } from "./tauxHoraire.ts";

describe("taux horaire applicable à une saisie de temps", () => {
  it("le taux indiqué sur la saisie l'emporte sur celui du cabinet", () => {
    const resultat = resoudreTauxHoraire({ saisiCentimes: 12_000, cabinetCentimes: 9_000, contexte: "formulaire" });
    assert.deepEqual(resultat, { ok: true, centimes: 12_000, origine: "saisie" });
  });

  it("sans taux sur la saisie, le dernier taux du cabinet s'applique", () => {
    for (const saisi of [undefined, null, 0]) {
      const resultat = resoudreTauxHoraire({ saisiCentimes: saisi, cabinetCentimes: 9_000, contexte: "automatique" });
      assert.deepEqual(resultat, { ok: true, centimes: 9_000, origine: "cabinet" });
    }
  });

  it("un taux présent seul sur la saisie est accepté", () => {
    assert.deepEqual(resoudreTauxHoraire({ saisiCentimes: 8_550, contexte: "formulaire" }), {
      ok: true,
      centimes: 8_550,
      origine: "saisie",
    });
  });

  it("essai négatif : aucun taux applicable, la saisie est refusée et le message dit où renseigner un taux", () => {
    for (const contexte of ["formulaire", "automatique"] as const) {
      const resultat = resoudreTauxHoraire({ saisiCentimes: null, cabinetCentimes: null, contexte });
      assert.equal(resultat.ok, false);
      if (resultat.ok) continue;
      assert.equal(resultat.message, messageSansTauxHoraire(contexte));
      assert.match(resultat.message, /Taux, euros par heure/u);
    }
    assert.equal(resoudreTauxHoraire({ contexte: "formulaire" }).ok, false);
  });

  it("essai négatif : un taux nul, négatif, décimal ou illisible n'est jamais retenu, ni remplacé par une valeur par défaut", () => {
    for (const invalide of [0, -6_000, 60.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(resoudreTauxHoraire({ saisiCentimes: invalide, cabinetCentimes: invalide, contexte: "formulaire" }).ok, false);
    }
  });

  it("un taux invalide sur la saisie laisse la main au taux valide du cabinet", () => {
    const resultat = resoudreTauxHoraire({ saisiCentimes: -1, cabinetCentimes: 7_500, contexte: "automatique" });
    assert.deepEqual(resultat, { ok: true, centimes: 7_500, origine: "cabinet" });
  });

  it("le message hors formulaire renvoie à l'écran Temps, pas à une section de Réglages qui n'est pas ouverte", () => {
    const message = messageSansTauxHoraire("automatique");
    assert.match(message, /écran Temps/u);
    for (const section of SECTIONS_REGLAGES.filter((s) => !s.disponible)) {
      assert.equal(message.includes(section.titre), false, `section non ouverte citée : ${section.titre}`);
      assert.equal(messageSansTauxHoraire("formulaire").includes(section.titre), false);
    }
  });
});
