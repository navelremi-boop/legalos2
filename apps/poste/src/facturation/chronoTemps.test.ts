import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  avancerChrono,
  basculerPause,
  choisirDossierChrono,
  chronoArrete,
  demarrerChrono,
  demanderArret,
  libellePhaseChrono,
  mettreEnPause,
  minutesConfirmees,
  repondreInterruption,
  reprendreChrono,
  secondesChrono,
  type EtatChrono,
  type TransitionChrono,
} from "./chronoTemps.ts";
import { texteInterruption } from "./texteInterruption.ts";
import { filtrerSaisies, grouperParJour, resumeTemps, voletTemps, type SaisieTemps } from "./listeTemps.ts";

const DEBUT = Date.parse("2026-12-29T13:02:00Z");
const MINUTE = 60_000;
/** Joue des transitions, chacune à son heure en minutes depuis le départ. */
const jouer = (...etapes: [number, TransitionChrono][]): EtatChrono =>
  etapes.reduce((etat, [minutes, transition]) => transition(etat, DEBUT + minutes * MINUTE), chronoArrete());
const minutes = (etat: EtatChrono) => secondesChrono(etat) / 60;

describe("chronomètre", () => {
  it("passe en pause, puis confirme l'arrêt en minutes", () => {
    let etat = jouer([0, demarrerChrono("d1")], [2, basculerPause]);
    assert.equal(etat.phase, "pause");
    assert.equal(minutes(avancerChrono(etat, DEBUT + 60 * MINUTE)), 2);
    etat = demanderArret(etat, DEBUT + 60 * MINUTE);
    assert.equal(etat.phase, "confirmation");
    assert.equal(minutesConfirmees({ ...etat, accumuleMs: 30_000 }), 1);
    assert.equal(minutesConfirmees({ ...etat, accumuleMs: 90_000 }), 2);
    assert.equal(reprendreChrono(etat, DEBUT).phase, "en-cours");
    assert.equal(chronoArrete().phase, "arrete");
  });

  it("mesure entre deux heures lues : peu importe le nombre de battements", () => {
    const rares = jouer([0, demarrerChrono("d")], [4, avancerChrono], [8, avancerChrono]);
    const nombreux = jouer([0, demarrerChrono("d")], ...Array.from({ length: 80 }, (_, i): [number, TransitionChrono] => [(i + 1) / 10, avancerChrono]));
    assert.equal(minutes(rares), 8);
    assert.equal(minutes(nombreux), 8);
    assert.deepEqual(rares.interruptions, []);
  });

  it("cinq minutes sans battement ne sont pas une interruption, une seconde de plus en est une", () => {
    assert.equal(jouer([0, demarrerChrono("d")], [5, avancerChrono]).interruptions.length, 0);
    const etat = jouer([0, demarrerChrono("d")], [5 + 1 / 60, avancerChrono]);
    assert.deepEqual(etat.interruptions, [{ debut: DEBUT, fin: DEBUT + 5 * MINUTE + 1_000 }]);
  });

  it("l'interruption est comptée d'abord, et reste demandée jusqu'à la réponse", () => {
    const etat = jouer([0, demarrerChrono("d")], [2, avancerChrono], [12, avancerChrono], [13, avancerChrono]);
    assert.equal(minutes(etat), 13);
    assert.equal(etat.interruptions.length, 1);
    const comptee = repondreInterruption(true)(etat, DEBUT + 13 * MINUTE);
    assert.equal(minutes(comptee), 13);
    const retiree = repondreInterruption(false)(etat, DEBUT + 13 * MINUTE);
    assert.equal(minutes(retiree), 3);
    assert.deepEqual([comptee.interruptions, retiree.interruptions], [[], []]);
    assert.equal(minutes(avancerChrono(retiree, DEBUT + 14 * MINUTE)), 4, "le compte continue ensuite");
  });

  it("arrêté au réveil avant tout battement : l'interruption est demandée aussi", () => {
    for (const arret of [demanderArret, basculerPause, mettreEnPause]) {
      const etat = jouer([0, demarrerChrono("d")], [20, arret]);
      assert.equal(etat.interruptions.length, 1);
      assert.equal(minutes(etat), 20);
      assert.equal(minutes(repondreInterruption(false)(etat, DEBUT + 90 * MINUTE)), 0);
    }
  });

  it("deux interruptions : une réponse chacune, dans l'ordre", () => {
    const etat = jouer([0, demarrerChrono("d")], [1, avancerChrono], [11, avancerChrono], [12, avancerChrono], [32, avancerChrono]);
    assert.equal(etat.interruptions.length, 2);
    const apres = repondreInterruption(false)(etat, DEBUT + 32 * MINUTE);
    assert.equal(minutes(apres), 22);
    assert.equal(minutes(repondreInterruption(false)(apres, DEBUT + 32 * MINUTE)), 2);
    assert.equal(minutes(repondreInterruption(true)(apres, DEBUT + 32 * MINUTE)), 22);
  });

  it("horloge reculée : jamais négatif, rien n'est retiré, puis le compte reprend", () => {
    const recule = jouer([0, demarrerChrono("d")], [4, avancerChrono], [-120, avancerChrono]);
    assert.equal(minutes(recule), 4);
    assert.equal(minutes(avancerChrono(recule, DEBUT - 117 * MINUTE)), 7);
    assert.equal(minutes(jouer([0, demarrerChrono("d")], [4, avancerChrono], [-120, basculerPause])), 4);
    assert.equal(minutes(jouer([0, demarrerChrono("d")], [-120, demanderArret])), 0);
    assert.deepEqual(recule.interruptions, []);
  });

  it("dossier choisi de nouveau : le temps ne change pas", () => {
    const etat = jouer([0, demarrerChrono("perdu")], [3, avancerChrono], [3, choisirDossierChrono("autre")]);
    assert.equal(etat.dossierId, "autre");
    assert.equal(minutes(etat), 3);
  });

  it("nomme l'interruption par ses heures de Paris, et ses jours quand ils diffèrent", () => {
    const texte = (debut: string, fin: string) =>
      texteInterruption({ debut: Date.parse(debut), fin: Date.parse(fin) }).replace(/[\u00a0\u202f]/gu, " ");
    assert.equal(texte("2026-12-29T13:02:10Z", "2026-12-29T13:12:40Z"), "de 14 h 02 à 14 h 12");
    assert.equal(texte("2026-12-28T17:02:00Z", "2026-12-29T08:05:00Z"), "du 28 décembre à 18 h 02 au 29 décembre à 9 h 05");
  });
});

function saisie(partiel: Partial<SaisieTemps> & Pick<SaisieTemps, "id" | "jour">): SaisieTemps {
  return {
    minutes: 30,
    libelle: "note",
    dossierId: "d",
    dossierNom: "Dossier",
    intervenantId: "moi",
    tauxCentimesHeure: 22_000,
    htCentimes: 11_000,
    etat: "libre",
    facturable: true,
    ...partiel,
  };
}

describe("liste des saisies", () => {
  const lignes = [
    saisie({ id: "a", jour: "2026-10-28", etat: "facturee", intervenantId: "autre" }),
    saisie({ id: "b", jour: "2026-10-28" }),
    saisie({ id: "c", jour: "2026-10-20" }),
  ];

  it("filtre facturées, non facturées et mes temps", () => {
    assert.deepEqual(
      filtrerSaisies(lignes, "facturees", "cabinet", "moi").map((l) => l.id),
      ["a"],
    );
    assert.deepEqual(
      filtrerSaisies(lignes, "non-facturees", "moi", "moi").map((l) => l.id),
      ["b", "c"],
    );
  });

  it("groupe par jour et résume les sept derniers jours", () => {
    const groupes = grouperParJour(filtrerSaisies(lignes, "toutes", "cabinet", "moi"));
    assert.equal(groupes[0]?.jour, "2026-10-28");
    assert.equal(groupes[0]?.minutes, 60);
    assert.deepEqual(resumeTemps(lignes, "2026-10-28"), {
      nonFactureMinutes: 60,
      septJoursMinutes: 60,
    });
    const volet = voletTemps(lignes, "2026-10-28");
    assert.equal(volet.jours.length, 7);
    assert.equal(volet.jours[6]?.jour, "2026-10-28");
    assert.equal(volet.nonFactureMinutes, 60);
  });

  it("n'affiche qu'un état à la fois", () => {
    assert.equal(libellePhaseChrono("pause"), "Chronomètre en pause");
    assert.equal(libellePhaseChrono("en-cours"), "Chronomètre en cours");
    assert.equal(libellePhaseChrono("pause").includes("en cours"), false);
    assert.equal(libellePhaseChrono("en-cours").includes("pause"), false);
  });
});
