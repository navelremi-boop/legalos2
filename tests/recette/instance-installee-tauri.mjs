#!/usr/bin/env node
/**
 * Instance installée par `cargo xtask install`, poste Tauri réel (J8, consigne de l'architecte du 01/12/2026).
 *
 * L'identifiant du cabinet d'une instance installée est aléatoire : le poste ne peut pas le connaître d'avance.
 * Cette recette installe une instance neuve (projet Docker `legalos-install`, ports propres, `.env` de production
 * écrit par `cargo xtask install` dans un dossier jetable : le `.env` du poste de développement n'est jamais touché),
 * puis prouve que le poste :
 *   1. se connecte avec le compte créé par l'installation (mot de passe et secret TOTP aléatoires, jamais affichés) ;
 *   2. termine sa synchronisation initiale et reçoit le cabinet aléatoire (≠ identifiant de démonstration) ;
 *   3. lit ses Réglages (nom du cabinet, modèle de référence des dossiers) et les écrit ;
 *   4. voit le serveur confirmer les deux écritures ;
 *   5. rouvert sans jeton en mémoire, retrouve son cabinet (identifiant conservé avec la session) et ses Réglages.
 *
 * Prérequis : Docker, Cargo, pnpm ; poste Windows (app Tauri en `tauri dev`). Un seul poste Tauri à la fois (port 9222).
 * Aucun secret réel : tout est généré par l'installation, dans la durée de la recette, puis détruit (`down -v`).
 * Usage : node tests/recette/instance-installee-tauri.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_CABINET_ID } from "../../apps/poste/src/sync/demoCabinet.ts";
import { accessToken } from "./lib/demo-auth.mjs";

const ETIQUETTE = "instance-installee";
const racine = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const PROJET = "legalos-install";
const PORTS = { caddy: 8288, postgres: 5436, api: 18280, garage: 3902, smtp: 15025, imap: 15143, pa: 18290 };
const instanceUrl = `http://127.0.0.1:${PORTS.caddy}`;
const POSTE_ID = "installee";
const PORT_WEBVIEW = "9222";
const marque = String(Date.now()).slice(-6);
const captures = join(racine, "target", "controle-instance-installee");
const cibleBuild = join(racine, "target-recette");

process.env.LEGALOS_INSTANCE_URL = instanceUrl;
// Importé après la variable : la session lit l'adresse de l'instance à sa création.
const { creerSession, sleep } = await import("./lib/poste-session.mjs");

const dossierInstall = mkdtempSync(join(tmpdir(), "legalos-install-"));
const envInstall = join(dossierInstall, ".env");
let stackCreee = false;
let session = null;
let app = null;
let page = null;

function fail(message) {
  console.error(`${ETIQUETTE}: FAIL — ${message}`);
  throw new Error(message);
}

function ok(message) {
  console.log(`${ETIQUETTE}: OK — ${message}`);
}

function lancer(commande, args, options = {}) {
  return spawnSync(commande, args, {
    cwd: racine,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
    env: { ...process.env, ...(options.env ?? {}) },
  });
}

function portOccupe(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function composeArgs(...args) {
  return ["compose", "-p", PROJET, "-f", "instance/docker-compose.yml", "--env-file", envInstall, ...args];
}

function sql(requete) {
  const r = lancer("docker", composeArgs("exec", "-T", "postgres", "psql", "-U", "legalos", "-d", "legalos", "-tAc", requete));
  if (r.status !== 0) fail(`psql exit ${r.status} : ${String(r.stderr).slice(0, 200)}`);
  return String(r.stdout).trim();
}

/** `.env.example` du dépôt avec les ports de cette instance : l'installation écrit son `.env` à partir de lui. */
function preparerExemple() {
  const exemple = readFileSync(join(racine, ".env.example"), "utf8");
  const remplacements = new Map([
    ["CADDY_HTTP_PORT=", `CADDY_HTTP_PORT=${PORTS.caddy}`],
    ["POSTGRES_PORT=", `POSTGRES_PORT=${PORTS.postgres}`],
    ["API_HOST_PORT=", `API_HOST_PORT=${PORTS.api}`],
  ]);
  const lignes = exemple.split("\n").map((ligne) => {
    for (const [debut, nouvelle] of remplacements) if (ligne.startsWith(debut)) return nouvelle;
    if (ligne.startsWith("DATABASE_URL=")) return ligne.replace("localhost:5432", `localhost:${PORTS.postgres}`);
    return ligne;
  });
  lignes.push(
    `GARAGE_HOST_PORT=${PORTS.garage}`,
    `GREENMAIL_SMTP_PORT=${PORTS.smtp}`,
    `GREENMAIL_IMAP_PORT=${PORTS.imap}`,
    `PA_HOST_PORT=${PORTS.pa}`,
  );
  writeFileSync(join(dossierInstall, ".env.example"), lignes.join("\n"), "utf8");
}

function installer() {
  const env = { LEGALOS_INSTALL_RACINE: dossierInstall };
  // Première passe : écrit le `.env` de production (secrets aléatoires). La base n'existe pas encore : l'échec est attendu.
  const premiere = lancer("cargo", ["xtask", "install"], { env });
  if (!existsSync(envInstall)) fail(`cargo xtask install n'a pas écrit .env (exit ${premiere.status}) : ${String(premiere.stderr).slice(-400)}`);
  const texte = readFileSync(envInstall, "utf8");
  if (/^LEGALOS_MODE=/m.test(texte)) fail("le .env installé porte LEGALOS_MODE : ce n'est pas une installation de production");
  if (!texte.includes(`localhost:${PORTS.postgres}`)) fail("le .env installé ne vise pas la base de la recette");
  ok("`cargo xtask install` a écrit le .env de production (secrets aléatoires, sans mode développement)");

  const montee = lancer("docker", composeArgs("up", "-d", "--wait", "caddy"), { stdio: ["ignore", "pipe", "pipe"] });
  stackCreee = true;
  if (montee.status !== 0) fail(`docker compose up exit ${montee.status} : ${String(montee.stderr).slice(-600)}`);

  // Seconde passe : crée le premier administrateur dans la base de l'instance.
  const seconde = lancer("cargo", ["xtask", "install"], { env });
  if (seconde.status !== 0) fail(`cargo xtask install (administrateur) exit ${seconde.status} : ${String(seconde.stderr).slice(-400)}`);
  const sortie = String(seconde.stdout);
  const lire = (motif) => motif.exec(sortie)?.[1]?.trim() ?? "";
  const compte = {
    email: lire(/^email:\s*(.+)$/m),
    motDePasse: lire(/^mot de passe:\s*(.+)$/m),
    totp: lire(/^secret TOTP \(base32\):\s*(.+)$/m),
  };
  if (!compte.email || !compte.motDePasse || !compte.totp) fail("la sortie de l'installation ne donne pas le compte administrateur");
  ok("`cargo xtask install` a créé l'administrateur (mot de passe et secret TOTP aléatoires, non affichés)");
  return compte;
}

async function attendreSante() {
  const debut = Date.now();
  while (Date.now() - debut < 120_000) {
    const r = await fetch(`${instanceUrl}/health`).catch(() => null);
    if (r?.ok) return;
    await sleep(1_000);
  }
  fail(`instance installée injoignable (${instanceUrl}/health)`);
}

async function attendre(libelle, lecture, attendu, delaiMs = 60_000) {
  const debut = Date.now();
  let derniere;
  while (Date.now() - debut < delaiMs) {
    derniere = await lecture();
    if (attendu(derniere)) return derniere;
    await sleep(500);
  }
  fail(`délai dépassé : ${libelle} (dernière valeur : ${JSON.stringify(derniere)})`);
}

const evaluer = (expression, delai) => session.evaluate(page.send, expression, delai);

async function ouvrirReglages() {
  await attendre("menu du compte", () => evaluer(`Boolean(document.querySelector("[data-testid=menu-compte]"))`), Boolean, 30_000);
  if (!(await evaluer(`Boolean(document.querySelector("[data-testid=ecran-reglages]"))`))) {
    await evaluer(`document.querySelector("[data-testid=menu-compte]")?.click()`);
    await sleep(300);
    await evaluer(`document.querySelector("[data-testid=menu-reglages]")?.click()`);
  }
  await attendre("écran Réglages", () => evaluer(`Boolean(document.querySelector("[data-testid=ecran-reglages]"))`), Boolean, 20_000);
}

async function ouvrirSection(id) {
  await evaluer(`document.querySelector("[data-testid=reglages-section-${id}]")?.click()`);
  await sleep(300);
}

async function valeurChamp(id) {
  return String((await evaluer(`document.getElementById(${JSON.stringify(id)})?.value ?? ""`)) ?? "");
}

async function capture(nom) {
  const reponse = await page.send("Page.captureScreenshot", { format: "png" });
  const donnees = reponse.result?.data;
  if (!donnees) return;
  mkdirSync(captures, { recursive: true });
  const chemin = join(captures, `${nom}.png`);
  writeFileSync(chemin, Buffer.from(donnees, "base64"));
  console.log(`${ETIQUETTE}: capture ${chemin}`);
}

async function arreterPoste() {
  try {
    page?.ws.close();
  } catch {
    /* déjà fermé */
  }
  page = null;
  if (app !== null) await session.stopApp(app);
  app = null;
}

function arreterOrphelins() {
  spawnSync("taskkill", ["/F", "/IM", "legal-os-poste.exe", "/T"], { stdio: "ignore" });
}

/**
 * Une instance installée tourne en production : son API n'accepte que les origines de l'application installée
 * (`tauri://localhost`, `http://tauri.localhost`), pas le serveur Vite du poste de développement. Le poste de cette
 * recette est donc le binaire à interface embarquée (même construction que `conflits-poste-tauri.mjs --build`, dossier
 * cible à part), avec les crochets de recette.
 */
function construirePoste() {
  const configPath = join(tmpdir(), `legalos-${ETIQUETTE}-build-${marque}.json`);
  writeFileSync(
    configPath,
    JSON.stringify({
      build: {
        frontendDist: "../dist-recette",
        beforeBuildCommand: "pnpm exec vite build --outDir dist-recette --emptyOutDir",
      },
    }),
  );
  console.log(`${ETIQUETTE}: construction du poste à interface embarquée`);
  const r = spawnSync("cmd.exe", ["/d", "/s", "/c", `pnpm tauri build --debug --no-bundle --config ${configPath}`], {
    cwd: join(racine, "apps/poste"),
    env: {
      ...process.env,
      RUST_BACKTRACE: "1",
      CARGO_TARGET_DIR: cibleBuild,
      VITE_LEGALOS_RECETTE_HOOKS: "1",
      LIBCLANG_PATH: process.env.LIBCLANG_PATH ?? "C:\\Program Files\\LLVM\\bin",
    },
    stdio: "inherit",
    windowsHide: true,
  });
  if (r.status !== 0) fail(`construction du poste exit ${r.status ?? 1}`);
  if (!existsSync(join(cibleBuild, "debug", "legal-os-poste.exe"))) fail("binaire du poste absent après construction");
}

async function main() {
  for (const [nom, port] of Object.entries(PORTS)) {
    if (await portOccupe(port)) fail(`port ${port} (${nom}) déjà occupé : une instance de ce projet traîne ? (docker compose -p ${PROJET} down -v)`);
  }
  if (await portOccupe(Number(PORT_WEBVIEW))) fail(`port ${PORT_WEBVIEW} occupé : un poste Tauri tourne déjà (un seul à la fois)`);

  construirePoste();
  preparerExemple();
  const compte = installer();
  await attendreSante();

  // L'identifiant du cabinet est celui de la base installée : aléatoire, pas celui de la démonstration.
  const cabinets = sql("SELECT id || '|' || nom FROM cabinets").split(/\r?\n/).filter(Boolean);
  if (cabinets.length !== 1) fail(`l'instance installée doit porter exactement un cabinet (${cabinets.length})`);
  const [cabinetId, nomInitial] = cabinets[0].split("|");
  if (cabinetId === DEMO_CABINET_ID) fail("l'instance installée porte l'identifiant de démonstration");
  ok(`cabinet de l'instance installée : identifiant aléatoire, différent de la démonstration (nom d'origine « ${nomInitial} »)`);

  // Les deux installations (cargo xtask) sont faites : la session cherche le binaire dans le dossier cible du poste.
  process.env.CARGO_TARGET_DIR = cibleBuild;
  session = creerSession(ETIQUETTE);
  arreterOrphelins();
  session.resetPostes([POSTE_ID]);

  // 1 et 2. Connexion et synchronisation initiale depuis une base locale vide.
  const ouvert = await session.ouvrirPoste(POSTE_ID, PORT_WEBVIEW, {
    email: compte.email,
    password: compte.motDePasse,
    secret: compte.totp,
    nomAppareil: "Poste recette instance installée",
    forcer: true,
    mode: "copie",
  });
  app = ouvert.child;
  page = ouvert.page;
  const locaux = await attendre(
    "cabinet dans la base locale",
    () => evaluer(`window.__legalosRecette.lireSqlite("SELECT id, nom FROM cabinets")`),
    (lignes) => Array.isArray(lignes) && lignes.length === 1,
    120_000,
  );
  if (locaux[0].id !== cabinetId) fail(`le poste a reçu un autre cabinet (${locaux[0].id})`);
  await attendre(
    "fin de la synchronisation initiale",
    () => evaluer(`localStorage.getItem("legalos.initial_sync_done")`),
    (v) => v === "1",
    60_000,
  );
  const conserve = await evaluer(`localStorage.getItem("legalos.cabinet_id")`);
  if (conserve !== cabinetId) fail(`l'identifiant conservé avec la session ne vient pas du jeton (${conserve})`);
  ok("connexion, synchronisation initiale terminée, cabinet reçu = cabinet du jeton conservé avec la session");

  // 3. Lecture des Réglages.
  await ouvrirReglages();
  if (await evaluer(`Boolean(document.querySelector("[data-testid=reglages-cabinet-inconnu]"))`)) {
    fail("Réglages affiche « cabinet pas encore connu » alors que la synchronisation est terminée");
  }
  const nomLu = await attendre("nom du cabinet lu dans Réglages", () => valeurChamp("cabinet-nom"), (v) => v === nomInitial);
  ok(`Réglages lit le nom du cabinet (« ${nomLu} »)`);

  // 3 et 4. Écriture du nom : base locale, file d'envoi, API, serveur.
  const nouveauNom = `Cabinet installé ${marque}`;
  await session.setField(page.send, "cabinet-nom", nouveauNom);
  await evaluer(`document.getElementById("reglages-cabinet")?.requestSubmit()`);
  await attendre("nom confirmé par le serveur", () => sql("SELECT nom FROM cabinets"), (v) => v === nouveauNom, 90_000);
  ok(`le serveur confirme le nom écrit dans Réglages (« ${nouveauNom} »)`);
  await capture("1-reglages-cabinet-installe");

  // Référence des dossiers : lecture par l'API avec l'identifiant du cabinet, écriture, confirmation.
  const jeton = await accessToken(`${instanceUrl}/api`, {
    email: compte.email,
    password: compte.motDePasse,
    totpSecret: compte.totp,
    nomAppareil: "Sonde recette instance installée",
  });
  const entetes = { authorization: `Bearer ${jeton}`, accept: "application/json", "content-type": "application/json" };
  const etat = await fetch(`${instanceUrl}/api/cabinets/${cabinetId}/reference`, { headers: entetes });
  if (!etat.ok) fail(`GET /cabinets/{id}/reference → ${etat.status}`);
  const modeleServeur = String((await etat.json()).modele);
  await ouvrirSection("reference");
  await attendre("modèle lu dans Réglages", () => valeurChamp("reference-modele"), (v) => v === modeleServeur, 30_000);
  ok(`Réglages lit le modèle de référence du serveur (« ${modeleServeur} »)`);
  const nouveauModele = modeleServeur === "{AAAA}/{N:4}" ? "{AAAA}-{N:4}" : "{AAAA}/{N:4}";
  await session.setField(page.send, "reference-modele", nouveauModele);
  await attendre("modèle saisi", () => valeurChamp("reference-modele"), (v) => v === nouveauModele, 5_000);
  await evaluer(`document.querySelector("[data-testid=reglages-reference-enregistrer]")?.click()`);
  await attendre("modèle confirmé par le serveur", () => sql("SELECT reference_modele FROM cabinets"), (v) => v === nouveauModele, 30_000);
  ok(`le serveur confirme le modèle de référence écrit dans Réglages (« ${nouveauModele} »)`);

  // 5. Réouverture sans jeton en mémoire : identifiant conservé, base locale, Réglages.
  await arreterPoste();
  arreterOrphelins();
  app = session.startApp(POSTE_ID, PORT_WEBVIEW, "copie");
  await session.waitCdp(app);
  page = await session.connectCdp(PORT_WEBVIEW, { diagnostic: true });
  await attendre("coque rouverte hors jeton", () => evaluer(`Boolean(document.querySelector("[data-testid=barre-haut]"))`), Boolean, 120_000);
  await ouvrirReglages();
  await attendre("nom relu après réouverture", () => valeurChamp("cabinet-nom"), (v) => v === nouveauNom, 30_000);
  if (await evaluer(`Boolean(document.querySelector("[data-testid=reglages-cabinet-inconnu]"))`)) {
    fail("après réouverture, Réglages affiche « cabinet pas encore connu »");
  }
  ok("réouverture sans jeton : le poste retrouve son cabinet et relit ses Réglages");
  await capture("2-reglages-apres-reouverture");

  console.log(`${ETIQUETTE}: OK`);
}

let echec = null;
try {
  await main();
} catch (err) {
  echec = err;
  if (!String(err.message).startsWith(ETIQUETTE)) console.error(`${ETIQUETTE}: FAIL — ${err.message}`);
  if (app?.logTail) console.error(app.logTail());
} finally {
  await arreterPoste().catch(() => undefined);
  arreterOrphelins();
  session?.fermer();
  if (stackCreee) lancer("docker", composeArgs("down", "-v", "--remove-orphans"));
  rmSync(dossierInstall, { recursive: true, force: true });
}
if (echec !== null) process.exit(1);
