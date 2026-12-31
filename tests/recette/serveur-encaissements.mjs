#!/usr/bin/env node
/**
 * Serveur, corrections, points C et « encours et avoirs » : le règlement d'une facture, sur l'instance locale réelle et la
 * plateforme simulée, puis dans l'application. Date obligatoire et jamais future, ventilation exacte, jamais plus que le
 * reste dû, une seule transmission, et un même reste dû partout.
 *
 * Usage : node tests/recette/serveur-encaissements.mjs [--build] [--essais=date,application]
 */
import { randomUUID } from "node:crypto";
import { eprouverCliquer } from "./lib/cliquer.mjs";
import { choisirFacture, conduire, honoraires, jourParis, ouvrirPosteFacturation } from "./lib/cabinet-facturation.mjs";
import { norme } from "./lib/poste-essai.mjs";
import { creerSession, sleep, sqlServeur } from "./lib/poste-session.mjs";

const session = creerSession("serveur-encaissements");
const { ok } = session;
const DEUX_TOURS_MS = 11_000;

const enregistres = (id) =>
  sqlServeur(`SELECT COALESCE(string_agg(montant_centimes || '@' || COALESCE(date_reglement::text, 'nulle'), ',' ORDER BY cree_le, id), '') FROM facture_encaissements WHERE facture_id = '${id}'`);
const transmissions = (id) =>
  sqlServeur(`SELECT COALESCE(string_agg(COALESCE(transmission, 'nulle'), ',' ORDER BY cree_le, id), '') FROM facture_encaissements WHERE facture_id = '${id}'`);

async function date(c) {
  const id = await c.facturer(honoraires(10_000));
  for (const fausse of [undefined, "", "31/12/2026", "2026-02-30", jourParis(1)]) {
    const r = await c.encaisser(id, 100, fausse, `date-${String(fausse)}-${id}`.replaceAll("/", "-"));
    c.verifier(`date « ${String(fausse)} » : 400`, r.status === 400 && r.texte.includes("date du règlement"), `${String(r.status)} ${r.texte.slice(0, 160)}`);
  }
  c.verifier("rien d'enregistré", (await enregistres(id)) === "");
  for (const bonne of [jourParis(-30), jourParis()]) {
    const r = await c.encaisser(id, 100, bonne, `date-${bonne}-${id}`);
    c.verifier(`date ${bonne} : 200`, r.status === 200, r.texte.slice(0, 160));
  }
  c.verifier("dates enregistrées", (await enregistres(id)) === `100@${jourParis(-30)},100@${jourParis()}`, await enregistres(id));
  ok("date : obligatoire, valide, jamais future, antérieure à l'émission admise");
}

async function ventilation(c) {
  // 270,50 € taxés + 54,10 € de TVA + 13 € de débours = 337,60 €.
  const id = await c.facturer([
    { libelle: "Consultation", nature: "honoraires", montant_ht_centimes: 25_000 },
    { libelle: "Droit de plaidoirie", nature: "debours", montant_ht_centimes: 1_300 },
    { libelle: "Reprographie", nature: "frais", montant_ht_centimes: 2_050 },
  ]);
  await c.emettre(id, `ventilation-${id}`);
  const jour = jourParis(-2);
  for (const montant of [10_000, 10_001, 13_759]) {
    const r = await c.encaisser(id, montant, jour, `part-${String(montant)}-${id}`);
    c.verifier("règlement partiel", r.status === 200, r.texte.slice(0, 160));
  }
  const recus = (await c.plateforme(id)).fiche.encaissements.map((e) => [e.montant_centimes, e.date_reglement, ...e.ventilation.map((p) => `${String(p.taux_tva_bp)}:${String(p.montant_centimes)}`)].join(" "));
  const attendus = [`10000 ${jour} 2000:9615 null:385`, `10001 ${jour} 2000:9616 null:385`, `13759 ${jour} 2000:13229 null:530`];
  c.verifier("date, montant et ventilation reçus par la plateforme", recus.join("|") === attendus.join("|"), recus);
  c.verifier("transmis", (await transmissions(id)) === "transmis,transmis,transmis");
  ok("ventilation : la plateforme reçoit la date et les parts, dont la somme est exacte");
}

async function cles(c) {
  const [id, autre] = [await c.facturer(honoraires(10_000)), await c.facturer(honoraires(10_000))];
  await c.emettre(id, `cles-${id}`);
  const cle = `regle-${id}`;
  for (let i = 0; i < 2; i += 1) c.verifier("même contenu : 200", (await c.encaisser(id, 5_000, jourParis(), cle)).status === 200);
  for (const [facture, montant, jour, quoi] of [[id, 4_000, jourParis(), "montant"], [id, 5_000, jourParis(-1), "date"], [autre, 5_000, jourParis(), "facture"]]) {
    const r = await c.encaisser(facture, montant, jour, cle);
    c.verifier(`même clé, autre ${quoi} : 409`, r.status === 409, String(r.status));
  }
  c.verifier("un seul règlement", (await enregistres(id)) === `5000@${jourParis()}` && (await enregistres(autre)) === "");
  c.verifier("une seule transmission", (await c.plateforme(id)).demandes("encaissement").length === 1);
  ok("clés : rejeu sans effet, autre contenu 409");
}

async function plafond(c) {
  const id = await c.facturer(honoraires(10_000));
  const trop = await c.encaisser(id, 12_001, jourParis(), `trop-${id}`);
  c.verifier("au-delà du reste dû : 409 avec ce reste", trop.status === 409 && norme(trop.json.message).includes("120,00 €"), trop.texte);
  for (let tour = 0; tour < 5; tour += 1) {
    const facture = await c.facturer(honoraires(10_000));
    const reponses = await Promise.all(["a", "b", "c"].map((n) => c.encaisser(facture, 8_000, jourParis(), `${n}-${facture}`)));
    const statuts = reponses.map((r) => r.status).sort().join();
    c.verifier("règlements simultanés : un seul passe", statuts === "200,409,409" && (await enregistres(facture)) === `8000@${jourParis()}`, statuts);
  }
  const provision = await c.facturer(honoraires(10_000), { acompte: true });
  c.verifier("provision réglée", (await c.encaisser(provision, 12_000, jourParis(), `prov-${provision}`)).status === 200);
  const finale = await c.facturer(honoraires(20_000));
  const dela = await c.encaisser(finale, 12_001, jourParis(), `trop-${finale}`);
  c.verifier("la provision imputée réduit le reste dû", dela.status === 409 && norme(dela.json.message).includes("120,00 €"), dela.texte);
  ok("plafond : jamais plus que le reste dû, règlements simultanés et provision compris");
}

async function panne(c) {
  const id = await c.facturer(honoraires(10_000));
  await c.emettre(id, `panne-${id}`);
  await c.scenario(id, { scenario: "panne" });
  const r = await c.encaisser(id, 5_000, jourParis(), `panne-r-${id}`);
  c.verifier("plateforme en panne : 200", r.status === 200, r.texte.slice(0, 160));
  const ensemble = await sqlServeur(`SELECT count(*) FROM facture_encaissements e JOIN file_plateforme f ON f.encaissement_id = e.id WHERE e.facture_id = '${id}' AND f.cree_le = e.cree_le AND f.etat = 'en_attente'`);
  c.verifier("règlement et envoi à faire dans la même transaction", ensemble === "1", ensemble);
  await c.scenario(id, { scenario: "normal" });
  await c.attendre("transmis par la tâche de fond", async () => (await transmissions(id)) === "transmis");
  await c.hater(id);
  await sleep(DEUX_TOURS_MS);
  c.verifier("gardé une fois", (await c.plateforme(id)).fiche.encaissements.length === 1);

  const refuse = await c.facturer(honoraires(10_000));
  await c.emettre(refuse, `refus-${refuse}`);
  await c.scenario(refuse, { scenario: "refuser", motif: "Montant illisible" });
  c.verifier("règlement refusé par la plateforme : 200, gardé", (await c.encaisser(refuse, 100, jourParis(), `refus-r-${refuse}`)).status === 200);
  c.verifier("le refus est consigné", (await transmissions(refuse)) === "refuse");
  ok("panne : le règlement est enregistré, sa transmission suit, une seule fois ; un refus est consigné");
}

async function attente(c) {
  const id = await c.facturer(honoraires(10_000));
  c.verifier("règlement avant tout dépôt : 200", (await c.encaisser(id, 5_000, jourParis(), `avant-${id}`)).status === 200);
  // Ligne d'avant la date obligatoire : nulle, jamais inventée ni transmise.
  await sqlServeur(`INSERT INTO facture_encaissements (id, facture_id, montant_centimes, cle_idempotence) VALUES ('${randomUUID()}', '${id}', 100, 'ancien-${id}')`);
  await sleep(DEUX_TOURS_MS);
  c.verifier("il attend la facture", (await c.plateforme(id)).demandes("encaissement").length === 0);
  await c.emettre(id, `apres-${id}`);
  await c.attendre("il part après elle", async () => (await c.plateforme(id)).fiche.encaissements.length === 1);
  await sleep(DEUX_TOURS_MS);
  c.verifier("l'ancien n'est pas retransmis", (await c.plateforme(id)).fiche.encaissements.length === 1 && (await enregistres(id)) === `5000@${jourParis()},100@nulle`, await enregistres(id));
  ok("attente : un règlement part après sa facture ; un règlement ancien, sans date, ne part pas");
}

async function avoirs(c) {
  const id = await c.facturer(honoraires(10_000));
  const avoir = await c.avoirDe(id);
  for (const [piece, quoi] of [[avoir, "avoir"], [id, "facture annulée"]]) {
    const r = await c.encaisser(piece, 100, jourParis(), `avoir-${piece}`);
    c.verifier(`${quoi} : 409`, r.status === 409, `${String(r.status)} ${r.texte.slice(0, 160)}`);
  }
  await c.api("POST", "/messagerie/modeles", { id: randomUUID(), nom: "Premier rappel", objet: "Facture {{numero}}", corps_html: "<p>Reste {{reste}}</p>", ordre: 10 });
  const due = await c.facturer(honoraires(10_000));
  c.verifier("une facture due se relance", (await c.apiBrute("POST", `/factures/${due}/relances/apercu`)).status === 200);
  const relance = await c.apiBrute("POST", `/factures/${id}/relances/apercu`);
  c.verifier("une facture annulée ne se relance pas", relance.status === 400, `${String(relance.status)} ${relance.texte.slice(0, 160)}`);
  ok("avoirs : rien à régler ni à relancer sur un avoir ou une facture annulée");
}

const centimes = (texte) => Number(norme(texte).replace(/[^\d,-]/g, "").replace(",", ""));

async function application(c, postes) {
  // Client à part, pour des sommes connues : 120 € dus, 600 € annulés par avoir.
  const nom = `Verger ${session.marque}`;
  const contact_id = await c.creerClient(nom);
  const due = await c.facturer(honoraires(10_000), { contact_id });
  const annulee = await c.facturer(honoraires(50_000), { contact_id });
  await c.avoirDe(annulee);
  const encoursServeur = () =>
    sqlServeur(`SELECT COALESCE(SUM(GREATEST(0, f.montant_ttc_centimes - f.provisions_imputees_centimes
      - COALESCE((SELECT SUM(montant_centimes) FROM facture_encaissements WHERE facture_id = f.id), 0)
      - COALESCE((SELECT SUM(montant_ttc_centimes) FROM factures a WHERE a.facture_origine_id = f.id), 0))), 0)
      FROM factures f WHERE f.cabinet_id = '${c.cabinet}' AND f.type = 'facture' AND f.statut = 'validee'`).then(Number);

  const poste = await ouvrirPosteFacturation(session, c, { prefixe: "enc", port: 9413 });
  postes.push(poste);
  await eprouverCliquer(poste.send);
  await poste.attendre("l'avoir et son origine sur le poste", async () => (await poste.sqlite(`SELECT id FROM factures WHERE facture_origine_id = '${annulee}'`)).length === 1, 60_000);
  await poste.clic("[data-testid=nav-facturation]");
  const lireEncours = async () => centimes(await poste.js(`document.querySelector("[data-testid=facturation-encours-total] .facturation-kpi-v")?.textContent ?? ""`));
  const verifierEncours = async (quand) => {
    const attendu = await encoursServeur();
    await poste.attendre(`encours ${quand} : ${String(attendu)}`, async () => (await lireEncours()) === attendu, 60_000);
  };
  await verifierEncours("à l'ouverture");

  await poste.clic("[data-testid=facturation-onglet-factures]");
  await choisirFacture(poste, annulee, "Annulée");
  await poste.attendre("facture annulée", async () => (await poste.texteDe("[data-testid=facturation-apercu]")).includes("Annulée"), 15_000);
  c.verifier("rien à encaisser sur une facture annulée", !(await poste.present("[data-testid=facturation-ouvrir-encaissement]")));

  await choisirFacture(poste, due, "À encaisser");
  await poste.clic("[data-testid=facturation-ouvrir-encaissement]");
  await poste.taper("[data-testid=facturation-encais-montant]", "500");
  await poste.clic("[data-testid=facturation-encais-confirmer]");
  await poste.attendre("un montant trop fort est refusé, avec le reste dû", async () => {
    const message = await poste.texteDe("[data-testid=facturation-message]");
    return message.includes("dépasse le reste dû") && message.includes("120,00 €");
  }, 15_000);
  c.verifier("rien d'enregistré", (await enregistres(due)) === "");
  await poste.taper("[data-testid=facturation-encais-montant]", "50");
  await poste.clic("[data-testid=facturation-encais-confirmer]");
  await poste.attendre("encaissement confirmé", async () => (await poste.texteDe("[data-testid=facturation-message]")) === "Encaissement enregistré.", 15_000);
  c.verifier("le poste envoie la date du jour", (await enregistres(due)) === `5000@${jourParis()}`, await enregistres(due));
  await poste.attendre("le reste dû suit", async () => (await poste.texteDe("[data-testid=facturation-apercu]")).includes("Reste dû70,00 €"), 60_000);
  await poste.clic("[data-testid=facturation-onglet-tableau]");
  await verifierEncours("après le règlement");

  await poste.clic("[data-testid=nav-contacts]");
  await poste.clic(`[data-testid=contacts-ligne][data-contact-id="${contact_id}"]`, { delaiMs: 30_000 });
  await poste.clic("[data-testid=contacts-onglet-factures]");
  await poste.attendre("fiche contact : même encours, avoir déduit", async () => {
    const tuile = (n) => poste.texteDe(`[data-testid=contacts-facture-${n}]`);
    return (await tuile("encours")).includes("70 €") && (await tuile("facture")).includes("120 €");
  }, 30_000);
  const etats = await poste.js(`[...document.querySelectorAll("[data-testid=contacts-facture]")].map((l) => l.lastElementChild.textContent)`);
  c.verifier("états de la fiche contact", etats.map(norme).sort().join() === ["Annulée", "Avoir", "Partiellement payée"].join(), etats);
  ok("application : date du jour envoyée, trop-perçu refusé avec le reste dû, encours égal partout");
}

await conduire(session, "serveur-encaissements", [
  ["date", date],
  ["ventilation", ventilation],
  ["cles", cles],
  ["plafond", plafond],
  ["panne", panne],
  ["attente", attente],
  ["avoirs", avoirs],
  ["application", application],
]);
