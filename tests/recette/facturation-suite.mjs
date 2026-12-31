#!/usr/bin/env node
/**
 * Facturation, suite — B16 + précédence + taux figé + provisions (F17) + créance irrécouvrable.
 * API + Postgres réel (instance locale 8088 par défaut, déjà migrée 080).
 * Usage : node tests/recette/facturation-suite.mjs
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { demoAccessToken, demoEmail } from "./lib/demo-auth.mjs";
import { ibanFr, sirenDepuis, tvaFr } from "./lib/essais-facturation.mjs";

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

async function creerTaux(jeton, { centimes, dossierId, intervenantId, clientPartieId }) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/taux-horaires", {
    method: "POST",
    body: JSON.stringify({
      id,
      centimes_par_heure: centimes,
      dossier_id: dossierId ?? null,
      intervenant_id: intervenantId ?? null,
      client_partie_id: clientPartieId ?? null,
      idempotence_cle: `fs-taux-${id}`,
    }),
  });
  if (r.statut !== 200 && r.statut !== 201) {
    fail(`création taux ${centimes}: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return { id, revision: r.corps?.revision ?? 1 };
}

async function patchTaux(jeton, tauxId, { centimes, baseRevision }) {
  const r = await jsonFetch(jeton, `/taux-horaires/${tauxId}`, {
    method: "PATCH",
    body: JSON.stringify({
      base_revision: baseRevision,
      centimes_par_heure: centimes,
      idempotence_cle: `fs-patch-taux-${tauxId}-${centimes}`,
    }),
  });
  if (r.statut !== 200) {
    fail(`patch taux ${tauxId}: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return r.corps;
}

async function creerTemps(jeton, { dossierId, minutes, libelle, taux }) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/temps", {
    method: "POST",
    body: JSON.stringify({
      id,
      dossier_id: dossierId,
      minutes,
      libelle,
      taux_centimes_heure: taux,
      idempotence_cle: `fs-temps-${id}`,
    }),
  });
  if (r.statut !== 200) {
    fail(`création temps: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return id;
}

async function creerBrouillonTemps(jeton, { dossierId, tempsId, libelle, ht, taux }) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/brouillons-facture", {
    method: "POST",
    body: JSON.stringify({
      id,
      dossier_id: dossierId,
      temps_id: tempsId,
      libelle,
      ht_centimes: ht,
      taux_centimes_heure: taux,
      idempotence_cle: `fs-br-${id}`,
    }),
  });
  if (r.statut !== 200) {
    fail(`création brouillon temps: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return id;
}

async function deplacerDiligence(jeton, diligenceId, dossierCibleId, baseRevision) {
  return jsonFetch(jeton, `/diligences/${diligenceId}/deplacer`, {
    method: "POST",
    body: JSON.stringify({
      dossier_cible_id: dossierCibleId,
      base_revision: baseRevision,
      idempotence_cle: `fs-dep-${diligenceId}-${dossierCibleId}`,
    }),
  });
}

async function moiId() {
  const id = await sql(
    `SELECT id::text FROM utilisateurs WHERE email = '${demoEmail.replace(/'/g, "''")}' LIMIT 1`,
  );
  if (!/^[0-9a-f-]{36}$/i.test(id)) fail(`intervenant démo introuvable (${id})`);
  return id;
}

async function assurerIdentiteCabinet(jeton) {
  const actuelle = await jsonFetch(jeton, "/cabinet/identite", { method: "GET" });
  if (actuelle.statut !== 200) {
    fail(`lecture identité cabinet: ${actuelle.statut} ${actuelle.texte.slice(0, 200)}`);
  }
  const siren = sirenDepuis(91_000_007);
  const patch = await jsonFetch(jeton, "/cabinet/identite", {
    method: "PATCH",
    body: JSON.stringify({
      base_revision: actuelle.corps?.revision ?? 1,
      idempotence_cle: `fs-identite-${randomUUID()}`,
      denomination: "Cabinet de recette Facturation suite",
      forme_juridique: "SELARL",
      siren,
      numero_tva: tvaFr(siren),
      adresse_ligne: "12 rue des Provisions fictives",
      code_postal: "75009",
      ville: "Paris",
      pays: "FR",
      iban: ibanFr("12345678901234567890123"),
      bic: "PROVFRPPXXX",
      delai_paiement_jours: 30,
      taux_tva_bp: 2000,
      mentions_paiement: "Pénalités de retard : taux légal majoré.",
    }),
  });
  if (patch.statut !== 200) {
    fail(`écriture identité cabinet: ${patch.statut} ${patch.texte.slice(0, 300)}`);
  }
}

async function creerProvision(jeton, { dossierId, htCentimes, libelle }) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/factures", {
    method: "POST",
    body: JSON.stringify({
      id,
      dossier_id: dossierId,
      acompte: true,
      objet: "Provision sur honoraires (essai)",
      lignes: [
        {
          libelle: libelle ?? "Provision sur honoraires",
          nature: "honoraires",
          montant_ht_centimes: htCentimes,
        },
      ],
    }),
  });
  if (r.statut !== 200) {
    fail(`création provision: ${r.statut} ${r.texte.slice(0, 300)}`);
  }
  if (!r.corps?.acompte) fail(`provision : acompte absent ${JSON.stringify(r.corps)}`);
  return { id, corps: r.corps };
}

async function validerFacture(jeton, id) {
  const r = await jsonFetch(jeton, `/factures/${id}/valider`, { method: "POST" });
  if (r.statut !== 200) {
    fail(`validation ${id}: ${r.statut} ${r.texte.slice(0, 300)}`);
  }
  return r.corps;
}

async function emettreFacture(jeton, id, cle) {
  const r = await jsonFetch(jeton, `/factures/${id}/emettre`, {
    method: "POST",
    body: JSON.stringify({ cle_idempotence: cle }),
  });
  if (r.statut !== 200) {
    fail(`émission ${id}: ${r.statut} ${r.texte.slice(0, 300)}`);
  }
  return r.corps;
}

const jourParis = () => new Intl.DateTimeFormat("fr-CA", { timeZone: "Europe/Paris" }).format(new Date());

async function encaisserFacture(jeton, id, montantCentimes, cle) {
  const r = await jsonFetch(jeton, `/factures/${id}/encaissements`, {
    method: "POST",
    body: JSON.stringify({
      montant_centimes: montantCentimes,
      date_reglement: jourParis(),
      cle_idempotence: cle,
    }),
  });
  if (r.statut !== 200) {
    fail(`encaissement ${id}: ${r.statut} ${r.texte.slice(0, 300)}`);
  }
  return r.corps;
}

async function main() {
  await attendreSante();
  const jeton = await demoAccessToken(api, `fs-${randomUUID().slice(0, 8)}`);
  const suffixe = randomUUID().slice(0, 8);

  const tableConv = await sql(
    `SELECT to_regclass('public.conventions_honoraires') IS NOT NULL`,
  );
  if (tableConv !== "t") fail("conventions_honoraires absente (migration 078)");
  const colAcompte = await sql(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'factures' AND column_name = 'acompte'
     )`,
  );
  if (colAcompte !== "t") fail("colonne factures.acompte absente (migration 079)");
  const colIrrec = await sql(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'factures' AND column_name = 'irrecouvrable'
     )`,
  );
  if (colIrrec !== "t") fail("colonne factures.irrecouvrable absente (migration 080)");
  await assurerIdentiteCabinet(jeton);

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

  // --- Cas 5 : taux figé — modifier le taux cabinet ne change ni temps ni brouillon ---
  const dossierFige = await creerDossier(jeton, `FS taux figé ${suffixe}`);
  await rattacherClient(jeton, dossierFige, `${suffixe}5`);
  const tauxCabinet = await creerTaux(jeton, { centimes: 15_000 });
  const tempsFige = await creerTemps(jeton, {
    dossierId: dossierFige,
    minutes: 60,
    libelle: "Temps figé",
    taux: 15_000,
  });
  const brouillonFige = await creerBrouillonTemps(jeton, {
    dossierId: dossierFige,
    tempsId: tempsFige,
    libelle: "Temps figé",
    ht: 15_000,
    taux: 15_000,
  });
  const dilFige = await creerDiligence(jeton, {
    dossierId: dossierFige,
    typeId: typeTemps,
    quantiteMilli: 60_000,
    prix: 15_000,
    description: "Diligence figée",
  });
  await patchTaux(jeton, tauxCabinet.id, { centimes: 40_000, baseRevision: tauxCabinet.revision });
  const tauxTempsApres = await sql(
    `SELECT taux_centimes_heure::text FROM temps_saisis WHERE id = '${tempsFige}'`,
  );
  const tauxBrouillonApres = await sql(
    `SELECT taux_centimes_heure::text FROM brouillons_facture WHERE id = '${brouillonFige}'`,
  );
  const prixDilApres = await sql(
    `SELECT prix_unitaire_centimes::text FROM diligences WHERE id = '${dilFige}'`,
  );
  if (tauxTempsApres !== "15000") fail(`temps non figé : ${tauxTempsApres}`);
  if (tauxBrouillonApres !== "15000") fail(`brouillon non figé : ${tauxBrouillonApres}`);
  if (prixDilApres !== "15000") fail(`diligence non figée : ${prixDilApres}`);
  const cabinetApres = await sql(
    `SELECT centimes_par_heure::text FROM taux_horaires WHERE id = '${tauxCabinet.id}'`,
  );
  if (cabinetApres !== "40000") fail(`taux cabinet non mis à jour : ${cabinetApres}`);
  ok("taux figé : patch cabinet sans effet sur temps, brouillon et diligence");

  // --- Cas 6 : précédence — dossier bat cabinet ; intervenant-sur-dossier bat dossier (F13) ---
  const intervenant = await moiId();
  const dossierCab = await creerDossier(jeton, `FS préc. cabinet ${suffixe}`);
  await rattacherClient(jeton, dossierCab, `${suffixe}6a`);
  const dossierDos = await creerDossier(jeton, `FS préc. dossier ${suffixe}`);
  await rattacherClient(jeton, dossierDos, `${suffixe}6b`);
  const dossierInt = await creerDossier(jeton, `FS préc. interv. ${suffixe}`);
  await rattacherClient(jeton, dossierInt, `${suffixe}6c`);

  // Cabinet 150 € ; dossierDos 250 € ; dossierInt : dossier 250 € + intervenant-sur-dossier 280 €.
  await creerTaux(jeton, { centimes: 15_000 });
  await creerTaux(jeton, { centimes: 25_000, dossierId: dossierDos });
  await creerTaux(jeton, { centimes: 25_000, dossierId: dossierInt });
  await creerTaux(jeton, {
    centimes: 28_000,
    dossierId: dossierInt,
    intervenantId: intervenant,
  });

  const dilPrec = await creerDiligence(jeton, {
    dossierId: dossierCab,
    typeId: typeTemps,
    quantiteMilli: 60_000,
    prix: 10_000,
    description: "Temps pour précédence F13",
  });
  const rev0 = Number(await sql(`SELECT revision::text FROM diligences WHERE id = '${dilPrec}'`));

  const depDos = await deplacerDiligence(jeton, dilPrec, dossierDos, rev0);
  if (depDos.statut !== 200) {
    fail(`déplacement vers dossier : ${depDos.statut} ${depDos.texte.slice(0, 200)}`);
  }
  if (depDos.corps?.prix_unitaire_centimes !== 25_000) {
    fail(`dossier bat cabinet : prix ${depDos.corps?.prix_unitaire_centimes} (attendu 25000)`);
  }
  ok("précédence : taux dossier bat cabinet (F13)");

  const rev1 = depDos.corps.revision;
  const depInt = await deplacerDiligence(jeton, dilPrec, dossierInt, rev1);
  if (depInt.statut !== 200) {
    fail(`déplacement vers intervenant-dossier : ${depInt.statut} ${depInt.texte.slice(0, 200)}`);
  }
  if (depInt.corps?.prix_unitaire_centimes !== 28_000) {
    fail(
      `intervenant-sur-dossier bat dossier : prix ${depInt.corps?.prix_unitaire_centimes} (attendu 28000)`,
    );
  }
  ok("précédence : intervenant sur le dossier bat dossier (F13)");

  // --- Cas 7 : provisions — appel, encaissement, imputation sur facture finale (F17) ---
  // Provision HT 1 000,00 € → TVA 200,00 € (F1/F2) → TTC 1 200,00 € ; diligences 3 000,00 € HT.
  const dossierProv = await creerDossier(jeton, `FS provision ${suffixe}`);
  await rattacherClient(jeton, dossierProv, `${suffixe}7`);
  const htProvision = 100_000;
  const tvaProvision = 20_000;
  const ttcProvision = htProvision + tvaProvision;
  const provision = await creerProvision(jeton, {
    dossierId: dossierProv,
    htCentimes: htProvision,
    libelle: "Provision sur honoraires — dossier fictif",
  });
  if (provision.corps.montant_ht_centimes !== htProvision) {
    fail(`provision HT : ${provision.corps.montant_ht_centimes}`);
  }
  if (provision.corps.montant_tva_centimes !== tvaProvision) {
    fail(`provision TVA (F2) : ${provision.corps.montant_tva_centimes}`);
  }
  if (provision.corps.montant_ttc_centimes !== ttcProvision) {
    fail(`provision TTC : ${provision.corps.montant_ttc_centimes}`);
  }
  const dilLiee = await sql(
    `SELECT COUNT(*)::text FROM diligences WHERE brouillon_id = '${provision.id}' OR facture_id = '${provision.id}'`,
  );
  if (dilLiee !== "0") fail(`provision liée à une diligence (${dilLiee})`);
  const provisionValidee = await validerFacture(jeton, provision.id);
  if (!provisionValidee.numero) fail("provision : numéro absent après validation");
  if (!provisionValidee.acompte) fail("provision validée : acompte perdu");
  const ciiProvision = await jsonFetch(jeton, `/factures/${provision.id}/cii`, { method: "GET" });
  if (ciiProvision.statut !== 200) {
    fail(`CII provision : ${ciiProvision.statut} ${String(ciiProvision.texte).slice(0, 200)}`);
  }
  const xmlProvision = typeof ciiProvision.corps === "string" ? ciiProvision.corps : ciiProvision.texte;
  if (!xmlProvision.includes("<ram:TypeCode>386</ram:TypeCode>")) {
    fail("provision : CII sans TypeCode 386 (acompte)");
  }
  ok("provision : appel (création + validation, sans diligence, CII 386)");

  await emettreFacture(jeton, provision.id, `fs-emet-prov-${suffixe}`);
  await encaisserFacture(
    jeton,
    provision.id,
    ttcProvision,
    `fs-enc-prov-${suffixe}`,
  );
  const encaisse = await sql(
    `SELECT COALESCE(SUM(montant_centimes), 0)::text FROM facture_encaissements WHERE facture_id = '${provision.id}'`,
  );
  if (encaisse !== String(ttcProvision)) fail(`encaissement provision : ${encaisse}`);
  ok("provision : encaissement du TTC");

  const idTempsProv = await creerDiligence(jeton, {
    dossierId: dossierProv,
    typeId: typeTemps,
    quantiteMilli: 60_000,
    prix: 250_000,
    description: "Temps pour facture finale après provision",
  });
  const idForfaitProv = await creerDiligence(jeton, {
    dossierId: dossierProv,
    typeId: typeForfait,
    quantiteMilli: 1_000,
    prix: 50_000,
    description: "Forfait pour facture finale après provision",
  });
  const prepFinale = await preparer(
    jeton,
    dossierProv,
    [idTempsProv, idForfaitProv],
    `fs-prep-finale-${suffixe}`,
  );
  if (prepFinale.statut !== 200) {
    fail(`preparer finale : ${prepFinale.statut} ${prepFinale.texte.slice(0, 300)}`);
  }
  const htFinale = prepFinale.corps?.montant_ht_centimes;
  const ttcFinale = prepFinale.corps?.montant_ttc_centimes;
  if (!(htFinale > htProvision) || !(ttcFinale > ttcProvision)) {
    fail(`finale trop petite pour imputer : HT=${htFinale} TTC=${ttcFinale}`);
  }
  const finale = await validerFacture(jeton, prepFinale.factureId);
  if (finale.acompte) fail("facture finale marquée acompte à tort");
  if (finale.deja_paye_centimes !== ttcProvision) {
    fail(
      `imputation : deja_paye=${finale.deja_paye_centimes} (attendu ${ttcProvision} = TTC provision)`,
    );
  }
  const mentionsDeja = await sql(
    `SELECT deja_paye_centimes::text FROM facture_mentions WHERE facture_id = '${prepFinale.factureId}'`,
  );
  if (mentionsDeja !== String(ttcProvision)) {
    fail(`mentions deja_paye : ${mentionsDeja}`);
  }
  const impute = await sql(
    `SELECT montant_impute_centimes::text FROM facture_provisions_imputees WHERE provision_id = '${provision.id}' AND facture_finale_id = '${prepFinale.factureId}'`,
  );
  if (impute !== String(ttcProvision)) fail(`table imputation : ${impute}`);
  const ciiFinale = await jsonFetch(jeton, `/factures/${prepFinale.factureId}/cii`, {
    method: "GET",
  });
  if (ciiFinale.statut !== 200) {
    fail(`CII finale : ${ciiFinale.statut}`);
  }
  const xmlFinale = typeof ciiFinale.corps === "string" ? ciiFinale.corps : ciiFinale.texte;
  if (!xmlFinale.includes("<ram:TypeCode>380</ram:TypeCode>")) {
    fail("finale : CII sans TypeCode 380");
  }
  if (!xmlFinale.includes("<ram:TotalPrepaidAmount>1200.00</ram:TotalPrepaidAmount>")) {
    fail(`finale : TotalPrepaidAmount attendu 1200.00, CII=${xmlFinale.slice(0, 400)}`);
  }
  const resteAttendu = ((ttcFinale - ttcProvision) / 100).toFixed(2);
  if (!xmlFinale.includes(`<ram:DuePayableAmount>${resteAttendu}</ram:DuePayableAmount>`)) {
    fail(`finale : DuePayableAmount attendu ${resteAttendu}`);
  }
  ok("provision : imputation sur la facture finale (mentions + CII)");

  // --- Cas 8 : créance irrécouvrable (pose, journal, hors encours, levée) ---
  const dossierIrr = await creerDossier(jeton, `FS irrécouvrable ${suffixe}`);
  await rattacherClient(jeton, dossierIrr, `${suffixe}8`);
  const idDilIrr = await creerDiligence(jeton, {
    dossierId: dossierIrr,
    typeId: typeTemps,
    quantiteMilli: 60_000,
    prix: 100_000,
    description: "Temps pour créance irrécouvrable",
  });
  const prepIrr = await preparer(jeton, dossierIrr, [idDilIrr], `fs-prep-irr-${suffixe}`);
  if (prepIrr.statut !== 200) {
    fail(`preparer irrécouvrable : ${prepIrr.statut} ${prepIrr.texte.slice(0, 300)}`);
  }
  const factureIrr = await validerFacture(jeton, prepIrr.factureId);
  if (!factureIrr.numero) fail("irrécouvrable : numéro absent");
  const pose = await jsonFetch(jeton, `/factures/${prepIrr.factureId}/irrecouvrable`, {
    method: "POST",
    body: JSON.stringify({ motif: "Client introuvable après relances", date: "2026-12-01" }),
  });
  if (pose.statut !== 200) {
    fail(`pose irrécouvrable : ${pose.statut} ${pose.texte.slice(0, 300)}`);
  }
  if (!pose.corps?.irrecouvrable) fail("pose : irrecouvrable false");
  if (pose.corps?.irrecouvrable_motif !== "Client introuvable après relances") {
    fail(`pose motif : ${pose.corps?.irrecouvrable_motif}`);
  }
  if (pose.corps?.irrecouvrable_le !== "2026-12-01") {
    fail(`pose date : ${pose.corps?.irrecouvrable_le}`);
  }
  const journalPose = await sql(
    `SELECT valeur_appliquee FROM journal_modifications WHERE enregistrement_id = '${prepIrr.factureId}' AND champ = 'irrecouvrable' ORDER BY cree_le DESC LIMIT 1`,
  );
  if (!journalPose.includes("2026-12-01|Client introuvable après relances")) {
    fail(`journal pose : ${journalPose}`);
  }
  const encaisseRefuse = await jsonFetch(jeton, `/factures/${prepIrr.factureId}/encaissements`, {
    method: "POST",
    body: JSON.stringify({
      montant_centimes: 1_000,
      date_reglement: jourParis(),
      cle_idempotence: `fs-enc-irr-${suffixe}`,
    }),
  });
  if (encaisseRefuse.statut !== 409) {
    fail(`encaissement sur irrécouvrable attendu 409, reçu ${encaisseRefuse.statut}`);
  }
  const levee = await jsonFetch(jeton, `/factures/${prepIrr.factureId}/irrecouvrable/lever`, {
    method: "POST",
  });
  if (levee.statut !== 200) {
    fail(`levée : ${levee.statut} ${levee.texte.slice(0, 300)}`);
  }
  if (levee.corps?.irrecouvrable) fail("levée : irrecouvrable toujours true");
  if (levee.corps?.irrecouvrable_motif !== null && levee.corps?.irrecouvrable_motif !== undefined) {
    fail(`levée motif : ${levee.corps?.irrecouvrable_motif}`);
  }
  const journalLevee = await sql(
    `SELECT valeur_appliquee FROM journal_modifications WHERE enregistrement_id = '${prepIrr.factureId}' AND champ = 'irrecouvrable' ORDER BY cree_le DESC LIMIT 1`,
  );
  if (journalLevee !== "leve") fail(`journal levée : ${journalLevee}`);
  ok("créance irrécouvrable : pose, journal, refus encaissement, levée");

  // --- Cas 9 : relances (modèle, aperçu, file d'envoi, historique) ---
  async function assurerModeleRelance(nom, objet, corps) {
    const id = randomUUID();
    const r = await jsonFetch(jeton, "/messagerie/modeles", {
      method: "POST",
      body: JSON.stringify({
        id,
        nom,
        objet,
        corps_html: corps,
        ordre: nom.startsWith("Premier") ? 10 : 20,
      }),
    });
    if (r.statut !== 200 && r.statut !== 201) {
      // Déjà présent : on continue (cabinet de démo partagé).
      if (r.statut !== 409) {
        fail(`modèle ${nom} : ${r.statut} ${r.texte.slice(0, 200)}`);
      }
    }
  }
  await assurerModeleRelance(
    "Premier rappel",
    "Rappel facture {{numero}}",
    "<p>Sauf erreur de notre part, la facture {{numero}} d'un montant de {{montant_ttc}} (reste {{reste}}) reste impayée.</p>",
  );
  await assurerModeleRelance(
    "Second rappel",
    "Second rappel facture {{numero}}",
    "<p>Second rappel : facture {{numero}}, reste {{reste}}.</p>",
  );

  const dossierRel = await creerDossier(jeton, `FS relance ${suffixe}`);
  const contactRel = randomUUID();
  const sirenRel = sirenDepuis(`53${suffixe.replace(/\D/g, "").slice(0, 6).padEnd(6, "0")}`);
  const contactRelResp = await jsonFetch(jeton, "/contacts", {
    method: "POST",
    body: JSON.stringify({
      id: contactRel,
      idempotence_cle: `fs-c-rel-${contactRel}`,
      nature: "morale",
      nom: `Client Relance ${suffixe}`,
      siren: sirenRel,
      numero_tva: tvaFr(sirenRel),
      type_client: "professionnel",
      email: `client.relance.${suffixe}@example.test`,
    }),
  });
  if (contactRelResp.statut !== 200 && contactRelResp.statut !== 201) {
    fail(`contact relance : ${contactRelResp.statut} ${contactRelResp.texte.slice(0, 200)}`);
  }
  const addrRel = await jsonFetch(jeton, `/contacts/${contactRel}/coordonnees`, {
    method: "POST",
    body: JSON.stringify({
      id: randomUUID(),
      idempotence_cle: `fs-addr-rel-${suffixe}`,
      genre: "adresse",
      usage: "facturation",
      valeur: "1 rue fictive\n75001 Paris",
      principale: true,
    }),
  });
  if (addrRel.statut !== 200 && addrRel.statut !== 201) {
    fail(`adresse relance : ${addrRel.statut} ${addrRel.texte.slice(0, 200)}`);
  }
  const qualiteClientRel = await sql(
    `SELECT id FROM qualites WHERE code = 'client' AND cabinet_id = (SELECT cabinet_id FROM dossiers WHERE id = '${dossierRel}')`,
  );
  const intervenantRel = await jsonFetch(jeton, `/dossiers/${dossierRel}/intervenants`, {
    method: "POST",
    body: JSON.stringify({
      id: randomUUID(),
      idempotence_cle: `fs-int-rel-${suffixe}`,
      contact_id: contactRel,
      qualite_id: qualiteClientRel,
    }),
  });
  if (intervenantRel.statut !== 200 && intervenantRel.statut !== 201) {
    fail(`intervenant relance : ${intervenantRel.statut}`);
  }
  const idDilRel = await creerDiligence(jeton, {
    dossierId: dossierRel,
    typeId: typeTemps,
    quantiteMilli: 60_000,
    prix: 80_000,
    description: "Temps pour relance",
  });
  const prepRel = await preparer(jeton, dossierRel, [idDilRel], `fs-prep-rel-${suffixe}`);
  if (prepRel.statut !== 200) fail(`preparer relance : ${prepRel.statut}`);
  await validerFacture(jeton, prepRel.factureId);

  const apercu1 = await jsonFetch(jeton, `/factures/${prepRel.factureId}/relances/apercu`, {
    method: "POST",
  });
  if (apercu1.statut !== 200) {
    fail(`apercu relance 1 : ${apercu1.statut} ${apercu1.texte.slice(0, 300)}`);
  }
  if (apercu1.corps?.niveau !== 1) fail(`niveau apercu 1 : ${apercu1.corps?.niveau}`);
  if (apercu1.corps?.destinataire !== `client.relance.${suffixe}@example.test`) {
    fail(`destinataire : ${apercu1.corps?.destinataire}`);
  }
  const envoiId = randomUUID();
  const cleRel = `fs-rel-1-${suffixe}`;
  const creerEnvoi = await jsonFetch(jeton, "/messagerie/file-envoi", {
    method: "POST",
    body: JSON.stringify({
      id: envoiId,
      idempotence_cle: cleRel,
      dossier_id: dossierRel,
      a: [apercu1.corps.destinataire],
      objet: apercu1.corps.objet,
      corps_html: apercu1.corps.corps_html,
      genre: "nouveau",
    }),
  });
  if (creerEnvoi.statut !== 200) {
    fail(`creer envoi relance : ${creerEnvoi.statut} ${creerEnvoi.texte.slice(0, 300)}`);
  }
  const attente = await jsonFetch(jeton, `/messagerie/file-envoi/${envoiId}/mettre-en-attente`, {
    method: "POST",
  });
  if (attente.statut !== 200) {
    fail(`mettre en attente : ${attente.statut} ${attente.texte.slice(0, 200)}`);
  }
  if (attente.corps?.etat !== "en_attente") fail(`etat envoi : ${attente.corps?.etat}`);
  const histo = await jsonFetch(jeton, `/factures/${prepRel.factureId}/relances`, {
    method: "POST",
    body: JSON.stringify({ idempotence_cle: cleRel, envoi_id: envoiId }),
  });
  if (histo.statut !== 200) {
    fail(`enregistrer relance : ${histo.statut} ${histo.texte.slice(0, 300)}`);
  }
  if (histo.corps?.niveau !== 1) fail(`niveau histo : ${histo.corps?.niveau}`);
  const rowRel = await sql(
    `SELECT niveau::text || '|' || destinataire FROM facture_relances WHERE facture_id = '${prepRel.factureId}' AND niveau = 1`,
  );
  if (!rowRel.startsWith("1|client.relance.")) fail(`table relances : ${rowRel}`);
  const apercu2 = await jsonFetch(jeton, `/factures/${prepRel.factureId}/relances/apercu`, {
    method: "POST",
  });
  if (apercu2.statut !== 200 || apercu2.corps?.niveau !== 2) {
    fail(`apercu niveau 2 : ${apercu2.statut} ${apercu2.corps?.niveau}`);
  }
  const liste = await jsonFetch(jeton, `/factures/${prepRel.factureId}/relances`, { method: "GET" });
  if (liste.statut !== 200 || !Array.isArray(liste.corps) || liste.corps.length !== 1) {
    fail(`liste relances : ${liste.statut} len=${liste.corps?.length}`);
  }
  ok("relances : modèle, aperçu, file d'envoi en_attente, historique");

  // --- Cas 10 : GET /annuaire Luhn ---
  const annuaireKo = await jsonFetch(jeton, "/annuaire/123456789", { method: "GET" });
  if (annuaireKo.statut !== 400) {
    fail(`annuaire Luhn : attendu 400, reçu ${annuaireKo.statut}`);
  }
  if (!String(annuaireKo.corps?.message ?? "").includes("SIREN")) {
    fail(`annuaire Luhn message : ${annuaireKo.texte.slice(0, 200)}`);
  }
  const annuaireOk = await jsonFetch(jeton, "/annuaire/100000009", { method: "GET" });
  if (annuaireOk.statut !== 200) {
    fail(`annuaire valide : ${annuaireOk.statut} ${annuaireOk.texte.slice(0, 200)}`);
  }
  ok("annuaire : SIREN invalide 400, SIREN valide 200");

  // --- Cas 10b : encours et impayés par ancienneté (jeu fixe, hors irrécouvrable) ---
  // Preuve côté poste : module de données + test dont les valeurs sont écrites à la main.
  {
    const { spawnSync } = await import("node:child_process");
    const encours = spawnSync(
      process.execPath,
      [
        "--import",
        "./tests/recette/lib/enregistrer-alias.mjs",
        "--test",
        "apps/poste/src/facturation/encours.test.ts",
      ],
      { cwd: root, encoding: "utf8" },
    );
    if (encours.status !== 0) {
      fail(
        `encours buckets : ${encours.stderr?.slice(0, 400) || encours.stdout?.slice(0, 400) || `exit ${encours.status}`}`,
      );
    }
    if (!String(encours.stdout ?? "").includes("pass 3")) {
      fail(`encours buckets : attendu 3 tests verts, reçu ${encours.stdout?.slice(0, 300)}`);
    }
    ok("encours : total = factures − encaissements ; buckets 0-30, 31-60, 61-90, 90+");
  }

  // --- Cas 11 : F16 franchise en base ---
  const idLue = await jsonFetch(jeton, "/cabinet/identite", { method: "GET" });
  if (idLue.statut !== 200) fail(`identité lecture : ${idLue.statut}`);
  const revId = idLue.corps?.revision ?? 1;
  const patchFr = await jsonFetch(jeton, "/cabinet/identite", {
    method: "PATCH",
    body: JSON.stringify({
      base_revision: revId,
      idempotence_cle: `fs-fr-${suffixe}`,
      regime_tva: "franchise",
    }),
  });
  if (patchFr.statut !== 200) {
    fail(`passer en franchise : ${patchFr.statut} ${patchFr.texte.slice(0, 300)}`);
  }
  if (patchFr.corps?.regime_tva !== "franchise") {
    fail(`regime après patch : ${patchFr.corps?.regime_tva}`);
  }
  const dossierFr = await creerDossier(jeton, `FS franchise ${suffixe}`);
  await rattacherClient(jeton, dossierFr, `${suffixe}f`);
  const idDilFr = await creerDiligence(jeton, {
    dossierId: dossierFr,
    typeId: typeTemps,
    quantiteMilli: 60_000,
    prix: 100_000,
    description: "Temps en franchise",
  });
  const prepFr = await preparer(jeton, dossierFr, [idDilFr], `fs-prep-fr-${suffixe}`);
  if (prepFr.statut !== 200) fail(`preparer franchise : ${prepFr.statut} ${prepFr.texte.slice(0, 200)}`);
  if (prepFr.corps?.montant_tva_centimes !== 0) {
    fail(`franchise TVA : ${prepFr.corps?.montant_tva_centimes}`);
  }
  if (prepFr.corps?.montant_ttc_centimes !== prepFr.corps?.montant_ht_centimes) {
    fail(`franchise HT≠TTC : HT=${prepFr.corps?.montant_ht_centimes} TTC=${prepFr.corps?.montant_ttc_centimes}`);
  }
  const valFr = await validerFacture(jeton, prepFr.factureId);
  if (valFr.montant_tva_centimes !== 0) fail(`validation franchise TVA ${valFr.montant_tva_centimes}`);
  const ciiFr = await jsonFetch(jeton, `/factures/${prepFr.factureId}/cii`, { method: "GET" });
  if (ciiFr.statut !== 200) fail(`CII franchise : ${ciiFr.statut}`);
  const xmlFr = typeof ciiFr.corps === "string" ? ciiFr.corps : ciiFr.texte;
  if (!xmlFr.includes("<ram:CategoryCode>Z</ram:CategoryCode>")) {
    fail("franchise : CII sans CategoryCode Z");
  }
  if (xmlFr.includes("<ram:CategoryCode>S</ram:CategoryCode>")) {
    fail("franchise : CII encore en CategoryCode S");
  }
  // Restaurer le régime normal pour les recettes suivantes / le cabinet partagé.
  const patchNorm = await jsonFetch(jeton, "/cabinet/identite", {
    method: "PATCH",
    body: JSON.stringify({
      base_revision: patchFr.corps?.revision ?? revId + 1,
      idempotence_cle: `fs-norm-${suffixe}`,
      regime_tva: "normal",
    }),
  });
  if (patchNorm.statut !== 200) {
    fail(`revenir en normal : ${patchNorm.statut} ${patchNorm.texte.slice(0, 200)}`);
  }
  ok("F16 franchise : TVA 0, HT=TTC, CII CategoryCode Z");

  console.log("facturation-suite: OK");
}

main().catch((err) => {
  console.error(err);
  fail(String(err?.message ?? err));
});
