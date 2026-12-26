#!/usr/bin/env node
/**
 * Stabilisation du poste — une seule synchro PowerSync par processus.
 *
 * Critères (PLAN) :
 * - cinq appels simultanés de connect_powersync : un seul client actif, aucun disconnect intermédiaire ;
 * - connect_powersync sans envoi manuel, sans disconnect/connect de déblocage, sans écriture ps_* ;
 * - modifications hors ligne, poste fermé puis relancé : chacune arrive une fois (compteur API) ;
 * - réinitialisation de session (menu « Se déconnecter ») : synchro Rust arrêtée avant fermeture JS, plus aucun
 *   accès au fichier de la base
 *   (Windows refuse de le renommer tant qu'un accès reste ouvert), reconnexion OK.
 *
 * Usage : node tests/recette/poste-synchro-unique.mjs [--build]
 * Ne journalise aucun secret.
 */
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sqlServeur } from "./lib/poste-session.mjs";

const racine = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const modeBuild = process.argv.includes("--build");
const cibleBuild = join(racine, "target-recette");
const exeBuild = join(cibleBuild, "debug", "legal-os-poste.exe");
const session = creerSession("poste-synchro");
const { fail, ok, ouvrirPoste, stopApp, evaluate, ecranAuth, login, apiJson, assurerInstance, fermer } = session;
const marque = String(Date.now()).slice(-6);
const posteId = `synchro${marque}`;

function construirePoste() {
  const poste = join(racine, "apps", "poste");
  const configPath = join(tmpdir(), `legalos-synchro-unique-build-${marque}.json`);
  writeFileSync(
    configPath,
    JSON.stringify({
      build: {
        frontendDist: "../dist-recette",
        beforeBuildCommand: "pnpm exec vite build --outDir dist-recette --emptyOutDir",
      },
    }),
  );
  console.log("poste-synchro: construction du poste");
  const r = spawnSync("cmd.exe", ["/d", "/s", "/c", `pnpm tauri build --debug --no-bundle --config ${configPath}`], {
    cwd: poste,
    env: {
      ...process.env,
      RUST_BACKTRACE: "1",
      CARGO_TARGET_DIR: cibleBuild,
      VITE_LEGALOS_RECETTE_HOOKS: "1",
      LEGALOS_RECETTE: "1",
      LIBCLANG_PATH: process.env.LIBCLANG_PATH ?? "C:\\Program Files\\LLVM\\bin",
    },
    stdio: "inherit",
    windowsHide: true,
  });
  if (r.status !== 0) fail(`construction du poste exit ${r.status ?? 1}`);
  if (!existsSync(exeBuild)) fail(`binaire absent (${exeBuild})`);
  process.env.CARGO_TARGET_DIR = cibleBuild;
}

function corpsConnectPowersync() {
  const src = readFileSync(join(racine, "apps/poste/src-tauri/src/powersync_connect.rs"), "utf8");
  const debut = src.indexOf("pub async fn connect_powersync");
  const fin = src.indexOf("pub async fn arreter_synchro");
  if (debut < 0 || fin < 0 || fin <= debut) fail("connect_powersync introuvable dans powersync_connect.rs");
  return src.slice(debut, fin);
}

/**
 * Windows refuse de renommer un fichier tant qu'un accès ouvert sans partage de suppression le tient, ce qui est
 * le cas de SQLite. Le nom d'origine est remis aussitôt.
 */
function renommageAccepte(fichier) {
  const essai = `${fichier}.essai`;
  try {
    renameSync(fichier, essai);
  } catch (err) {
    if (["EPERM", "EBUSY", "EACCES"].includes(err.code)) return false;
    throw err;
  }
  renameSync(essai, fichier);
  return true;
}

/** Essai négatif : un second processus ouvre la base et garde l'accès jusqu'à `fermer()`. */
function garderOuverte(fichier) {
  const code = [
    "import sqlite3, sys",
    "c = sqlite3.connect(sys.argv[1])",
    "c.execute('SELECT count(*) FROM sqlite_master').fetchone()",
    "print('ouverte', flush=True)",
    "sys.stdin.read()",
    "c.close()",
  ].join("\n");
  const enfant = spawn("python", ["-I", "-c", code, fichier], { stdio: ["pipe", "pipe", "inherit"] });
  const fermer = () =>
    new Promise((resolve) => {
      enfant.once("exit", resolve);
      enfant.stdin.end();
    });
  return new Promise((resolve, reject) => {
    enfant.once("error", reject);
    enfant.once("exit", (sortie) => reject(new Error(`accès témoin terminé (${sortie})`)));
    enfant.stdout.on("data", (bloc) => {
      if (String(bloc).includes("ouverte")) resolve({ fermer });
    });
  });
}

async function attendreNomDossier(id, nom, delaiMs) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    const lignes = await sqlServeur(`SELECT nom FROM dossiers WHERE id = '${id}'`);
    if (String(lignes).includes(nom)) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  fail(`le dossier ${id} n'a pas le nom attendu côté serveur`);
}

async function main() {
  if (modeBuild) construirePoste();
  else if (existsSync(exeBuild)) process.env.CARGO_TARGET_DIR = cibleBuild;
  await assurerInstance();

  const corps = corpsConnectPowersync();
  if (/\bupload_data\b/.test(corps)) fail("connect_powersync contient encore un envoi manuel");
  if (/\.disconnect\s*\(/.test(corps)) fail("connect_powersync contient encore un disconnect");
  if (/ps_updated_rows|ps_crud/.test(corps) && /DELETE|INSERT|UPDATE/.test(corps)) {
    fail("connect_powersync écrit encore dans une table interne du SDK");
  }

  const jeton = await demoAccessToken(`${session.instanceUrl}/api`, `synchro-${marque}`);
  const reset = await fetch(`${session.api}/recette/ecritures`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${jeton}` },
  });
  if (reset.status !== 204 && reset.status !== 200) {
    fail(`remise des compteurs API → ${reset.status}`);
  }

  const dossierId = randomUUID();
  const nomInitial = `Synchro ${marque}`;
  const creation = await apiJson(jeton, "POST", "/dossiers", {
    id: dossierId,
    idempotence_cle: `synchro-creer-${dossierId}`,
    nom: nomInitial,
    chemise: "kraft",
    juridiction: "Tribunal judiciaire de Paris",
    numero_rg: `24/${marque}`,
    restreint: false,
    type_dossier: "conseil",
    etape: "ouverture",
  });
  if (creation.status !== 200 && creation.status !== 201) {
    fail(`création dossier → ${creation.status} ${creation.texte.slice(0, 200)}`);
  }

  process.env.LEGALOS_RECETTE = "1";
  const mode = modeBuild || existsSync(exeBuild) ? "copie" : "dev";
  let { child, page } = await ouvrirPoste(posteId, 9377, {
    email: demoEmail,
    password: demoPassword,
    secret: totpSecretB32,
    nomAppareil: `Poste synchro ${marque}`,
    mode,
  });

  const debutDossier = Date.now();
  let dossierLocal = false;
  while (Date.now() - debutDossier < 60_000) {
    const rows = await evaluate(
      page.send,
      `window.__legalosRecette.lireSqlite("SELECT id FROM dossiers WHERE id = '${dossierId}'")`,
    );
    if (Array.isArray(rows) && rows.length > 0) {
      dossierLocal = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!dossierLocal) fail("dossier créé absent de la base locale");

  await evaluate(
    page.send,
    `(async () => {
      await window.__legalosRecette.remettreCompteursSynchro();
      await window.__legalosRecette.connecterCinqFois();
      return true;
    })()`,
  );
  const compteurs = await evaluate(page.send, `window.__legalosRecette.compteursSynchro()`);
  if (!compteurs || compteurs.clients_actifs !== 1) {
    fail(`clients_actifs=${compteurs?.clients_actifs ?? "?"} (attendu 1)`);
  }
  if (compteurs.deconnexions !== 0) {
    fail(`disconnect intermédiaire : deconnexions=${compteurs.deconnexions}`);
  }
  ok("cinq connect_powersync : un client, aucun disconnect");

  await evaluate(page.send, `window.__legalosRecette.disconnectSync()`);
  const nomHorsLigne = `Synchro hors ligne ${marque}`;
  await evaluate(
    page.send,
    `window.__legalosRecette.patchChamp("dossiers", ${JSON.stringify(dossierId)}, "nom", ${JSON.stringify(nomHorsLigne)})`,
  );
  await stopApp(child);
  page.ws.close();

  ({ child, page } = await ouvrirPoste(posteId, 9378, {
    email: demoEmail,
    password: demoPassword,
    secret: totpSecretB32,
    nomAppareil: `Poste synchro ${marque}`,
    mode,
    forcer: true,
  }));
  await attendreNomDossier(dossierId, nomHorsLigne, 90_000);

  const prefixe = await apiJson(jeton, "GET", `/recette/ecritures-prefixe/${dossierId}`);
  if (prefixe.status !== 200 || !Array.isArray(prefixe.json)) {
    fail(`lecture compteurs → ${prefixe.status}`);
  }
  const patches = prefixe.json.filter((c) => String(c.cle).startsWith(`${dossierId}:`));
  if (patches.length === 0) fail("aucune écriture PATCH comptée pour le dossier hors ligne");
  for (const c of patches) {
    if (c.n !== 1) fail(`entrée ${c.cle} envoyée ${c.n} fois (attendu 1)`);
  }
  ok("hors ligne puis relance : chaque entrée de file arrive une fois");

  const roaming = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  const fichierBase = join(roaming, "fr.legalos.poste", `legalos-powersync-${posteId}.db`);
  if (!existsSync(fichierBase)) fail(`base locale absente : ${fichierBase}`);
  // La mesure voit l'accès de l'app : sans cela, un renommage accepté après coup ne prouverait rien.
  if (renommageAccepte(fichierBase)) fail("la base se renomme alors que l'app la tient ouverte : mesure sans valeur");

  // La vraie réinitialisation, par l'interface : elle ferme la base et démonte la coque. Fermer la base sous une
  // coque affichée la laisse aussitôt rouverte par ses lectures.
  for (const testid of ["menu-compte", "menu-compte-deconnexion"]) {
    const clique = await evaluate(
      page.send,
      `(() => { const e = document.querySelector("[data-testid=${testid}]"); e?.click(); return Boolean(e); })()`,
    );
    if (!clique) fail(`commande ${testid} absente de l'interface`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const debutSortie = Date.now();
  while (!["login", "creds"].includes(await ecranAuth(page.send))) {
    if (Date.now() - debutSortie > 30_000) fail("l'écran de connexion ne s'affiche pas après la déconnexion");
    await new Promise((r) => setTimeout(r, 300));
  }
  // La fermeture suit l'affichage de l'écran de connexion : attente bornée, un accès qui reste fait échouer.
  const debutFermeture = Date.now();
  while (!renommageAccepte(fichierBase)) {
    if (Date.now() - debutFermeture > 10_000) fail("après la réinitialisation, un accès reste ouvert sur la base");
    await new Promise((r) => setTimeout(r, 200));
  }
  ok(`réinitialisation : aucun accès ouvert sur la base (renommage accepté après ${Date.now() - debutFermeture} ms)`);

  const temoin = await garderOuverte(fichierBase);
  const accepteMalgreTemoin = renommageAccepte(fichierBase);
  await temoin.fermer();
  if (accepteMalgreTemoin) fail("essai négatif muet : la base se renomme malgré un accès gardé ouvert");
  if (!renommageAccepte(fichierBase)) fail("la base reste tenue après la fermeture de l'accès témoin");
  ok("essai négatif : un accès gardé ouvert fait refuser le renommage");

  await login(page.send, demoEmail, demoPassword, totpSecretB32, `Poste synchro ${marque}`, { forcer: true });
  const cabinets = await evaluate(
    page.send,
    `window.__legalosRecette.lireSqlite("SELECT id FROM cabinets LIMIT 1")`,
  );
  if (!Array.isArray(cabinets) || cabinets.length === 0) {
    fail("reconnexion après fermeture : cabinet local absent");
  }
  ok("reconnexion après réinitialisation");

  await stopApp(child);
  page.ws.close();
  fermer();
  console.log("poste-synchro: OK");
}

main().catch((err) => {
  fail(err instanceof Error ? err.message : String(err));
});
