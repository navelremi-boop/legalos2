import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  derniersElements,
  encaisseParDossier,
  etapesProcedure,
  nomsParties,
  nonLusParDossier,
  texteFacturation,
} from "./apercuDossier.ts";

describe("aperçu d'un dossier", () => {
  it("place l'étape courante entre les étapes faites et les suivantes", () => {
    const etapes = etapesProcedure("contentieux", "instruction");
    assert.deepEqual(
      etapes.map((etape) => [etape.libelle, etape.etat]),
      [
        ["Ouverture", "fait"],
        ["Instruction", "cours"],
        ["Plaidoirie", "futur"],
        ["Jugement", "futur"],
        ["Exécution", "futur"],
        ["Clos", "futur"],
      ],
    );
  });

  it("garde les trois éléments les plus récents", () => {
    const gardes = derniersElements([
      { id: "a", genre: "mail", titre: "Ancien", quand: "2026-01-01" },
      { id: "b", genre: "piece", titre: "Récent", quand: "2026-10-01" },
      { id: "c", genre: "facture", titre: "Milieu", quand: "2026-06-01" },
      { id: "d", genre: "mail", titre: "Dernier", quand: "2026-10-28" },
    ]);
    assert.deepEqual(
      gardes.map((element) => element.id),
      ["d", "b", "c"],
    );
  });

  it("compte les mails non lus d'un dossier", () => {
    const comptes = nonLusParDossier([
      { dossier_id: "a", lu: 0 },
      { dossier_id: "a", lu: 1 },
      { dossier_id: "a", lu: 0 },
      { dossier_id: null, lu: 0 },
    ]);
    assert.equal(comptes.get("a"), 2);
    assert.equal(comptes.has("b"), false);
  });

  it("sépare le client de l'adversaire", () => {
    assert.deepEqual(
      nomsParties([
        { role: "client", nom: "SAS Ferrand" },
        { role: "adversaire", nom: "SARL Duclos" },
        { role: "confrere", nom: "Me Roux" },
      ]),
      { client: "SAS Ferrand", adversaire: "SARL Duclos" },
    );
  });

  it("additionne les encaissements des factures validées de chaque dossier", () => {
    const totaux = encaisseParDossier([
      { dossierId: "a", statut: "validee", encaisseCentimes: 5_000 },
      { dossierId: "a", statut: "validee", encaisseCentimes: 2_500 },
      { dossierId: "a", statut: "brouillon", encaisseCentimes: 9_900 },
      { dossierId: "b", statut: "validee", encaisseCentimes: 0 },
      { dossierId: null, statut: "validee", encaisseCentimes: 100 },
    ]);
    assert.deepEqual([...totaux], [["a", 7_500], ["b", 0]]);
  });

  it("dit le temps non facturé, le facturé et l'encaissé", () => {
    const simple = (texte: string) => texte.replace(/[\u00a0\u202f]/gu, " ");
    assert.equal(
      simple(texteFacturation({ nonFactureMinutes: 45, factureCentimes: 22_000, encaisseCentimes: 7_500 })),
      "0 h 45 non facturées, 220,00 € facturés HT, 75,00 € encaissés TTC",
    );
    assert.equal(simple(texteFacturation(undefined)), "0 h non facturées, 0,00 € facturés HT, 0,00 € encaissés TTC");
  });
});
