#!/usr/bin/env node
/**
 * Facturation, suite — première tranche : B16 (honoraire de résultat) à la préparation.
 * API + Postgres réel (instance locale 8088 par défaut, déjà migrée 078).
 * Usage : node tests/recette/facturation-suite.mjs
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { demoAccessToken } from "./lib/demo-auth.mjs";
import { sirenDepuis, tvaFr } from "./lib/essais-facturation.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const instance = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8088";
const api = process.env.LEGALOS_API_URL ?? `${instance.replace(/\/$/, "")}/api`;
const conteneurPsql = process.env.LEGALOS_PSQL_CONTENEUR;

const MSG_SANS_PRINCIPAL =
  "Un honoraire de résultat n'est accepté qu'en complément d'un honoraire principal (temps passé ou forfait).";
const MSG_SANS_CONVENTION =
  "Un honoraire de résultat n'est accepté que si une convention d'honoraires du dossier le prévoit en mode résultat et est signée.";

function fail(message) {
  console.error(`facturation-suite: FAIL — ${message}`);
  process.exit(1);
}

function ok(etape) {
  console.log(`facturation-suite: ${etape}`);
}

function sqlServeur(requete) {
  return new Promise((resolve) => {
    const psql = ["psql", "-U", "legalos", "-d", "legalos", "-tAc", requete];
    const child = spawn(
      "docker",
      conteneurPsql
        ? ["exec", conteneurPsql, ...psql]
        : [
            "compose",
            "-f",
            "instance/docker-compose.yml",
            "--env-file",
            ".env",
            "exec",
            "-T",
            "postgres",
            ...psql,
          ],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.on("exit", (code) => {
      resolve({ code: code ?? 1, out: out.trim(), err: err.trim() });
    });
  });
}

async function sql(requete) {
  const r = await sqlServeur(requete);
  if (r.code !== 0) fail(`psql: ${r.err || r.out}`.slice(0, 300));
  return r.out;
}

async function jsonFetch(jeton, chemin, opts = {}) {
  const reponse = await fetch(`${api}${chemin}`, {
    ...opts,
    headers: {
      authorization: `Bearer ${jeton}`,
      "content-type": "application/json",
      ...(opts.headers ?? {}),
    },
    signal: AbortSignal.timeout(60_000),
  });
  const texte = await reponse.text();
  let corps = null;
  try {
    corps = texte ? JSON.parse(texte) : null;
  } catch {
    corps = texte;
  }
  return { statut: reponse.status, corps, texte };
}

async function attendreSante() {
  const cible = process.env.LEGALOS_API_URL ? `${api}/health` : `${instance}/health`;
  for (let i = 0; i < 30; i += 1) {
    const s = await fetch(cible).catch(() => null);
    if (s?.ok) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  fail(`instance injoignable (${cible})`);
}

async function creerDossier(jeton, nom) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/dossiers", {
    method: "POST",
    body: JSON.stringify({
      id,
      nom,
      chemise: "kraft",
      juridiction: "TJ Paris",
      numero_rg: `FS-${id.slice(0, 8)}`,
      type_dossier: "contentieux",
      etape: "instruction",
      restreint: false,
      idempotence_cle: `fs-d-${id}`,
    }),
  });
  if (r.statut !== 200 && r.statut !== 201) {
    fail(`création dossier ${nom}: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return id;
}

async function rattacherClient(jeton, dossierId, suffixe) {
  const contactId = randomUUID();
  const siren = sirenDepuis(`52${suffixe.replace(/\D/g, "").slice(0, 6).padEnd(6, "0")}`);
  const contact = await jsonFetch(jeton, "/contacts", {
    method: "POST",
    body: JSON.stringify({
      id: contactId,
      idempotence_cle: `fs-c-${contactId}`,
      nature: "morale",
      nom: `Client FS ${suffixe}`,
      siren,
      numero_tva: tvaFr(siren),
      type_client: "professionnel",
    }),
  });
  if (contact.statut !== 200 && contact.statut !== 201) {
    fail(`création contact ${contact.statut} ${contact.texte.slice(0, 200)}`);
  }
  const coordId = randomUUID();
  const coord = await jsonFetch(jeton, `/contacts/${contactId}/coordonnees`, {
    method: "POST",
    body: JSON.stringify({
      id: coordId,
      idempotence_cle: `${coordId}:coordonnee`,
      genre: "adresse",
      usage: "siege",
      valeur: "1 rue fictive\n75001 Paris",
      principale: true,
    }),
  });
  if (coord.statut !== 200 && coord.statut !== 201) {
    fail(`adresse client ${coord.statut} ${coord.texte.slice(0, 200)}`);
  }
  const qualiteClient = await sql(
    `SELECT id FROM qualites WHERE code = 'client' AND cabinet_id = (SELECT cabinet_id FROM dossiers WHERE id = '${dossierId}')`,
  );
  if (!/^[0-9a-f-]{36}$/i.test(qualiteClient)) fail(`qualité client : ${qualiteClient}`);
  const intervenantId = randomUUID();
  const intervenant = await jsonFetch(jeton, `/dossiers/${dossierId}/intervenants`, {
    method: "POST",
    body: JSON.stringify({
      id: intervenantId,
      idempotence_cle: `${intervenantId}:intervenant`,
      contact_id: contactId,
      qualite_id: qualiteClient,
    }),
  });
  if (intervenant.statut !== 200 && intervenant.statut !== 201) {
    fail(`intervenant client ${intervenant.statut} ${intervenant.texte.slice(0, 200)}`);
  }
}

async function creerDiligence(jeton, { dossierId, typeId, quantiteMilli, prix, description, cle }) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/diligences", {
    method: "POST",
    body: JSON.stringify({
      id,
      dossier_id: dossierId,
      date_diligence: "2026-12-01",
      type_id: typeId,
      quantite_milli: quantiteMilli,
      prix_unitaire_centimes: prix,
      description,
      idempotence_cle: cle ?? `fs-dil-${id}`,
    }),
  });
  if (r.statut !== 200) {
    fail(`création diligence ${description}: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return id;
}

async function preparer(jeton, dossierId, diligenceIds, cle) {
  const factureId = randomUUID();
  return {
    factureId,
    ...(await jsonFetch(jeton, "/diligences/preparer-facture", {
      method: "POST",
      body: JSON.stringify({
        id: factureId,
        dossier_id: dossierId,
        diligence_ids: diligenceIds,
        idempotence_cle: cle,
      }),
    })),
  };
}

async function creerConvention(jeton, dossierId, { mode, statut }) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/conventions", {
    method: "POST",
    body: JSON.stringify({
      id,
      dossier_id: dossierId,
      statut,
      mode,
      signe_nom: statut === "signee" ? "exemplaire-fictif.pdf" : null,
      idempotence_cle: `fs-conv-${id}`,
    }),
  });
  if (r.statut !== 200 && r.statut !== 201) {
    fail(`création convention ${mode}/${statut}: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return id;
}

async function main() {
  await attendreSante();
  const jeton = await demoAccessToken(api, `fs-${randomUUID().slice(0, 8)}`);
  const suffixe = randomUUID().slice(0, 8);

  const tableConv = await sql(
    `SELECT to_regclass('public.conventions_honoraires') IS NOT NULL`,
  );
  if (tableConv !== "t") fail("conventions_honoraires absente (migration 078)");

  // --- Cas 1 : refus résultat seul ---
  const dossierSeul = await creerDossier(jeton, `FS résultat seul ${suffixe}`);
  await rattacherClient(jeton, dossierSeul, `${suffixe}1`);
  const typeTemps = await sql(
    `SELECT id FROM types_diligence WHERE code = 'temps_passe' AND actif AND cabinet_id = (SELECT cabinet_id FROM dossiers WHERE id = '${dossierSeul}') LIMIT 1`,
  );
  const typeForfait = await sql(
    `SELECT id FROM types_diligence WHERE code = 'forfait' AND actif AND cabinet_id = (SELECT cabinet_id FROM dossiers WHERE id = '${dossierSeul}') LIMIT 1`,
  );
  const typeResultat = await sql(
    `SELECT id FROM types_diligence WHERE code = 'resultat' AND actif AND cabinet_id = (SELECT cabinet_id FROM dossiers WHERE id = '${dossierSeul}') LIMIT 1`,
  );
  if (!typeTemps || !typeForfait || !typeResultat) {
    fail("types_diligence absents pour le cabinet (migration 073)");
  }
  const idResSeul = await creerDiligence(jeton, {
    dossierId: dossierSeul,
    typeId: typeResultat,
    quantiteMilli: 1_000,
    prix: 100_000,
    description: "Résultat seul",
  });
  const prepSeul = await preparer(jeton, dossierSeul, [idResSeul], `fs-prep-seul-${suffixe}`);
  if (prepSeul.statut !== 400) {
    fail(`résultat seul : attendu 400, reçu ${prepSeul.statut} ${prepSeul.texte.slice(0, 200)}`);
  }
  if (prepSeul.corps?.message !== MSG_SANS_PRINCIPAL) {
    fail(`résultat seul : message inattendu « ${prepSeul.corps?.message} »`);
  }
  const etatSeul = await sql(`SELECT etat FROM diligences WHERE id = '${idResSeul}'`);
  if (etatSeul !== "libre") fail(`résultat seul : diligence réservée (${etatSeul})`);
  const brouillonSeul = await sql(
    `SELECT COUNT(*)::text FROM factures WHERE id = '${prepSeul.factureId}'`,
  );
  if (brouillonSeul !== "0") fail("résultat seul : brouillon créé à tort");
  ok("refus résultat seul");

  // --- Cas 2 : refus résultat + temps sans convention mode résultat signée ---
  const dossierSansConv = await creerDossier(jeton, `FS sans conv résultat ${suffixe}`);
  await rattacherClient(jeton, dossierSansConv, `${suffixe}2`);
  const idTempsSans = await creerDiligence(jeton, {
    dossierId: dossierSansConv,
    typeId: typeTemps,
    quantiteMilli: 60_000,
    prix: 25_000,
    description: "Temps sans convention résultat",
  });
  const idResSans = await creerDiligence(jeton, {
    dossierId: dossierSansConv,
    typeId: typeResultat,
    quantiteMilli: 1_000,
    prix: 50_000,
    description: "Résultat sans convention",
  });
  // Convention temps signée : ne suffit pas (mode ≠ résultat).
  await creerConvention(jeton, dossierSansConv, { mode: "temps", statut: "signee" });
  // Convention résultat brouillon : ne suffit pas (statut ≠ signée).
  await creerConvention(jeton, dossierSansConv, { mode: "resultat", statut: "brouillon" });
  const prepSans = await preparer(
    jeton,
    dossierSansConv,
    [idTempsSans, idResSans],
    `fs-prep-sans-${suffixe}`,
  );
  if (prepSans.statut !== 400) {
    fail(`sans convention résultat signée : attendu 400, reçu ${prepSans.statut}`);
  }
  if (prepSans.corps?.message !== MSG_SANS_CONVENTION) {
    fail(`sans convention : message inattendu « ${prepSans.corps?.message} »`);
  }
  const etatsSans = await sql(
    `SELECT etat FROM diligences WHERE id IN ('${idTempsSans}', '${idResSans}') ORDER BY id`,
  );
  if (!etatsSans.split("\n").every((e) => e.trim() === "libre")) {
    fail(`sans convention : diligences non libres (${etatsSans})`);
  }
  ok("refus résultat + temps sans convention mode résultat signée");

  // --- Cas 3 : acceptation résultat + temps avec convention mode résultat signée ---
  const dossierOk = await creerDossier(jeton, `FS résultat OK ${suffixe}`);
  await rattacherClient(jeton, dossierOk, `${suffixe}3`);
  await creerConvention(jeton, dossierOk, { mode: "resultat", statut: "signee" });
  const idTempsOk = await creerDiligence(jeton, {
    dossierId: dossierOk,
    typeId: typeTemps,
    quantiteMilli: 60_000,
    prix: 25_000,
    description: "Temps avec convention résultat",
  });
  const idResOk = await creerDiligence(jeton, {
    dossierId: dossierOk,
    typeId: typeResultat,
    quantiteMilli: 1_000,
    prix: 75_000,
    description: "Résultat conforme",
  });
  const prepOk = await preparer(
    jeton,
    dossierOk,
    [idTempsOk, idResOk],
    `fs-prep-ok-${suffixe}`,
  );
  if (prepOk.statut !== 200) {
    fail(`acceptation résultat : ${prepOk.statut} ${prepOk.texte.slice(0, 300)}`);
  }
  if (!(prepOk.corps?.diligences_reservees >= 2)) {
    fail(`acceptation : réservation insuffisante ${JSON.stringify(prepOk.corps)}`);
  }
  const etatsOk = await sql(
    `SELECT etat FROM diligences WHERE id IN ('${idTempsOk}', '${idResOk}') ORDER BY id`,
  );
  if (!etatsOk.split("\n").every((e) => e.trim() === "reservee")) {
    fail(`acceptation : attendu reservee, reçu ${etatsOk}`);
  }
  ok("acceptation résultat + temps avec convention mode résultat signée");

  // --- Cas 4 : forfait via chemin diligences (création + preparer) ---
  const dossierForfait = await creerDossier(jeton, `FS forfait ${suffixe}`);
  await rattacherClient(jeton, dossierForfait, `${suffixe}4`);
  const idForfait = await creerDiligence(jeton, {
    dossierId: dossierForfait,
    typeId: typeForfait,
    quantiteMilli: 1_000,
    prix: 120_000,
    description: "Forfait unique",
  });
  const prepForfait = await preparer(
    jeton,
    dossierForfait,
    [idForfait],
    `fs-prep-forfait-${suffixe}`,
  );
  if (prepForfait.statut !== 200) {
    fail(`forfait preparer : ${prepForfait.statut} ${prepForfait.texte.slice(0, 300)}`);
  }
  if (prepForfait.corps?.diligences_reservees !== 1) {
    fail(`forfait : réservation ${JSON.stringify(prepForfait.corps)}`);
  }
  const etatForfait = await sql(`SELECT etat FROM diligences WHERE id = '${idForfait}'`);
  if (etatForfait !== "reservee") fail(`forfait : état ${etatForfait}`);
  ok("forfait via chemin diligences (création + preparer)");

  console.log("facturation-suite: OK");
}

main().catch((err) => {
  console.error(err);
  fail(String(err?.message ?? err));
});
