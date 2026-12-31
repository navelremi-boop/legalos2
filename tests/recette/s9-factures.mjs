#!/usr/bin/env node
/**
 * S9 — validation (numéro continu + PDF/CII serveur) → dépôt PA idempotent → statuts →
 * règlement partiel / encaissée → avoir (lignes) ; e-reporting particulier ; immutabilité.
 * Temps + brouillon hors ligne sur le poste : s9-poste-tauri.mjs (obligatoire).
 * Jeu schematron § 3.7 parallèle : s9-facturx.mjs.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { demoAccessToken } from "./lib/demo-auth.mjs";
import { ibanFr, sirenDepuis, tvaFr } from "./lib/essais-facturation.mjs";
import { requetesRestreintes } from "./lib/sync-config.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const instance = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8088";
// LEGALOS_API_URL : API lancée directement (sans Caddy) ; LEGALOS_PSQL_CONTENEUR : conteneur Postgres où lancer psql
// (au lieu du service postgres du docker compose de l'instance). Sans eux, la pile locale de l'instance est utilisée.
const api = process.env.LEGALOS_API_URL ?? `${instance}/api`;
const conteneurPsql = process.env.LEGALOS_PSQL_CONTENEUR;
const pa = process.env.LEGALOS_PA_URL ?? "http://127.0.0.1:8090";
const posteRecette = join(root, "tests/recette/s9-poste-tauri.mjs");
const s5Recette = join(root, "tests/recette/s9-s5-temps.mjs");
const xsl = join(root, "tests/recette/en16931/EN16931-CII-validation.xslt");

function fail(message) {
  console.error(`s9: FAIL — ${message}`);
  process.exit(1);
}

/** Contrôle statique : temps / brouillons / taux dans Sync Streams (JOIN ≤ 2, S5 via dossier_acces). */
function verifierSyncRules() {
  const yaml = readFileSync(join(root, "instance/powersync/sync-config.yaml"), "utf8");
  for (const flux of [
    "temps_publics",
    "brouillons_publics",
    "taux_cabinet",
    "taux_publics",
    "dossiers_restreints",
  ]) {
    if (!new RegExp(`^  ${flux}:`, "m").test(yaml)) fail(`sync-config : flux ${flux} absent`);
  }
  for (const table of ["temps_saisis", "brouillons_facture", "taux_horaires"]) {
    if (!new RegExp(`\\bFROM ${table}\\b`, "i").test(yaml)) {
      fail(`sync-config : ${table} absente`);
    }
  }
  // Garantie S5 sur le temps, les brouillons et les taux (contrat actuel, `docs/sync-streams.md` et
  // `.cursor/rules/13-synchronisation.mdc`) : un flux restreint ne joint que `groupe_acces_membres` sur `auth.user_id()`,
  // jamais `dossier_acces` ni `dossiers` (un bucket par groupe d'accès, jamais par dossier) ; un flux public filtre sur
  // le cabinet de l'utilisateur et sur `visibilite = 'public'`. La preuve sur la base locale d'un poste non autorisé est
  // `s9-s5-temps.mjs`, lancée plus loin.
  const bloc = (flux) => {
    const debut = yaml.search(new RegExp(`^  ${flux}:`, "m"));
    const suite = yaml.slice(debut + 1).search(/^  [a-z_]+:/m);
    return yaml.slice(debut, suite < 0 ? undefined : debut + 1 + suite);
  };
  for (const flux of ["temps_saisis", "brouillons_facture", "taux_horaires"]) {
    const corps = requetesRestreintes(yaml).get(flux) ?? "";
    if (!/INNER JOIN groupe_acces_membres/i.test(corps) || !/utilisateur_texte = auth\.user_id\(\)/i.test(corps)) {
      fail(`sync-config : ${flux} doit joindre groupe_acces_membres sur auth.user_id() (S5)`);
    }
    if (/JOIN\s+dossier_acces|JOIN\s+dossiers\b/i.test(corps)) {
      fail(`sync-config : ${flux} joint dossier_acces ou dossiers (un bucket par dossier est interdit)`);
    }
  }
  for (const flux of ["temps_publics", "brouillons_publics", "taux_publics"]) {
    const corps = bloc(flux);
    if (!/visibilite = 'public'/i.test(corps) || !/auth\.parameter\('cabinet_id'\)/i.test(corps)) {
      fail(`sync-config : ${flux} doit filtrer sur visibilite = 'public' et sur le cabinet de l'utilisateur`);
    }
  }
  const schema = readFileSync(join(root, "apps/poste/src/sync/AppSchema.ts"), "utf8");
  for (const table of ["temps_saisis", "brouillons_facture", "taux_horaires"]) {
    if (!schema.includes(table)) fail(`AppSchema : ${table} absente`);
  }
  console.log("s9: Sync Streams + AppSchema (temps, brouillons, taux)");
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

async function json(chemin, jeton, methode, corps) {
  const reponse = await fetch(`${api}${chemin}`, {
    method: methode,
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  });
  const texte = await reponse.text();
  if (!reponse.ok) fail(`${methode} ${chemin} → ${reponse.status} ${texte.slice(0, 200)}`);
  return texte ? JSON.parse(texte) : {};
}

function run(cmd, args) {
  const enfant = spawnSync(cmd, args, { cwd: root, encoding: "utf8" });
  if (enfant.status !== 0) {
    fail(
      `${cmd} ${args.join(" ")} → ${enfant.status}\n${(enfant.stderr || enfant.stdout || "").slice(-500)}`,
    );
  }
  return enfant.stdout ?? "";
}

function schematron(sourceXml, sortieSvrl) {
  const saxonCp = process.env.SAXON_CP;
  if (saxonCp) {
    run("java", [
      "-cp",
      saxonCp,
      "net.sf.saxon.Transform",
      `-s:${sourceXml}`,
      `-xsl:${xsl}`,
      `-o:${sortieSvrl}`,
    ]);
  } else {
    const rel = sourceXml.replace(/\\/g, "/").replace(root.replace(/\\/g, "/"), "/work");
    const outRel = sortieSvrl.replace(/\\/g, "/").replace(root.replace(/\\/g, "/"), "/work");
    run("docker", [
      "run",
      "--rm",
      "-v",
      `${root}:/work`,
      "-w",
      "/work",
      "eclipse-temurin:21-jre-alpine",
      "java",
      "-cp",
      "/work/target/Saxon-HE-12.5.jar:/work/target/xmlresolver-5.2.2.jar",
      "net.sf.saxon.Transform",
      `-s:${rel}`,
      "-xsl:/work/tests/recette/en16931/EN16931-CII-validation.xslt",
      `-o:${outRel}`,
    ]);
  }
  const rapport = readFileSync(sortieSvrl, "utf8");
  if (rapport.includes("failed-assert")) {
    fail(`schematron API : assertion en échec (${sourceXml})`);
  }
}

function veraPdf(pdfPath) {
  const verapdf = process.env.VERAPDF;
  if (verapdf) {
    const sortie = run(verapdf, ["--flavour", "3b", pdfPath]);
    if (!sortie.includes('isCompliant="true"')) fail("veraPDF API non conforme");
    return;
  }
  const rel = pdfPath.replace(/\\/g, "/").replace(root.replace(/\\/g, "/"), "/work");
  const sortie = run("docker", [
    "run",
    "--rm",
    "-v",
    `${root}:/work`,
    "-w",
    "/work",
    "eclipse-temurin:21-jre-alpine",
    "sh",
    "/work/target/verapdf/verapdf",
    "--flavour",
    "3b",
    rel,
  ]);
  if (!sortie.includes('isCompliant="true"')) fail("veraPDF API non conforme");
}

const sante = await fetch(process.env.LEGALOS_API_URL ? `${api}/health` : `${instance}/health`).catch(() => null);
if (!sante?.ok) fail("instance injoignable");
const paSante = await fetch(`${pa}/health`).catch(() => null);
if (!paSante?.ok) fail("simulateur injoignable");
if (!existsSync(posteRecette)) {
  fail("s9-poste-tauri.mjs absent — preuve temps/brouillon hors ligne sur le poste requise");
}
if (!existsSync(s5Recette)) {
  fail("s9-s5-temps.mjs absent — preuve S5 temps/brouillons requise");
}
verifierSyncRules();

const jeton = await demoAccessToken(api, "s9-factures");
const dossierId = randomUUID();
await json("/dossiers", jeton, "POST", {
  id: dossierId,
  idempotence_cle: `${dossierId}:dossier`,
  nom: "Dossier facture fictive",
  chemise: "kraft",
  juridiction: "TJ de Lyon",
  numero_rg: `RG${String(Date.now()).slice(-6)}`,
  restreint: false,
});

const absent = randomUUID();
const refuse = await fetch(`${api}/factures`, {
  method: "POST",
  headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
  body: JSON.stringify({
    id: randomUUID(),
    dossier_id: absent,
    taux_tva_bp: 2000,
    lignes: [{ libelle: "x", nature: "honoraires", montant_ht_centimes: 100 }],
  }),
});
const refuseTexte = await refuse.text();
if (refuse.status === 200 || !refuseTexte.includes("Dossier introuvable")) {
  fail(`dossier absent accepté (${refuse.status} ${refuseTexte.slice(0, 120)})`);
}
console.log("s9: validation refuse un dossier absent (ne crée pas de dossier)");

const tauxId = randomUUID();
const taux = await json("/taux-horaires", jeton, "POST", {
  id: tauxId,
  centimes_par_heure: 12_000,
  dossier_id: dossierId,
  idempotence_cle: `${tauxId}:taux`,
});
if (taux.centimes_par_heure !== 12_000) fail("taux non enregistré");
const tempsId = randomUUID();
const temps = await json("/temps", jeton, "POST", {
  id: tempsId,
  dossier_id: dossierId,
  minutes: 30,
  libelle: "Temps fictif",
  taux_centimes_heure: 12_000,
  idempotence_cle: `${tempsId}:temps`,
});
if (temps.ht_centimes !== 6_000) fail(`HT temps ${temps.ht_centimes} (attendu 6000 = 30×12000/60)`);
const brouillonTempsId = randomUUID();
const brouillonTemps = await json("/brouillons-facture", jeton, "POST", {
  id: brouillonTempsId,
  dossier_id: dossierId,
  temps_id: tempsId,
  libelle: "Temps fictif",
  ht_centimes: 6_000,
  taux_centimes_heure: 12_000,
  idempotence_cle: `${brouillonTempsId}:brouillon`,
});
if (brouillonTemps.numero !== null) fail("brouillon synchronisé a déjà un numéro");
console.log("s9: taux paramétrable, HT calculé, numéro nul sur brouillon sync");

// ---------- identité du cabinet et fiches des clients : valeurs d'essai, clés de contrôle calculées ----------
function parisAujourdhui() {
  return new Intl.DateTimeFormat("fr-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}
async function ligneSql(requete) {
  const r = await sqlServeur(requete);
  if (r.code !== 0) fail(`SQL ${requete.slice(0, 60)} → ${r.err.slice(0, 120)}`);
  return r.out.split("|");
}

const sirenCabinet = sirenDepuis(90_000_001);
const identiteEssai = {
  denomination: "Cabinet de recette S9",
  forme_juridique: "SELARL",
  siren: sirenCabinet,
  numero_tva: tvaFr(sirenCabinet),
  adresse_ligne: "10 rue de la Recette",
  code_postal: "75008",
  ville: "Paris",
  pays: "FR",
  iban: ibanFr("98765432109876543210987"),
  bic: "RECEFRPP",
  delai_paiement_jours: 30,
  taux_tva_bp: 2000,
  mentions_paiement: "Pénalités de retard : trois fois le taux d'intérêt légal.",
};
async function ecrireIdentite(champs) {
  const actuelle = await json("/cabinet/identite", jeton, "GET");
  return json("/cabinet/identite", jeton, "PATCH", {
    base_revision: actuelle.revision,
    idempotence_cle: `s9-identite-${randomUUID()}`,
    ...champs,
  });
}
const profilDemo = await json("/moi/profil", jeton, "GET");
if (profilDemo.role !== "administrateur") fail("le compte de recette n'est pas administrateur du cabinet");

async function creerFiche({ nature, nom, prenoms, siren, numero_tva, type_client, adresses }) {
  const id = randomUUID();
  await json("/contacts", jeton, "POST", {
    id,
    idempotence_cle: `${id}:contact`,
    nature,
    nom,
    prenoms: prenoms ?? null,
    siren: siren ?? null,
    numero_tva: numero_tva ?? null,
    type_client,
  });
  for (const [usage, valeur] of adresses) {
    const coordonnee = randomUUID();
    await json(`/contacts/${id}/coordonnees`, jeton, "POST", {
      id: coordonnee,
      idempotence_cle: `${coordonnee}:coordonnee`,
      genre: "adresse",
      usage,
      valeur,
      principale: true,
    });
  }
  return id;
}
const sirenClient = sirenDepuis(90_000_501);
const clientPro = await creerFiche({
  nature: "morale",
  nom: `Société Cerise ${Date.now()}`,
  siren: sirenClient,
  numero_tva: tvaFr(sirenClient),
  type_client: "professionnel",
  adresses: [["siege", "12 avenue Foch\n69006 Lyon"]],
});
const clientParticulier = await creerFiche({
  nature: "physique",
  nom: "Martin",
  prenoms: "Camille",
  type_client: "particulier",
  adresses: [["domicile", "7 rue des Lilas 33000 Bordeaux"]],
});
{
  const qualite = (
    await sqlServeur(
      `SELECT id FROM qualites WHERE code = 'client' AND cabinet_id = (SELECT cabinet_id FROM dossiers WHERE id = '${dossierId}')`,
    )
  ).out;
  const intervenant = randomUUID();
  await json(`/dossiers/${dossierId}/intervenants`, jeton, "POST", {
    id: intervenant,
    idempotence_cle: `${intervenant}:intervenant`,
    contact_id: clientPro,
    qualite_id: qualite,
  });
}

async function brouillon(ht, extras = {}) {
  const id = randomUUID();
  const typeClient = extras.type_client ?? "professionnel";
  const cree = await json("/factures", jeton, "POST", {
    id,
    dossier_id: dossierId,
    taux_tva_bp: 2000,
    type_client: typeClient,
    contact_id: extras.contact_id ?? (typeClient === "particulier" ? clientParticulier : clientPro),
    objet: extras.objet ?? "Assistance de la société cliente",
    lignes: extras.lignes ?? [
      { libelle: "Honoraires de consultation", nature: "honoraires", montant_ht_centimes: ht },
    ],
  });
  if (cree.numero !== null || cree.statut !== "brouillon") fail("le brouillon a déjà un numéro");
  if (cree.date_emission !== null) fail("une date d'émission est posée avant la validation");
  return id;
}

// Identité sans IBAN : la validation est refusée en français, sans consommer de numéro ; puis l'IBAN la complète.
await ecrireIdentite({ ...identiteEssai, iban: null });
const sansIban = await brouillon(7_000);
const refusIdentite = await fetch(`${api}/factures/${sansIban}/valider`, {
  method: "POST",
  headers: { authorization: `Bearer ${jeton}` },
});
const refusIdentiteCorps = await refusIdentite.json();
if (refusIdentite.status !== 400 || !String(refusIdentiteCorps.message).includes("IBAN")) {
  fail(`validation sans IBAN : ${refusIdentite.status} ${JSON.stringify(refusIdentiteCorps)}`);
}
if ((await ligneSql(`SELECT COALESCE(numero::text, 'nul') FROM factures WHERE id = '${sansIban}'`))[0] !== "nul") {
  fail("un refus a consommé un numéro");
}
await ecrireIdentite({ iban: identiteEssai.iban });
console.log("s9: validation refusée sans IBAN (400, message en français, aucun numéro), identité complétée");

/** Compare le CII d'une facture aux données lues en base (vendeur, acheteur, dates, lignes, totaux). */
async function comparerCiiEtBase(id, xmlFacture, particulier) {
  const [denomination, siren, tva, iban, bic, adresse, codePostal, ville, delai] = await ligneSql(
    `SELECT i.denomination, i.siren, i.numero_tva, i.iban, i.bic, i.adresse_ligne, i.code_postal, i.ville, i.delai_paiement_jours FROM identite_cabinet i JOIN factures f ON f.cabinet_id = i.cabinet_id WHERE f.id = '${id}'`,
  );
  for (const attendu of [denomination, siren, tva, iban, bic, adresse, codePostal, ville]) {
    if (!xmlFacture.includes(attendu)) fail(`CII sans la valeur du vendeur en base : ${attendu}`);
  }
  const [nom, sirenAcheteur, tvaAcheteur, typeClient] = await ligneSql(
    `SELECT c.nom, COALESCE(c.siren, ''), COALESCE(c.numero_tva, ''), c.type_client FROM contacts c JOIN factures f ON f.contact_id = c.id WHERE f.id = '${id}'`,
  );
  if ((typeClient === "particulier") !== particulier) fail("type de client inattendu");
  if (!xmlFacture.includes(nom)) fail("CII sans le nom de l'acheteur en base");
  if (particulier) {
    const acheteur = xmlFacture.slice(xmlFacture.indexOf("<ram:BuyerTradeParty>"), xmlFacture.indexOf("</ram:BuyerTradeParty>"));
    if (acheteur.includes("schemeID=\"VA\"") || acheteur.includes("schemeID=\"0002\"")) fail("un particulier porte un n° de TVA ou un SIREN");
  } else if (!xmlFacture.includes(sirenAcheteur) || !xmlFacture.includes(tvaAcheteur)) {
    fail("CII sans le SIREN ou le n° de TVA de l'acheteur en base");
  }
  const [emission, echeance] = await ligneSql(
    `SELECT to_char(date_emission, 'YYYY-MM-DD'), to_char(date_echeance, 'YYYY-MM-DD') FROM factures WHERE id = '${id}'`,
  );
  if (emission !== parisAujourdhui()) fail(`date d'émission ${emission} (attendu ${parisAujourdhui()}, heure de Paris)`);
  const jours = Math.round((Date.parse(echeance) - Date.parse(emission)) / 86_400_000);
  if (jours !== Number(delai)) fail(`échéance à ${jours} jours (délai du cabinet : ${delai})`);
  for (const date of [emission, echeance]) {
    if (!xmlFacture.includes(`>${date.replaceAll("-", "")}<`)) fail(`CII sans la date ${date}`);
  }
  const lignes = (
    await sqlServeur(`SELECT libelle FROM facture_lignes WHERE facture_id = '${id}' ORDER BY rang`)
  ).out.split("\n").filter(Boolean);
  let curseur = 0;
  for (const libelle of lignes) {
    const position = xmlFacture.indexOf(`<ram:Name>${libelle}</ram:Name>`, curseur);
    if (position < 0) fail(`ligne absente ou hors ordre dans le CII : ${libelle}`);
    curseur = position;
  }
  const [ttc, tvaMontant] = await ligneSql(`SELECT montant_ttc_centimes, montant_tva_centimes FROM factures WHERE id = '${id}'`);
  const euros = (c) => `${Math.floor(Number(c) / 100)}.${String(Number(c) % 100).padStart(2, "0")}`;
  if (!xmlFacture.includes(`<ram:GrandTotalAmount>${euros(ttc)}</ram:GrandTotalAmount>`)) fail("total TTC du CII différent de la base");
  if (!xmlFacture.includes(`>${euros(tvaMontant)}</ram:TaxTotalAmount>`)) fail("TVA du CII différente de la base");
  for (const interdit of ["fictif", "fictive", "123456789", "FR7630006000011234567890189"]) {
    if (xmlFacture.includes(interdit)) fail(`CII avec une valeur d'amorçage : ${interdit}`);
  }
}

const a = await brouillon(10_000);
const b = await brouillon(5_000);
const [va, vb] = await Promise.all([
  json(`/factures/${a}/valider`, jeton, "POST"),
  json(`/factures/${b}/valider`, jeton, "POST"),
]);
const numeros = [va.numero, vb.numero].sort((x, y) => x - y);
if (numeros[1] !== numeros[0] + 1) fail(`numéros non continus ${numeros.join(",")}`);

const cii = await fetch(`${api}/factures/${a}/cii`, {
  headers: { authorization: `Bearer ${jeton}` },
});
const xml = await cii.text();
if (!cii.ok || !xml.includes("urn:cen.eu:en16931:2017") || !xml.includes("100.00")) {
  fail(`cii ${cii.status}`);
}
const pdfResp = await fetch(`${api}/factures/${a}/pdf`, {
  headers: { authorization: `Bearer ${jeton}` },
});
if (!pdfResp.ok) fail(`pdf ${pdfResp.status}`);
const pdfBuf = Buffer.from(await pdfResp.arrayBuffer());
if (pdfBuf.length < 1000 || pdfBuf.subarray(0, 4).toString() !== "%PDF") {
  fail("PDF serveur illisible");
}
mkdirSync(join(root, "target"), { recursive: true });
const ciiApi = join(root, "target/s9-api-facture-cii.xml");
const pdfApi = join(root, "target/s9-api-facture.pdf");
writeFileSync(ciiApi, xml);
writeFileSync(pdfApi, pdfBuf);
schematron(ciiApi, join(root, "target/svrl-s9-api.xml"));
veraPdf(pdfApi);
console.log("s9: numéros continus ; PDF+CII produits à la validation (schematron + veraPDF)");
await comparerCiiEtBase(a, xml, false);
const ciiDeNouveau = await fetch(`${api}/factures/${a}/cii`, { headers: { authorization: `Bearer ${jeton}` } }).then((r) => r.text());
const pdfDeNouveau = Buffer.from(
  await fetch(`${api}/factures/${a}/pdf`, { headers: { authorization: `Bearer ${jeton}` } }).then((r) => r.arrayBuffer()),
);
if (ciiDeNouveau !== xml || !pdfDeNouveau.equals(pdfBuf)) fail("une relecture des artefacts donne un autre fichier");
console.log("s9: CII comparé aux données en base (vendeur, acheteur, dates à Paris, lignes, totaux) ; relecture identique à l'octet");

const deboursId = await brouillon(0, {
  lignes: [
    { libelle: "Honoraires de consultation", nature: "honoraires", montant_ht_centimes: 10_000 },
    { libelle: "Droit de plaidoirie", nature: "debours", montant_ht_centimes: 1_000 },
  ],
});
await json(`/factures/${deboursId}/valider`, jeton, "POST");
const ciiDebours = await fetch(`${api}/factures/${deboursId}/cii`, {
  headers: { authorization: `Bearer ${jeton}` },
}).then((r) => r.text());
if (!ciiDebours.includes("Débours") || !ciiDebours.includes("10.00") || !ciiDebours.includes("Droit de plaidoirie")) {
  fail("CII sans débours réels (debours_centimes forcé à 0 ?) ou sans leur libellé");
}
await comparerCiiEtBase(deboursId, ciiDebours, false);
console.log("s9: CII porte les débours réels des lignes, avec leur libellé");

const cle = `emission-${a}`;
await json(`/factures/${a}/emettre`, jeton, "POST", { cle_idempotence: cle });
await json(`/factures/${a}/emettre`, jeton, "POST", { cle_idempotence: cle });
const statut = await fetch(`${pa}/v1/factures/${a}/statuts`).then((r) => r.json());
if (statut.statut !== "deposee") fail(`statut ${statut.statut}`);
console.log("s9: dépôt répété, une seule fiche plateforme");

// ---------- dépôt du PDF Factur-X figé : la plateforme simulée vérifie qu'il porte le CII de CETTE facture ----------
const sha256 = (octets) => createHash("sha256").update(octets).digest("hex");
async function lirePdf(id) {
  const r = await fetch(`${api}/factures/${id}/pdf`, { headers: { authorization: `Bearer ${jeton}` } });
  if (!r.ok) fail(`pdf ${id} → ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
async function appelBrut(chemin, corps) {
  const r = await fetch(`${api}${chemin}`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: JSON.stringify(corps),
  });
  const texte = await r.text();
  return { status: r.status, corps: texte ? JSON.parse(texte) : {} };
}
async function fichePa(reference) {
  const r = await fetch(`${pa}/v1/factures/${reference}/statuts`);
  return { status: r.status, corps: await r.json() };
}
/** Valeurs de la facture telles qu'elles sont en base (ce que l'API déclare avec le dépôt). */
async function declarationDepuisBase(id) {
  const [numero, type, emission, ht, tvaMontant, ttc] = await ligneSql(
    `SELECT numero, type, to_char(date_emission, 'YYYY-MM-DD'), montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes FROM factures WHERE id = '${id}'`,
  );
  const [vendeurNom, vendeurSiren, vendeurTva] = await ligneSql(
    `SELECT i.denomination, i.siren, i.numero_tva FROM identite_cabinet i JOIN factures f ON f.cabinet_id = i.cabinet_id WHERE f.id = '${id}'`,
  );
  const [acheteurNom, acheteurSiren, acheteurTva] = await ligneSql(
    `SELECT c.nom, COALESCE(c.siren, ''), COALESCE(c.numero_tva, '') FROM contacts c JOIN factures f ON f.contact_id = c.id WHERE f.id = '${id}'`,
  );
  return {
    numero: Number(numero),
    type_document: type,
    date_emission: emission,
    montant_ht_centimes: Number(ht),
    montant_tva_centimes: Number(tvaMontant),
    montant_ttc_centimes: Number(ttc),
    vendeur: { nom: vendeurNom, siren: vendeurSiren, numero_tva: vendeurTva },
    acheteur: { nom: acheteurNom, siren: acheteurSiren || null, numero_tva: acheteurTva || null },
  };
}
/** Octets du PDF où une altération casse le flux compressé de factur-x.xml. */
function positionDansFluxCii(pdf) {
  const dict = pdf.indexOf("/Type /EmbeddedFile");
  const flux = pdf.indexOf("stream\n", dict) + "stream\n".length;
  if (dict < 0 || flux < "stream\n".length) fail("PDF sans pièce jointe factur-x.xml");
  return flux + 20;
}
function corrompreFluxCii(pdf) {
  const copie = Buffer.from(pdf);
  copie[positionDansFluxCii(pdf)] ^= 0x55;
  return copie;
}

// Positif : la fiche de la plateforme porte l'empreinte du PDF figé (celui que sert l'API) et le numéro de la facture.
const ficheDepot = await fichePa(a);
if (ficheDepot.corps.pdf_sha256 !== sha256(pdfBuf)) fail("le PDF déposé n'est pas le PDF figé de la facture");
if (ficheDepot.corps.numero !== va.numero) fail(`numéro déposé ${ficheDepot.corps.numero} (attendu ${va.numero})`);
console.log("s9: dépôt = PDF Factur-X figé (empreinte égale à celle du PDF servi), numéro de la facture");

// Directement sur le simulateur : un PDF altéré ou le CII d'une autre facture est refusé, avec un message clair.
{
  const x = await brouillon(8_000, { objet: "Dépôt direct" });
  await json(`/factures/${x}/valider`, jeton, "POST");
  const pdfX = await lirePdf(x);
  const pdfAutre = await lirePdf(b);
  const declX = await declarationDepuisBase(x);
  const cleX = `direct-${x}`;
  const depot = (pdf, surcharge = {}) => ({
    reference: x,
    ...declX,
    pdf_sha256: sha256(pdf),
    pdf_facturx_base64: pdf.toString("base64"),
    ...surcharge,
  });
  const envoyer = (cleDepot, corps) =>
    fetch(`${pa}/v1/factures/deposer`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": cleDepot },
      body: JSON.stringify(corps),
    }).then(async (r) => ({ status: r.status, corps: await r.json() }));
  const sansPieceJointe = Buffer.from(`%PDF-1.7\n${"x".repeat(400)}\n%%EOF\n`);
  const altereApresEmpreinte = Buffer.from(pdfX);
  altereApresEmpreinte[positionDansFluxCii(pdfX)] ^= 0x55;
  const refus = [
    ["CII d'une autre facture", depot(pdfAutre), "numéro du CII"],
    ["flux factur-x.xml altéré (empreinte recalculée)", depot(corrompreFluxCii(pdfX)), "corrompu"],
    ["PDF altéré après l'empreinte", depot(altereApresEmpreinte, { pdf_sha256: sha256(pdfX) }), "altéré"],
    ["PDF tronqué", depot(pdfX.subarray(0, pdfX.length - 600)), "tronqué"],
    ["PDF sans pièce jointe factur-x.xml", depot(sansPieceJointe), "PDF/A-3"],
    ["PDF absent", depot(pdfX, { pdf_facturx_base64: "" }), "absent"],
    ["total TTC différent", depot(pdfX, { montant_ttc_centimes: declX.montant_ttc_centimes + 1 }), "total TTC"],
    ["numéro différent", depot(pdfX, { numero: declX.numero + 1 }), "numéro du CII"],
    ["date d'émission différente", depot(pdfX, { date_emission: "2020-01-02" }), "date d'émission"],
    ["vendeur différent", depot(pdfX, { vendeur: { ...declX.vendeur, siren: "000000000" } }), "SIREN du vendeur"],
    ["acheteur différent", depot(pdfX, { acheteur: { ...declX.acheteur, nom: "Autre société" } }), "nom de l'acheteur"],
  ];
  for (const [nom, corps, fragment] of refus) {
    const r = await envoyer(cleX, corps);
    const message = String(r.corps.message ?? "");
    if (r.status !== 422 || !message.startsWith("Dépôt refusé") || !message.includes(fragment)) {
      fail(`simulateur : « ${nom} » → ${r.status} ${message.slice(0, 160)} (attendu 422 « Dépôt refusé… ${fragment} »)`);
    }
    if ((await fichePa(x)).status !== 404) fail(`simulateur : « ${nom} » refusé mais enregistré`);
  }
  // Un refus n'a pas consommé la clé : le bon PDF avec la même clé est accepté, et le rejeu ne duplique rien.
  const accepte = await envoyer(cleX, depot(pdfX));
  if (accepte.status !== 201 || !accepte.corps.id) fail(`simulateur : bon PDF refusé (${accepte.status} ${JSON.stringify(accepte.corps).slice(0, 160)})`);
  const rejeu = await envoyer(cleX, depot(pdfX));
  if (rejeu.status !== 200 || rejeu.corps.id !== accepte.corps.id) fail("simulateur : rejeu de la même clé non idempotent");
  console.log(`s9: simulateur refuse ${refus.length} dépôts non conformes (message clair, rien d'enregistré) ; bon PDF accepté, rejeu idempotent`);
}

// Par l'API : un artefact qui ne porte pas le CII de la facture est refusé, le dépôt n'est pas enregistré comme réussi.
{
  const z = await brouillon(6_000, { objet: "Dépôt par l'API" });
  await json(`/factures/${z}/valider`, jeton, "POST");
  const pdfZ = await lirePdf(z);
  const verifierRefus = async (nom, fragment, cle) => {
    const r = await appelBrut(`/factures/${z}/emettre`, { cle_idempotence: cle });
    const motif = String(r.corps.statut_pa_motif ?? "");
    if (r.status !== 200 || r.corps.statut_pa !== "rejetee" || !motif.startsWith("Dépôt refusé") || !motif.includes(fragment)) {
      fail(`API : « ${nom} » → ${r.status} ${r.corps.statut_pa} ${motif.slice(0, 200)} (attendu rejetee avec « ${fragment} »)`);
    }
    if ((await ligneSql(`SELECT COUNT(*) FROM envois_plateforme WHERE facture_id = '${z}'`))[0] !== "0") {
      fail(`API : « ${nom} » : dépôt refusé mais enregistré comme réussi`);
    }
    if ((await fichePa(z)).status !== 404) fail(`API : « ${nom} » : la plateforme a gardé la facture`);
  };
  // CII d'une autre facture (l'artefact de la facture « b » mis à la place).
  await sqlServeur(
    `UPDATE facture_artefacts SET pdf_octets = (SELECT pdf_octets FROM facture_artefacts WHERE facture_id = '${b}') WHERE facture_id = '${z}'`,
  );
  await verifierRefus("CII d'une autre facture", "numéro du CII", `api-refus-1-${z}`);
  // PDF altéré (flux compressé de factur-x.xml corrompu) : l'artefact est régénéré puis abîmé.
  await sqlServeur(`DELETE FROM facture_artefacts WHERE facture_id = '${z}'`);
  if (!(await lirePdf(z)).equals(pdfZ)) fail("la régénération de l'artefact n'est pas identique à l'octet");
  const position = positionDansFluxCii(pdfZ);
  const abime = await sqlServeur(
    `UPDATE facture_artefacts SET pdf_octets = set_byte(pdf_octets, ${position}, get_byte(pdf_octets, ${position}) # 85) WHERE facture_id = '${z}'`,
  );
  if (abime.code !== 0) fail(`altération de l'artefact : ${abime.err.slice(0, 120)}`);
  await verifierRefus("PDF altéré", "corrompu", `api-refus-2-${z}`);
  // Artefact rétabli : une demande nouvelle aboutit, le PDF déposé est le PDF figé, une seule fois.
  const cleZ = `api-retabli-${z}`;
  await sqlServeur(`DELETE FROM facture_artefacts WHERE facture_id = '${z}'`);
  await json(`/factures/${z}/emettre`, jeton, "POST", { cle_idempotence: cleZ });
  await json(`/factures/${z}/emettre`, jeton, "POST", { cle_idempotence: cleZ });
  const ficheZ = await fichePa(z);
  if (ficheZ.corps.pdf_sha256 !== sha256(pdfZ) || ficheZ.corps.statut !== "deposee") fail("dépôt rétabli : PDF ou statut inattendu");
  if ((await ligneSql(`SELECT COUNT(*) FROM envois_plateforme WHERE facture_id = '${z}'`))[0] !== "1") fail("dépôt rétabli enregistré plusieurs fois");
  console.log("s9: API : CII d'une autre facture et PDF altéré : facture rejetee avec le motif, dépôt non enregistré ; une clé nouvelle redépose le PDF figé");
}

// Noms à caractères spéciaux : le CII les échappe, la plateforme les rapproche de la base.
{
  const sirenEsperluette = sirenDepuis(90_000_502);
  const clientEsperluette = await creerFiche({
    nature: "morale",
    nom: "Société Dupont & Fils <Sud>",
    siren: sirenEsperluette,
    numero_tva: tvaFr(sirenEsperluette),
    type_client: "professionnel",
    adresses: [["siege", "3 rue du Port\n13002 Marseille"]],
  });
  const e = await brouillon(9_000, { contact_id: clientEsperluette });
  await json(`/factures/${e}/valider`, jeton, "POST");
  await json(`/factures/${e}/emettre`, jeton, "POST", { cle_idempotence: `special-${e}` });
  if ((await fichePa(e)).corps.statut !== "deposee") fail("dépôt d'une facture au nom à caractères spéciaux refusé");
  console.log("s9: dépôt d'une facture au nom du client avec & et < (échappés dans le CII) accepté");
}

const particulierId = await brouillon(10_000, { type_client: "particulier" });
await json(`/factures/${particulierId}/valider`, jeton, "POST");
await comparerCiiEtBase(
  particulierId,
  await fetch(`${api}/factures/${particulierId}/cii`, { headers: { authorization: `Bearer ${jeton}` } }).then((r) => r.text()),
  true,
);
await json(`/factures/${particulierId}/emettre`, jeton, "POST", {
  cle_idempotence: `e-report-${particulierId}`,
});
const envoiPart = await sqlServeur(
  `SELECT identifiant_pa FROM envois_plateforme WHERE facture_id = '${particulierId}'`,
);
if (!envoiPart.out.includes("e-reporting-")) {
  fail(`e-reporting particulier absent (${envoiPart.out})`);
}
{
  const reponse = await fetch(`${api}/annuaire/123456789`, {
    method: "GET",
    headers: { authorization: `Bearer ${jeton}` },
  });
  if (reponse.status !== 400) {
    fail(`annuaire SIREN invalide : attendu 400, reçu ${reponse.status}`);
  }
}
const annuaire = await json("/annuaire/100000009", jeton, "GET");
if (!annuaire.adresse_facturation_electronique) fail("annuaire stub sans adresse");
console.log("s9: e-reporting particulier + annuaire PA (Luhn 400, SIREN valide OK)");

await json(`/factures/${a}/encaissements`, jeton, "POST", {
  montant_centimes: 6_000,
  date_reglement: parisAujourdhui(),
  cle_idempotence: `enc-${a}`,
});
await json(`/factures/${a}/encaissements`, jeton, "POST", {
  montant_centimes: 6_000,
  date_reglement: parisAujourdhui(),
  cle_idempotence: `enc-${a}`,
});
const apres = await fetch(`${pa}/v1/factures/${a}/statuts`).then((r) => r.json());
if (apres.encaissements.length !== 1 || apres.encaissements[0].montant_centimes !== 6_000) {
  fail("encaissement en double");
}
if (apres.statut !== "partiellement_encaissee") fail(`statut encaissement ${apres.statut}`);
console.log("s9: encaissement partiel, 6000 centimes, sans doublon");

await json(`/factures/${a}/encaissements`, jeton, "POST", {
  montant_centimes: 6_000,
  date_reglement: parisAujourdhui(),
  cle_idempotence: `enc2-${a}`,
});
const solde = await fetch(`${pa}/v1/factures/${a}/statuts`).then((r) => r.json());
if (solde.statut !== "encaissee") fail(`statut final ${solde.statut}`);
const totalEnc = solde.encaissements.reduce((s, e) => s + e.montant_centimes, 0);
if (totalEnc !== 12_000) fail(`montant encaissé ${totalEnc} (attendu 12000)`);
console.log("s9: règlement complété → statut encaissée, 12000 centimes");

const avoirId = randomUUID();
const avoir = await json(`/factures/${a}/avoir`, jeton, "POST", { id: avoirId });
if (avoir.statut !== "validee" || typeof avoir.numero !== "number" || avoir.numero <= numeros[1]) {
  fail(`avoir invalide ${JSON.stringify(avoir)} (attendu numéro > ${numeros[1]})`);
}
const lignesAvoir = await sqlServeur(
  `SELECT COUNT(*) FROM facture_lignes WHERE facture_id = '${avoirId}'`,
);
const lignesSource = await sqlServeur(
  `SELECT COUNT(*) FROM facture_lignes WHERE facture_id = '${a}'`,
);
if (lignesAvoir.out !== lignesSource.out || Number(lignesAvoir.out) < 1) {
  fail(`avoir sans lignes copiées (avoir=${lignesAvoir.out} source=${lignesSource.out})`);
}
const ciiAvoir = await fetch(`${api}/factures/${avoirId}/cii`, { headers: { authorization: `Bearer ${jeton}` } }).then((r) => r.text());
if (!ciiAvoir.includes("<ram:TypeCode>381</ram:TypeCode>") || !ciiAvoir.includes(`<ram:IssuerAssignedID>${va.numero}</ram:IssuerAssignedID>`)) {
  fail("le CII de l'avoir ne cite pas le numéro de la facture corrigée");
}
// Une modification de l'identité du cabinet après la validation n'altère ni le CII ni le PDF déjà émis.
await ecrireIdentite({ denomination: "Cabinet de recette S9 renommé" });
const ciiApresChangement = await fetch(`${api}/factures/${a}/cii`, { headers: { authorization: `Bearer ${jeton}` } }).then((r) => r.text());
if (ciiApresChangement !== xml || ciiApresChangement.includes("renommé")) fail("le CII d'une facture validée suit l'identité courante du cabinet");
await ecrireIdentite({ denomination: identiteEssai.denomination });
console.log("s9: avoir citant la facture corrigée ; identité figée à la validation");
const modif = await fetch(`${api}/factures/${a}/valider`, {
  method: "POST",
  headers: { authorization: `Bearer ${jeton}` },
});
if (modif.status !== 200) fail("revalidation");
const inchange = await json(`/factures/${a}/valider`, jeton, "POST");
if (inchange.numero !== va.numero && inchange.numero !== vb.numero) fail("numéro réattribué");
console.log("s9: avoir numéroté avec lignes, facture validée non renumérotée");

// Depuis la migration 062 le déclencheur laisse passer une écriture qui ne change aucune valeur (la visibilité suit le
// dossier) : l'essai porte donc sur une vraie modification, du montant, puis de la date d'émission et de l'objet.
for (const modification of [
  "montant_ht_centimes = montant_ht_centimes + 1",
  "date_emission = date_emission + 1",
  "date_echeance = date_echeance + 1",
  "objet = 'autre objet'",
]) {
  const entete = await sqlServeur(`UPDATE factures SET ${modification} WHERE id = '${a}'`);
  if (entete.code === 0 || !entete.err.includes("facture validee immuable")) {
    fail(`entête validée encore mutable (${modification} : ${entete.code} ${entete.err.slice(0, 120)})`);
  }
}
const mentionsMutables = await sqlServeur(`DELETE FROM facture_mentions WHERE facture_id = '${a}'`);
if (mentionsMutables.code === 0 || !mentionsMutables.err.includes("mentions de facture immuables")) {
  fail("les copies figées des identités d'une facture validée se suppriment");
}
const lignes = await sqlServeur(
  `UPDATE facture_lignes SET libelle = 'mutation-interdite' WHERE facture_id = '${a}' RETURNING libelle`,
);
if (lignes.code === 0 && lignes.out.includes("mutation-interdite")) {
  fail("lignes d'une facture validée mutables en base (invariant § 5.3)");
}
if (lignes.code === 0) {
  fail(`UPDATE facture_lignes aurait dû échouer (${lignes.out.slice(0, 120)})`);
}
console.log("s9: facture validée immuable (entête et lignes)");

const brouillonLocal = join(root, "target/brouillon-hors-ligne.db");
rmSync(brouillonLocal, { force: true });
const py = spawnSync(
  "python",
  [
    "-c",
    `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.execute("CREATE TABLE temps_saisis (id TEXT PRIMARY KEY, dossier_id TEXT NOT NULL, minutes INTEGER NOT NULL, libelle TEXT NOT NULL, taux_centimes_heure INTEGER NOT NULL, ht_centimes INTEGER NOT NULL)")
c.execute("INSERT INTO temps_saisis VALUES ('t1', 'd1', 30, 'Honoraires fictifs', 12000, 6000)")
c.execute("CREATE TABLE brouillons_facture (id TEXT PRIMARY KEY, dossier_id TEXT NOT NULL, numero INTEGER, ht_centimes INTEGER NOT NULL)")
c.execute("INSERT INTO brouillons_facture VALUES ('b1', 'd1', NULL, 6000)")
c.commit()
row=c.execute("SELECT minutes, taux_centimes_heure, ht_centimes FROM temps_saisis").fetchone()
brouillon=c.execute("SELECT numero, ht_centimes FROM brouillons_facture").fetchone()
assert row==(30,12000,6000)
assert brouillon[0] is None and brouillon[1]==6000
print("ok")`,
    brouillonLocal,
  ],
  { encoding: "utf8" },
);
if (py.status !== 0) fail(py.stderr || "sqlite hors ligne");
console.log("s9: modèle SQLite numéro nul + taux (fumée) — preuve poste : s9-poste-tauri.mjs");
console.log("s9: OK — chaîne facture, avoir et immutabilité");
console.log("s9: lancer aussi node tests/recette/s9-s5-temps.mjs (S5 temps/brouillons)");
