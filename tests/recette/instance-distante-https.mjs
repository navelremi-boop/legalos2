#!/usr/bin/env node
/**
 * Stabilisation du poste — build release contre une instance servie en HTTPS sous un nom autre que localhost.
 *
 * Critère (PLAN) : certificat émis par une autorité installée pour l'essai dans le magasin de l'ordinateur
 * (mkcert) ; connexion, synchronisation initiale, modification, retour du serveur ; CSP du build distribué.
 *
 * Prérequis, hors de la recette (réglage de sécurité de l'ordinateur, à la main) :
 *   mkcert -install      avant l'essai
 *   mkcert -uninstall    après l'essai
 *
 * Usage : node tests/recette/instance-distante-https.mjs [--sans-build]
 * Ne journalise aucun secret.
 */
import { randomUUID, X509Certificate } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, racineInstance, sqlServeur } from "./lib/poste-session.mjs";

const racine = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hote = (process.env.LEGALOS_HTTPS_HOTE ?? hostname()).toLowerCase();
const port = process.env.CADDY_HTTPS_PORT ?? "8443";
const portHttp = process.env.CADDY_HOST_PORT ?? "8088";
process.env.LEGALOS_INSTANCE_URL = `https://${hote}:${port}`;
process.env.LEGALOS_POSTE_PROFIL = "release";

const cible = join(racine, "target-recette");
const exe = join(cible, "release", "legal-os-poste.exe");
const session = creerSession("instance-https");
const { fail, ok, ouvrirPoste, stopApp, evaluate, apiJson, fermer } = session;
const marque = String(Date.now()).slice(-6);

const BASE = ["instance/docker-compose.yml"];
const HTTPS = [...BASE, "instance/docker-compose.https.yml"];

function compose(fichiers, env = process.env) {
  const r = spawnSync(
    "docker",
    ["compose", ...fichiers.flatMap((f) => ["-f", f]), "--env-file", ".env", "up", "-d", "--wait"],
    { cwd: racineInstance(), env, stdio: "inherit" },
  );
  return r.status === 0;
}

function mkcert(args) {
  const r = spawnSync("mkcert", args, { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) fail(`mkcert ${args[0]} exit ${r.status ?? "introuvable"}`);
  return r.stdout.trim();
}

/** L'autorité mkcert doit être dans le magasin du système ; Node lit alors le même magasin que le poste. */
function exigerAutoriteInstallee() {
  const pem = readFileSync(join(mkcert(["-CAROOT"]), "rootCA.pem"), "utf8");
  const empreinte = new X509Certificate(pem).fingerprint256;
  const systeme = tls.getCACertificates("system");
  if (!systeme.some((c) => new X509Certificate(c).fingerprint256 === empreinte)) {
    fail("autorité d'essai absente du magasin de l'ordinateur : lancer « mkcert -install » puis relancer");
  }
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), ...systeme]);
}

function construirePosteRelease() {
  const configPath = join(tmpdir(), `legalos-https-build-${marque}.json`);
  writeFileSync(
    configPath,
    JSON.stringify({
      build: {
        frontendDist: "../dist-recette",
        beforeBuildCommand: "pnpm exec vite build --outDir dist-recette --emptyOutDir",
      },
    }),
  );
  ok("construction release du poste");
  const r = spawnSync("cmd.exe", ["/d", "/s", "/c", `pnpm tauri build --no-bundle --config ${configPath}`], {
    cwd: join(racine, "apps", "poste"),
    env: {
      ...process.env,
      CARGO_TARGET_DIR: cible,
      VITE_LEGALOS_RECETTE_HOOKS: "1",
      LIBCLANG_PATH: process.env.LIBCLANG_PATH ?? "C:\\Program Files\\LLVM\\bin",
    },
    stdio: "inherit",
    windowsHide: true,
  });
  if (r.status !== 0) fail(`construction du poste exit ${r.status ?? 1}`);
}

async function attendre(description, delaiMs, condition) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  fail(description);
}

async function lireLocal(send, id) {
  const rows = await evaluate(send, `window.__legalosRecette.lireSqlite("SELECT nom FROM dossiers WHERE id = '${id}'")`);
  return Array.isArray(rows) && rows.length > 0 ? String(rows[0].nom ?? rows[0][0] ?? "") : null;
}

async function parcours() {
  const jeton = await demoAccessToken(session.api, `https-${marque}`);

  const dossierId = randomUUID();
  const nomInitial = `Distante ${marque}`;
  const creation = await apiJson(jeton, "POST", "/dossiers", {
    id: dossierId,
    idempotence_cle: `https-creer-${dossierId}`,
    nom: nomInitial,
    chemise: "kraft",
    juridiction: "Tribunal judiciaire de Paris",
    numero_rg: `26/${marque}`,
    restreint: false,
    type_dossier: "conseil",
    etape: "ouverture",
  });
  if (creation.status !== 200 && creation.status !== 201) fail(`création dossier → ${creation.status}`);

  const { child, page } = await ouvrirPoste(`https${marque}`, 9391, {
    email: demoEmail,
    password: demoPassword,
    secret: totpSecretB32,
    nomAppareil: `Poste distant ${marque}`,
    mode: "copie",
  });
  try {
    ok("connexion en HTTPS");
    await attendre("dossier absent après la synchronisation initiale", 90_000, async () => {
      return (await lireLocal(page.send, dossierId)) === nomInitial;
    });
    ok("synchronisation initiale");

    // Essai négatif : le binaire construit porte la CSP distribuée, l'instance HTTP locale lui est fermée.
    const bloque = await evaluate(
      page.send,
      `fetch("http://127.0.0.1:${portHttp}/health", { mode: "no-cors" }).then(() => false, () => true)`,
    );
    if (!bloque) fail("le build release joint http://127.0.0.1 : CSP de développement embarquée");
    ok("CSP distribuée : origine localhost en clair refusée");

    const nomPoste = `Poste ${marque}`;
    await evaluate(
      page.send,
      `window.__legalosRecette.patchChamp("dossiers", ${JSON.stringify(dossierId)}, "nom", ${JSON.stringify(nomPoste)})`,
    );
    await attendre("modification du poste absente du serveur", 90_000, async () => {
      return String(await sqlServeur(`SELECT nom FROM dossiers WHERE id = '${dossierId}'`)) === nomPoste;
    });
    ok("modification du poste arrivée sur le serveur");

    const nomServeur = `Serveur ${marque}`;
    const revision = Number(await sqlServeur(`SELECT revision FROM dossiers WHERE id = '${dossierId}'`));
    const patch = await apiJson(jeton, "PATCH", `/dossiers/${dossierId}`, {
      nom: nomServeur,
      base_revision: revision,
      idempotence_cle: `https-serveur-${dossierId}`,
    });
    if (patch.status !== 200) fail(`modification côté serveur → ${patch.status}`);
    await attendre("retour du serveur absent du poste", 90_000, async () => {
      return (await lireLocal(page.send, dossierId)) === nomServeur;
    });
    ok("retour du serveur arrivé sur le poste");
  } finally {
    page.ws.close();
    await stopApp(child);
  }
}

async function main() {
  if (process.platform !== "win32") fail("essai prévu sur Windows");
  if (hote === "localhost") fail("le nom de l'instance ne doit pas être localhost");
  exigerAutoriteInstallee();

  if (!process.argv.includes("--sans-build")) construirePosteRelease();
  if (!existsSync(exe)) fail(`binaire release absent (${exe})`);
  process.env.CARGO_TARGET_DIR = cible;

  const certs = mkdtempSync(join(tmpdir(), "legalos-https-certs-"));
  try {
    mkcert(["-cert-file", join(certs, "cert.pem"), "-key-file", join(certs, "key.pem"), hote]);
    if (!compose(HTTPS, { ...process.env, LEGALOS_HTTPS_CERT_DIR: certs.replaceAll("\\", "/") })) {
      fail("instance HTTPS non démarrée");
    }
    ok(`instance servie sur ${process.env.LEGALOS_INSTANCE_URL}`);
    await parcours();
  } finally {
    fermer();
    // Retour à l'instance en HTTP seul avant de supprimer la clé privée d'essai.
    if (!compose(BASE)) console.error("instance-https: retour à l'instance HTTP à faire à la main");
    rmSync(certs, { recursive: true, force: true });
  }
  console.log("instance-https: OK");
}

main().catch((err) => {
  console.error(`instance-https: FAIL — ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
