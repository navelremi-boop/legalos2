#!/usr/bin/env node
/**
 * Serveur, corrections, point B : la plateforme agréée, sur l'instance locale réelle (API, Postgres, tâche de fond) et son
 * simulateur, puis dans l'application. Seule la réponse de la plateforme accepte ou rejette une facture ; une panne ne se
 * voit pas en erreur ; rien ne part deux fois, même API tuée entre l'envoi et l'écriture.
 *
 * Usage : node tests/recette/serveur-plateforme.mjs [--build] [--essais=recu,panne]
 */
import { spawnSync } from "node:child_process";
import { eprouverCliquer } from "./lib/cliquer.mjs";
import { choisirFacture, conduire, honoraires, jourParis, ouvrirPosteFacturation } from "./lib/cabinet-facturation.mjs";
import { norme } from "./lib/poste-essai.mjs";
import { creerSession, racineInstance, sleep, sqlServeur } from "./lib/poste-session.mjs";

const session = creerSession("serveur-plateforme");
const { ok } = session;
/** Deux tours du balayage de l'instance. */
const DEUX_TOURS_MS = 11_000;

function compose(...args) {
  const r = spawnSync(
    "docker",
    ["compose", "-p", "legalos-instance", "-f", "instance/docker-compose.yml", "--env-file", ".env", ...args],
    { cwd: racineInstance(), encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`docker compose ${args[0]} : ${String(r.stderr).slice(-200)}`);
}

async function recu(c) {
  const id = await c.facturer(honoraires(10_000));
  c.verifier("aucun dépôt demandé : aucun statut", (await c.statut(id)) === "nul");
  for (const cle of [`un-${id}`, `un-${id}`, `deux-${id}`]) {
    const r = await c.emettre(id, cle);
    c.verifier("émission sans erreur", r.status === 200, r.texte.slice(0, 200));
    c.verifier("reçue n'est pas acceptée", r.json.statut_pa === "deposee" && r.json.statut_pa_le !== null, r.json);
  }
  c.verifier("deux clés, un seul dépôt", (await c.plateforme(id)).demandes("depot").length === 1);
  const autre = await c.facturer(honoraires(12_000));
  const refus = await c.emettre(autre, `un-${id}`);
  c.verifier("clé d'une autre facture : 409", refus.status === 409, String(refus.status));
  c.verifier("rien n'est parti pour elle", (await c.plateforme(autre)).demandes("depot").length === 0 && (await c.statut(autre)) === "nul");
  const ensemble = await Promise.all(["a", "b", "c", "d"].map((n) => c.emettre(autre, `${n}-${autre}`)));
  c.verifier("quatre demandes ensemble : 200", ensemble.every((r) => r.status === 200), ensemble.map((r) => r.status));
  c.verifier("quatre demandes ensemble : un dépôt", (await c.plateforme(autre)).demandes("depot").length === 1);
  ok("recu : deposee sans jamais dire acceptee ; un seul dépôt ; clé d'une autre facture 409");
}

async function refus(c) {
  const id = await c.facturer(honoraires(10_000));
  await c.scenario(id, { scenario: "refuser", motif: "SIREN de l'acheteur\n inconnu" });
  const r = await c.emettre(id, `refus-${id}`);
  c.verifier("refus : 200, rejetee, motif et date", r.status === 200 && r.json.statut_pa === "rejetee" && r.json.statut_pa_motif === "SIREN de l'acheteur inconnu" && r.json.statut_pa_le !== null, r.json);
  await c.scenario(id, { scenario: "normal" });
  await c.hater(id);
  await sleep(DEUX_TOURS_MS);
  await c.emettre(id, `refus-${id}`);
  c.verifier("aucune nouvelle tentative de soi-même ni par la même clé", (await c.plateforme(id)).demandes("depot").length === 1);
  const reprise = await c.emettre(id, `reprise-${id}`);
  c.verifier("une clé nouvelle redépose", reprise.json.statut_pa === "deposee" && reprise.json.statut_pa_motif === null, reprise.json);
  ok("refus : rejetee avec son motif, sans nouvelle tentative ; une demande explicite redépose");
}

async function panne(c) {
  for (const statut of [503, 401]) {
    const id = await c.facturer(honoraires(10_000));
    await c.scenario(id, { scenario: "panne", statut });
    const r = await c.emettre(id, `panne-${id}`);
    c.verifier(`panne ${String(statut)} : 200, a_deposer`, r.status === 200 && r.json.statut_pa === "a_deposer", r.json);
    await c.scenario(id, { scenario: "normal" });
    // Aucun geste : la tâche de fond de l'instance reprend seule.
    await c.attendreStatut(id, "deposee");
    const vu = await c.plateforme(id);
    c.verifier("la reprise porte la même clé", new Set(vu.demandes("depot").map((d) => d.cle)).size === 1 && vu.demandes("depot").length >= 2, vu.demandes("depot"));
  }
  ok("panne : 200 et a_deposer, puis déposée par la tâche de fond, avec la même clé");
}

async function absente(c) {
  const conteneur = "legalos-recette-sans-pa";
  spawnSync("docker", ["rm", "-f", conteneur]);
  // Même image, même base, sans plateforme réglée.
  compose("run", "-d", "--rm", "--no-deps", "--name", conteneur, "-e", "PA_BASE_URL=", "-p", "127.0.0.1:18081:8080", "api");
  const id = await c.facturer(honoraires(10_000));
  try {
    const url = "http://127.0.0.1:18081";
    await c.attendre("instance sans plateforme démarrée", async () => (await fetch(`${url}/health`).catch(() => null))?.ok, 60_000);
    const appel = (chemin, corps) =>
      fetch(`${url}/factures/${id}/${chemin}`, {
        method: "POST",
        headers: { authorization: `Bearer ${c.jeton()}`, "content-type": "application/json" },
        body: JSON.stringify(corps),
      }).then(async (r) => ({ status: r.status, json: await r.json() }));
    const depot = await appel("emettre", { cle_idempotence: `absente-${id}` });
    c.verifier("sans plateforme : 200, a_deposer", depot.status === 200 && depot.json.statut_pa === "a_deposer", depot);
    c.verifier("la file le dit", (await sqlServeur(`SELECT erreur FROM file_plateforme WHERE facture_id = '${id}'`)) === "absente");
    const reglement = await appel("encaissements", { montant_centimes: 500, date_reglement: jourParis(), cle_idempotence: `absente-r-${id}` });
    c.verifier("sans plateforme : règlement 200", reglement.status === 200, reglement);
  } finally {
    spawnSync("docker", ["rm", "-f", conteneur]);
  }
  await c.attendreStatut(id, "deposee");
  await c.attendre("règlement transmis une fois la plateforme réglée", async () => (await c.plateforme(id)).fiche.encaissements.length === 1);
  ok("absente : dépôt et règlement en 200, transmis dès qu'une plateforme est réglée");
}

async function avis(c) {
  const [acceptee, rejetee, muette] = [await c.facturer(honoraires(10_000)), await c.facturer(honoraires(11_000)), await c.facturer(honoraires(12_000))];
  for (const id of [acceptee, rejetee, muette]) await c.emettre(id, `avis-${id}`);
  await sleep(DEUX_TOURS_MS);
  for (const id of [acceptee, rejetee, muette]) {
    c.verifier("pas de relecture à chaque tour", (await c.plateforme(id)).demandes("statuts").length === 0);
  }
  await c.scenario(acceptee, { scenario: "accepter" });
  await c.scenario(rejetee, { scenario: "rejeter", motif: "Destinataire inconnu de l'annuaire" });
  for (const id of [acceptee, rejetee, muette]) await c.hater(id);
  await c.attendreStatut(acceptee, "acceptee");
  await c.attendreStatut(rejetee, "rejetee");
  await c.attendre("dépôt sans avis relu", async () => (await c.plateforme(muette)).demandes("statuts").length === 1);
  c.verifier("motif et date du rejet", (await sqlServeur(`SELECT statut_pa_motif || (statut_pa_le IS NOT NULL)::text FROM factures WHERE id = '${rejetee}'`)) === "Destinataire inconnu de l'annuairetrue");
  await sleep(DEUX_TOURS_MS);
  for (const [id, attendu] of [[acceptee, "acceptee"], [rejetee, "rejetee"], [muette, "deposee"]]) {
    await c.hater(id === muette ? acceptee : id);
    c.verifier(`${attendu} : lue une fois, état tenu`, (await c.plateforme(id)).demandes("statuts").length === 1 && (await c.statut(id)) === attendu);
  }
  const lecture = Number(await sqlServeur(`SELECT ROUND(EXTRACT(EPOCH FROM prochaine_lecture_le - NOW())) FROM file_plateforme WHERE facture_id = '${muette}'`));
  c.verifier("la relecture suivante est espacée", lecture > 20 && lecture <= 60, String(lecture));
  await c.emettre(rejetee, `encore-${rejetee}`);
  c.verifier("un rejet après coup se redépose par une clé nouvelle", (await c.plateforme(rejetee)).demandes("depot").length === 2);
  ok("avis : acceptee et rejetee viennent de la relecture, espacée, qui cesse une fois l'avis rendu");
}

async function eReporting(c) {
  const contact_id = await c.creerClient("Martin", { particulier: true });
  const id = await c.facturer(honoraires(10_000), { contact_id, type_client: "particulier" });
  const r = await c.emettre(id, `e-report-${id}`);
  c.verifier("particulier : transmis, deposee", r.status === 200 && r.json.statut_pa === "deposee", r.json);
  await c.hater(id);
  await sleep(DEUX_TOURS_MS);
  const vu = await c.plateforme(id);
  c.verifier("un e-reporting, aucun dépôt, aucune relecture", vu.demandes("e-reporting").length === 1 && vu.demandes("depot").length === 0 && vu.demandes("statuts").length === 0);
  ok("e-reporting : deposee une fois transmis, jamais acceptee, jamais relu");
}

async function coupure(c) {
  const id = await c.facturer(honoraires(10_000));
  await c.scenario(id, { scenario: "coupure" });
  const r = await c.emettre(id, `coupure-${id}`);
  c.verifier("connexion coupée après réception : 200", r.status === 200 && r.json.statut_pa === "a_deposer", r.json);
  await c.attendreStatut(id, "deposee");
  const vu = await c.plateforme(id);
  c.verifier("deux demandes de même clé, une fiche", vu.demandes("depot").length === 2 && new Set(vu.demandes("depot").map((d) => d.cle)).size === 1 && vu.fiche.id !== undefined);

  const tuee = await c.facturer(honoraires(11_000));
  await c.scenario(tuee, { scenario: "lenteur", delai_ms: 20_000 });
  const lente = await c.emettre(tuee, `tuee-${tuee}`);
  c.verifier("plateforme lente : réponse sans l'attendre", lente.status === 200 && lente.json.statut_pa === "a_deposer", lente.json);
  const fiche = (await c.plateforme(tuee)).fiche?.id;
  c.verifier("la plateforme a gardé le dépôt, l'API ne le sait pas", fiche !== undefined && (await c.statut(tuee)) === "a_deposer");
  compose("kill", "api");
  try {
    await c.scenario(tuee, { scenario: "normal" });
  } finally {
    compose("up", "-d", "--wait", "--no-deps", "api");
  }
  await c.attendreStatut(tuee, "deposee", 90_000);
  const apres = await c.plateforme(tuee);
  c.verifier("API tuée : même clé, même fiche, un seul envoi enregistré", new Set(apres.demandes("depot").map((d) => d.cle)).size === 1 && apres.demandes("depot").length === 2 && apres.fiche.id === fiche && (await sqlServeur(`SELECT count(*) FROM envois_plateforme WHERE facture_id = '${tuee}'`)) === "1", apres.demandes("depot"));
  ok("coupure : après réception, ou API tuée entre l'envoi et l'écriture, aucun doublon");
}

async function reprise(c) {
  c.verifier(
    "aucune « acceptee » que la plateforme n'ait dite",
    (await sqlServeur("SELECT count(*) FROM factures f WHERE statut_pa = 'acceptee' AND NOT EXISTS (SELECT 1 FROM file_plateforme p WHERE p.facture_id = f.id AND p.genre = 'depot' AND p.lectures > 0)")) === "0",
  );
  c.verifier(
    "tout dépôt d'avant la file est dans la file",
    (await sqlServeur("SELECT count(*) FROM envois_plateforme e WHERE NOT EXISTS (SELECT 1 FROM file_plateforme p WHERE p.facture_id = e.facture_id)")) === "0",
  );
  ok("reprise : les dépôts d'avant sont deposee et relus");
}

async function application(c, postes) {
  const cas = { nul: await c.facturer(honoraires(10_000)) };
  for (const [nom, reglage] of [
    ["a_deposer", { scenario: "panne" }],
    ["deposee", { scenario: "normal" }],
    ["acceptee", { scenario: "accepter" }],
    ["rejetee", { scenario: "rejeter", motif: "Destinataire inconnu de l'annuaire" }],
  ]) {
    cas[nom] = await c.facturer(honoraires(10_000));
    await c.scenario(cas[nom], reglage);
    await c.emettre(cas[nom], `app-${cas[nom]}`);
    if (nom === "acceptee" || nom === "rejetee") {
      await c.hater(cas[nom]);
      await c.attendreStatut(cas[nom], nom);
    }
  }
  const poste = await ouvrirPosteFacturation(session, c, { prefixe: "pla", port: 9411 });
  postes.push(poste);
  await eprouverCliquer(poste.send);
  await poste.clic("[data-testid=nav-facturation]");
  await poste.clic("[data-testid=facturation-onglet-factures]");
  const le = norme(new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "numeric", month: "long", year: "numeric" }).format(new Date())).replace(/^1 /, "1er ");
  for (const [nom, phrase] of [
    ["nul", "Plateforme agréée : aucun dépôt demandé."],
    ["a_deposer", "Plateforme agréée : envoi en attente, retenté automatiquement."],
    ["deposee", `Plateforme agréée : reçue le ${le}, aucun avis de sa part.`],
    ["acceptee", `Plateforme agréée : acceptée le ${le}.`],
    ["rejetee", `Plateforme agréée : rejetée le ${le}. Motif : Destinataire inconnu de l'annuaire`],
  ]) {
    await poste.attendre(`facture ${nom} synchronisée`, async () => (await poste.sqlite(`SELECT statut_pa FROM factures WHERE id = '${cas[nom]}'`))[0]?.statut_pa === (nom === "nul" ? null : nom), 60_000);
    await choisirFacture(poste, cas[nom], "À encaisser");
    await poste.attendre(`l'écran dit « ${phrase} »`, async () => (await poste.texteDe("[data-testid=facturation-plateforme]")) === phrase, 15_000);
  }
  const attendu = Number(await sqlServeur(
    `SELECT count(*) FROM factures WHERE cabinet_id = '${c.cabinet}' AND statut = 'validee' AND (statut_pa = 'rejetee' OR (type = 'facture' AND (statut_pa IS NULL OR statut_pa = 'a_deposer')))`,
  ));
  await poste.clic("[data-testid=facturation-onglet-tableau]");
  await poste.attendre(`Tableau de bord : ${String(attendu)} à regarder`, async () => (await poste.texteDe("[data-testid=facturation-kpi-pa]")).includes(`${String(attendu)} à regarder`), 15_000);
  ok("application : l'état, sa date et le motif d'un rejet arrivent sur le poste et se lisent sur la facture");
}

await conduire(session, "serveur-plateforme", [
  ["recu", recu],
  ["refus", refus],
  ["panne", panne],
  ["absente", absente],
  ["avis", avis],
  ["e-reporting", eReporting],
  ["coupure", coupure],
  ["reprise", reprise],
  ["application", application],
]);
