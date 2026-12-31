import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { agregerMontantsParDossier } from "./aFacturer.ts";
import { etatSaisie, resumeTemps, voletTemps, type SaisieTemps } from "./listeTemps.ts";
import { calculerNonFacture, minutesDeTemps } from "./nonFacture.ts";
import { synthetiserTableauDeBord, type DiligenceRegistre, type FactureTableau } from "./tableauDeBord.ts";

/**
 * Trois dossiers calculés à la main, à 250,00 € de l'heure (consigne du 22/12/2026, point 1).
 * A : 1 h libre (250,00 €) et 30 min facturées (125,00 €) ; facturé 125,00 € ; rentabilité 125 / 375 = 33 %.
 * B : entièrement facturé, 2 h (500,00 €) ; facturé 450,00 € ; rentabilité 450 / 500 = 90 %.
 * C : 1 h 30 libre (375,00 €), 30 min non facturables (125,00 €), 1 h réservée (250,00 €), un forfait de frais de
 *     80,00 € ; facturé 400,00 € moins un avoir de 100,00 € (le brouillon de 990,00 € ne compte pas) ;
 *     rentabilité 300 / 750 = 40 %.
 * Non facturé : A 1 h et 250,00 € ; B rien ; C 1 h 30 et 455,00 € ; cabinet 2 h 30 et 705,00 €.
 */
function ligne(
  dossierId: string,
  minutes: number,
  htCentimes: number,
  etat = "libre",
  facturable = true,
): DiligenceRegistre {
  return { dossierId, minutes, htCentimes, etat, facturable };
}

const registre: DiligenceRegistre[] = [
  ligne("a", 60, 25_000),
  ligne("a", 30, 12_500, "facturee"),
  ligne("b", 120, 50_000, "facturee"),
  ligne("c", 90, 37_500),
  ligne("c", 30, 12_500, "libre", false),
  ligne("c", 60, 25_000, "reservee"),
  ligne("c", 0, 8_000),
];

/** Montants positifs pour un avoir aussi, comme l'instance les enregistre. */
function facture(id: string, dossierId: string, ht: number, statut = "validee", type = "facture"): FactureTableau {
  return {
    id,
    dossierId,
    montantHtCentimes: ht,
    montantTtcCentimes: ht,
    encaisseCentimes: 0,
    irrecouvrable: false,
  imputeCentimes: 0,
  annuleCentimes: 0,
    clientNom: "Client fictif",
    type,
    statut,
    dateEmission: "2026-10-02",
  };
}

const factures = [
  facture("f1", "a", 12_500),
  facture("f2", "b", 45_000),
  facture("f3", "c", 40_000),
  facture("f4", "c", 10_000, "validee", "avoir"),
  facture("f5", "c", 99_000, "brouillon"),
];

function saisie(l: DiligenceRegistre, rang: number): SaisieTemps {
  return {
    id: `s${String(rang)}`,
    jour: "2026-10-05",
    minutes: l.minutes,
    libelle: "note",
    dossierId: l.dossierId,
    dossierNom: l.dossierId,
    intervenantId: "moi",
    tauxCentimesHeure: 25_000,
    htCentimes: l.htCentimes,
    etat: l.etat,
    facturable: l.facturable,
  };
}

describe("non facturé", () => {
  it("ne compte que les diligences libres et facturables, en minutes et en montant", () => {
    const { total, parDossier } = calculerNonFacture(registre);
    assert.deepEqual(total, { minutes: 150, htCentimes: 70_500 });
    assert.deepEqual(parDossier.get("a"), { minutes: 60, htCentimes: 25_000 });
    assert.equal(parDossier.has("b"), false);
    assert.deepEqual(parDossier.get("c"), { minutes: 90, htCentimes: 45_500 });
  });

  it("ne donne des minutes qu'au temps passé", () => {
    assert.equal(minutesDeTemps("temps_passe", 90_000), 90);
    assert.equal(minutesDeTemps("forfait", 1_000), 0);
    assert.equal(minutesDeTemps(null, 90_000), 0);
  });

  it("donne le même total à l'écran Temps, à « À facturer » et au Tableau de bord", () => {
    const saisies = registre.map(saisie);
    const volet = voletTemps(saisies, "2026-10-05");
    assert.equal(volet.nonFactureMinutes, 150);
    assert.equal(volet.nonFactureCentimes, 70_500);
    assert.equal(resumeTemps(saisies, "2026-10-05").nonFactureMinutes, 150);

    const aFacturer = agregerMontantsParDossier(registre);
    assert.equal([...aFacturer.values()].reduce((somme, montant) => somme + montant, 0), 70_500);

    const synthese = synthetiserTableauDeBord(
      factures,
      registre,
      { debut: "2026-10-01", fin: "2026-10-31" },
      "2026-10-05",
    );
    assert.equal(synthese.diligences.minutesTemps, 150);
    assert.equal(synthese.diligences.valeurHtCentimes, 70_500);
    assert.equal(synthese.diligences.nombreDossiers, 2);
  });
});

describe("état affiché d'une saisie", () => {
  it("ne donne l'état « à facturer » qu'à ce que le total compte", () => {
    assert.equal(etatSaisie({ etat: "libre", facturable: true }), "a-facturer");
    assert.equal(etatSaisie({ etat: "libre", facturable: false }), "non-facturable");
    assert.equal(etatSaisie({ etat: "reservee", facturable: true }), "reserve");
    assert.equal(etatSaisie({ etat: "facturee", facturable: true }), "facture");
  });
});

describe("rentabilité", () => {
  it("un avoir total ramène le facturé et la rentabilité à zéro", () => {
    const synthese = synthetiserTableauDeBord(
      [facture("v", "d", 50_000), facture("w", "d", 50_000, "validee", "avoir")],
      [ligne("d", 120, 50_000)],
      { debut: "2026-10-01", fin: "2026-10-31" },
      "2026-10-05",
    );
    assert.equal(synthese.factureHtCentimes, 0);
    assert.equal(synthese.rentabiliteDossiers[0]?.factureHtCentimes, 0);
    assert.equal(synthese.rentabiliteDossiers[0]?.pourcentage, 0);
    assert.equal(synthese.rentabiliteClients[0]?.factureHtCentimes, 0);
  });

  it("rapporte le facturé HT à la valeur de tout le temps passé, dossier entièrement facturé compris", () => {
    const synthese = synthetiserTableauDeBord(
      factures,
      registre,
      { debut: "2026-10-01", fin: "2026-10-31" },
      "2026-10-05",
    );
    const parDossier = Object.fromEntries(
      synthese.rentabiliteDossiers.map((r) => [
        r.dossierId,
        [r.factureHtCentimes, r.valeurTempsCentimes, r.pourcentage],
      ]),
    );
    assert.deepEqual(parDossier, {
      a: [12_500, 37_500, 33],
      b: [45_000, 50_000, 90],
      c: [30_000, 75_000, 40],
    });
  });
});
