import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { syntheseFactures, statutFacture, tuilesFactures, type FactureFiche } from "../contacts/historiqueFiche.ts";
import { assemblerChrono, type LigneFacture } from "../coque/chrono/assemblerChrono.ts";
import { encoursParAnciennete } from "./encours.ts";
import { libelleStatutFacture } from "./factureAffichage.ts";
import * as tableau from "./tableauDeBord.ts";

/**
 * Un même jeu lu par le Tableau de bord, la liste, le dossier et la fiche contact : une facture due (120 €), une facture
 * annulée par son avoir, et une facture finale de 360 € dont 120 € de provision imputée et 40 € réglés. Reste dû : 320 €.
 */
const JOUR = "2026-12-31";
const COMMUN = {
  statut: "validee",
  irrecouvrable: false,
  encaisseCentimes: 0,
  imputeCentimes: 0,
  annuleCentimes: 0,
  dateEmission: "2026-10-01",
  dateEcheance: "2026-10-31",
  clientNom: "Martin",
  dossierId: "d",
};
const piece = (id: string, montantTtcCentimes: number, reste: Partial<tableau.FactureTableau> = {}) => ({
  ...COMMUN,
  id,
  numero: id,
  type: "facture",
  montantTtcCentimes,
  montantHtCentimes: (montantTtcCentimes * 10) / 12,
  ...reste,
});
const DUE = piece("1", 12_000);
const ANNULEE = piece("2", 60_000, { annuleCentimes: 60_000 });
const AVOIR = piece("3", 60_000, { type: "avoir" });
const FINALE = piece("4", 36_000, { imputeCentimes: 12_000, encaisseCentimes: 4_000 });
const PIECES = [DUE, ANNULEE, AVOIR, FINALE];
const ENCOURS = 32_000;

const fiche = (f: (typeof PIECES)[number]): FactureFiche => ({
  id: f.id,
  reference: f.numero,
  dateIso: f.dateEmission,
  objet: null,
  ttcCentimes: f.montantTtcCentimes,
  avoir: f.type === "avoir",
  encaisseCentimes: f.encaisseCentimes,
  imputeCentimes: f.imputeCentimes,
  annuleCentimes: f.annuleCentimes,
  brouillon: false,
});
const ligne = (f: (typeof PIECES)[number]): LigneFacture => ({
  id: f.id,
  numero: f.numero,
  type: f.type,
  statut: f.statut,
  objet: null,
  montant_ttc_centimes: f.montantTtcCentimes,
  encaisse_centimes: f.encaisseCentimes,
  impute_centimes: f.imputeCentimes,
  annule_centimes: f.annuleCentimes,
  irrecouvrable: 0,
  date_emission: f.dateEmission,
  date_echeance: f.dateEcheance,
});
const simple = (texte: string) => texte.replace(/[\u00a0\u202f]/gu, " ");
const filtrees = (filtre: tableau.FiltreFactures) =>
  PIECES.filter((f) => tableau.factureCorrespondFiltre(f, filtre, JOUR)).map((f) => f.id);

describe("encours et avoirs", () => {
  it("Tableau de bord : un avoir n'est pas dû, une facture annulée sort, une provision imputée se déduit", () => {
    assert.equal(encoursParAnciennete(PIECES, JOUR).totalCentimes, ENCOURS);
    const synthese = tableau.synthetiserTableauDeBord(PIECES, [], { debut: "2026-10-01", fin: "2026-10-31" }, JOUR);
    assert.equal(synthese.encours.totalCentimes, ENCOURS);
    assert.deepEqual(synthese.rentabiliteClients.map((c) => c.encoursCentimes), [ENCOURS]);
  });

  it("liste : la facture annulée n'est ni à encaisser, ni en retard, ni encaissée", () => {
    assert.deepEqual(filtrees("a-encaisser"), ["1", "4"]);
    assert.deepEqual(filtrees("en-retard"), ["1", "4"]);
    assert.deepEqual(filtrees("encaissees"), []);
    assert.deepEqual(PIECES.map(libelleStatutFacture), ["À encaisser", "Annulée", "Avoir", "Payée en partie"]);
    assert.equal(libelleStatutFacture({ ...FINALE, encaisseCentimes: 24_000 }), "Encaissée");
  });

  it("fiche contact : même encours, avoir déduit du facturé, états exacts", () => {
    const fiches = PIECES.map(fiche);
    assert.equal(syntheseFactures(fiches).encoursCentimes, ENCOURS);
    assert.equal(syntheseFactures(fiches).factureCentimes, 48_000);
    assert.equal(simple(tuilesFactures(fiches)[2]?.montant ?? ""), "320 €");
    assert.deepEqual(fiches.map(statutFacture), ["attente", "annulee", "avoir", "partielle"]);
  });

  it("dossier : reste dû nul sur la facture annulée, provision montrée sur la finale", () => {
    const items = assemblerChrono(
      { mails: [], adresses: [], pieces: [], brouillons: [], factures: PIECES.map(ligne) },
      new Date("2026-12-31T10:00:00Z"),
    );
    const chiffres = (id: string) =>
      items
        .find((item) => item.id === `facture-${id}`)
        ?.apercu.chiffres?.map((c) => [c.libelle, simple(c.valeur)]);
    assert.deepEqual(chiffres("2")?.at(-1), ["Reste dû", "0,00 €"]);
    assert.deepEqual(chiffres("4"), [
      ["Montant TTC", "360,00 €"],
      ["Provisions imputées", "120,00 €"],
      ["Encaissé", "40,00 €"],
      ["Reste dû", "200,00 €"],
    ]);
    assert.equal(items.find((item) => item.id === "facture-2")?.apercu.encart.titre, "Annulée");
  });

  it("plateforme à regarder : rejets et refus de toute pièce, dépôts manquants des seules factures", () => {
    const etat = (reste: object) => ({
      type: "facture",
      statut: "validee",
      irrecouvrable: false,
      statutPa: null,
      reglementRefuse: null,
      ...reste,
    });
    const compte = (reste: object) => tableau.compterPlateformeARegarder([etat(reste)]);
    assert.equal(compte({}), 1);
    assert.equal(compte({ statutPa: "a_deposer" }), 1);
    assert.equal(compte({ statutPa: "rejetee" }), 1);
    assert.equal(compte({ statutPa: "rejetee", type: "avoir" }), 1);
    assert.equal(compte({ statutPa: "deposee", reglementRefuse: "date" }), 1);
    for (const reste of [
      { statutPa: "deposee" },
      { statutPa: "acceptee" },
      { type: "avoir" },
      { irrecouvrable: true },
      { statut: "brouillon" },
    ]) {
      assert.equal(compte(reste), 0, JSON.stringify(reste));
    }
  });
});
