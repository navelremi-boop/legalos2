import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assemblerChrono, DEBUT_MAIL, type LigneFacture, type LigneMail, type LignesChrono } from "./assemblerChrono.ts";

const MAINTENANT = new Date("2026-10-10T10:00:00Z");
const mail = (extra: Partial<LigneMail>): LigneMail => ({
  id: "m",
  objet: "Pièces",
  expediteur: "Me Clément Vasseur <c.vasseur@cabinet-vasseur.example>",
  destinataires_texte: "julien@marchal.example",
  pieces_texte: "",
  debut_texte: "Cher Confrère,\n\nVoici les pièces.",
  dossier_imap: "INBOX",
  cree_le: "2026-10-09T07:12:00Z",
  ...extra,
});
const facture = (extra: Partial<LigneFacture>): LigneFacture => ({
  id: "f",
  numero: "142",
  type: "facture",
  statut: "validee",
  objet: "Provision sur honoraires",
  montant_ttc_centimes: 240_000,
  encaisse_centimes: 0,
  impute_centimes: 0,
  annule_centimes: 0,
  irrecouvrable: 0,
  date_emission: "2026-09-19",
  date_echeance: "2026-10-19",
  ...extra,
});
const seul = (lignes: Partial<LignesChrono>) => {
  const [item, ...reste] = assemblerChrono({ mails: [], adresses: ["Julien@Marchal.example"], pieces: [], brouillons: [], factures: [], ...lignes }, MAINTENANT);
  assert.ok(item !== undefined && reste.length === 0);
  return item;
};
const simple = (texte: string | undefined) => (texte ?? "").replace(/[\u00a0\u202f]/gu, " ");

describe("chrono d'un dossier", () => {
  it("mail reçu : expéditeur, texte et pièces jointes, sans badge", () => {
    const item = seul({ mails: [mail({ pieces_texte: "Bordereau n° 4.pdf\nPièce 14.pdf\n" })] });
    assert.equal(item.badge, undefined);
    assert.equal(simple(item.heure), "9 h 12");
    assert.equal(item.apercu.qui, "Me Clément Vasseur");
    assert.equal(item.apercu.sousTitre, "c.vasseur@cabinet-vasseur.example");
    assert.deepEqual(item.apercu.corps, ["Cher Confrère,", "Voici les pièces."]);
    assert.deepEqual(item.apercu.piecesJointes, ["Bordereau n° 4.pdf", "Pièce 14.pdf"]);
  });

  it("un texte coupé à la lecture finit par des points de suspension", () => {
    assert.equal(seul({ mails: [mail({ debut_texte: "a".repeat(DEBUT_MAIL) })] }).apercu.corps?.at(-1)?.at(-1), "…");
  });

  it("mail reçu d'une boîte du cabinet : reçu, avec son expéditeur", () => {
    const item = seul({ mails: [mail({ expediteur: "Accueil <julien@marchal.example>", destinataires_texte: "moi@marchal.example" })] });
    assert.deepEqual([item.badge, item.apercu.qui], [undefined, "Accueil"]);
  });

  it("mail envoyé : copie rangée dans « Envoyés » ou partie d'une boîte du poste, jamais un brouillon", () => {
    const parti = { expediteur: "julien@marchal.example", destinataires_texte: "Me Lucas Garnier <l.garnier@etude.example>" };
    for (const dossier_imap of ["Sent", "Archives"]) {
      const item = seul({ mails: [mail({ ...parti, dossier_imap })] });
      assert.equal(item.badge, "Envoyé");
      assert.equal(item.metadonnees, "À Me Lucas Garnier");
    }
    assert.equal(seul({ mails: [mail({ dossier_imap: "Sent" })] }).badge, "Envoyé");
    // Copie classée d'un envoi : le serveur ne lui donne ni dossier ni destinataires.
    const copie = seul({ mails: [mail({ ...parti, destinataires_texte: null })] });
    assert.deepEqual([copie.badge, copie.metadonnees], ["Envoyé", "Destinataire inconnu"]);
    assert.equal(seul({ mails: [mail({ ...parti, dossier_imap: "Drafts" })] }).badge, undefined);
  });

  it("facture validée : montants, part encaissée et badge", () => {
    const partielle = seul({ factures: [facture({ encaisse_centimes: 120_000 })] });
    assert.equal(partielle.titre, "Facture 142, Provision sur honoraires");
    assert.equal(partielle.badge, "Validée");
    assert.equal(partielle.apercu.progres, 0.5);
    assert.deepEqual(partielle.apercu.chiffres?.map((c) => simple(c.valeur)), ["2 400,00 €", "1 200,00 €", "1 200,00 €"]);
    assert.equal(partielle.apercu.encart.titre, "Payée en partie");
    const soldee = seul({ factures: [facture({ encaisse_centimes: 250_000 })] });
    assert.equal(soldee.badge, "Encaissée");
    assert.equal(soldee.apercu.progres, 1);
  });

  it("avoir : validé, sans encaissement ni barre", () => {
    const item = seul({ factures: [facture({ type: "avoir", montant_ttc_centimes: -12_000 })] });
    assert.equal(item.badge, "Validée");
    assert.equal(item.apercu.qui, "Avoir 142");
    assert.equal(item.apercu.progres, undefined);
    assert.equal(item.apercu.chiffres?.length, 1);
  });

  it("du plus récent au plus ancien, tous types mêlés", () => {
    const items = assemblerChrono({
      mails: [mail({})],
      adresses: [],
      pieces: [{ id: "p", nom: "Bail.pdf", cree_le: "2026-10-10 08:00:00+00" }],
      brouillons: [{ id: "b", libelle: "Étude", ht_centimes: 5_000, cree_le: "2026-08-01T08:00:00Z" }],
      factures: [facture({})],
    }, MAINTENANT);
    assert.deepEqual(items.map(({ id }) => id), ["piece-p", "mail-m", "facture-f", "facture-b"]);
    assert.deepEqual(items.map(({ periode }) => periode), ["aujourdhui", "cette-semaine", "plus-tot", "plus-tot"]);
    assert.deepEqual(items.map(({ heure }) => simple(heure)), ["10 h 00", "9 h 12", "", "1er août"]);
    assert.deepEqual(items.map(({ apercu }) => simple(apercu.quand)), ["Aujourd'hui, 10 h 00", "Hier, 9 h 12", "19 sept.", "samedi 1er août, 10 h 00"]);
  });
});
