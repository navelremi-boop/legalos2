import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SECTIONS_REGLAGES } from "../screens/sectionsReglages.ts";
import { messageSansTauxHoraire, resoudreTauxHoraire } from "./tauxHoraire.ts";

describe("taux horaire applicable à une saisie de temps", () => {
  it("le taux indiqué sur la saisie l'emporte sur tous les paramètres", () => {
    const resultat = resoudreTauxHoraire({
      saisiCentimes: 12_000,
      intervenantDossierCentimes: 11_000,
      dossierCentimes: 10_000,
      clientCentimes: 9_500,
      intervenantCentimes: 9_200,
      cabinetCentimes: 9_000,
      contexte: "formulaire",
    });
    assert.deepEqual(resultat, { ok: true, centimes: 12_000, origine: "saisie" });
  });

  it("précédence : intervenant sur le dossier bat dossier, client, intervenant et cabinet", () => {
    assert.deepEqual(
      resoudreTauxHoraire({
        intervenantDossierCentimes: 28_000,
        dossierCentimes: 25_000,
        clientCentimes: 22_000,
        intervenantCentimes: 20_000,
        cabinetCentimes: 15_000,
        contexte: "automatique",
      }),
      { ok: true, centimes: 28_000, origine: "intervenant_dossier" },
    );
  });

  it("précédence : dossier bat client, intervenant et cabinet", () => {
    assert.deepEqual(
      resoudreTauxHoraire({
        dossierCentimes: 25_000,
        clientCentimes: 22_000,
        intervenantCentimes: 20_000,
        cabinetCentimes: 15_000,
        contexte: "automatique",
      }),
      { ok: true, centimes: 25_000, origine: "dossier" },
    );
  });

  it("précédence : client bat taux général de l'intervenant et cabinet", () => {
    assert.deepEqual(
      resoudreTauxHoraire({
        clientCentimes: 22_000,
        intervenantCentimes: 20_000,
        cabinetCentimes: 15_000,
        contexte: "automatique",
      }),
      { ok: true, centimes: 22_000, origine: "client" },
    );
  });

  it("précédence : taux général de l'intervenant bat cabinet", () => {
    assert.deepEqual(
      resoudreTauxHoraire({
        intervenantCentimes: 20_000,
        cabinetCentimes: 15_000,
        contexte: "automatique",
      }),
      { ok: true, centimes: 20_000, origine: "intervenant" },
    );
  });

  it("sans taux plus précis, le dernier taux du cabinet s'applique", () => {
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
      assert.equal(
        resoudreTauxHoraire({
          saisiCentimes: invalide,
          intervenantDossierCentimes: invalide,
          dossierCentimes: invalide,
          clientCentimes: invalide,
          intervenantCentimes: invalide,
          cabinetCentimes: invalide,
          contexte: "formulaire",
        }).ok,
        false,
      );
    }
  });

  it("un taux invalide sur un niveau laisse la main au niveau suivant valide", () => {
    const resultat = resoudreTauxHoraire({
      saisiCentimes: -1,
      intervenantDossierCentimes: 0,
      dossierCentimes: Number.NaN,
      clientCentimes: null,
      intervenantCentimes: undefined,
      cabinetCentimes: 7_500,
      contexte: "automatique",
    });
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
