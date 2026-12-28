#!/usr/bin/env node
/**
 * S9 — temps saisi dans l'app Tauri sur un dossier existant, brouillon local sans numéro,
 * taux paramétrable ; validation en ligne sans créer de dossier.
 * J8 : l'identité du cabinet (vendeur) se renseigne dans Réglages, section « Identité du cabinet », et la
 * facture se valide ensuite pour le client unique du dossier (fiche de l'Annuaire).
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { demoAccessToken, demoEmail, demoPassword, totpNow } from "./lib/demo-auth.mjs";
import { ibanFr, sirenDepuis, tvaFr } from "./lib/essais-facturation.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const poste = join(root, "apps/poste");
const instanceUrl = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8088";
const api = `${instanceUrl}/api`;
const posteId = "s9";
// LEGALOS_PSQL_CONTENEUR : voir sqlServeur (pile demo vs projet compose par défaut).

function fail(message) {
  console.error(`s9-poste: FAIL — ${message}`);
  process.exit(1);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resetBase() {
  const roaming = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  const dataDir = join(roaming, "fr.legalos.poste");
  for (const ext of ["", "-shm", "-wal"]) {
    rmSync(join(dataDir, `legalos-powersync-${posteId}.db${ext}`), { force: true });
  }
}

function startApp() {
  const dir = join(tmpdir(), `legalos-webview-s9-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const configPath = join(tmpdir(), `legalos-s9-${Date.now()}.json`);
  writeFileSync(
    configPath,
    JSON.stringify({
      app: {
        windows: [
          {
            additionalBrowserArgs:
              "--remote-debugging-port=9222 --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection",
          },
        ],
      },
    }),
  );
  const child = spawn("cmd.exe", ["/d", "/s", "/c", `pnpm tauri dev --config ${configPath}`], {
    cwd: poste,
    env: {
      ...process.env,
      RUST_BACKTRACE: "1",
      LEGALOS_POSTE_ID: posteId,
      WEBVIEW2_USER_DATA_FOLDER: dir,
      LIBCLANG_PATH: process.env.LIBCLANG_PATH ?? "C:\\Program Files\\LLVM\\bin",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let log = "";
  child.stdout.on("data", (c) => {
    log += c.toString();
    if (log.length > 8000) log = log.slice(-8000);
  });
  child.stderr.on("data", (c) => {
    log += c.toString();
    if (log.length > 8000) log = log.slice(-8000);
  });
  child.logTail = () => log.slice(-1200);
  return child;
}

async function stopApp(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on(
      "exit",
      resolve,
    );
  });
}

async function connectCdp() {
  const list = await fetch("http://127.0.0.1:9222/json").then((r) => r.json());
  const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!page) throw new Error("webview absente");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("websocket")));
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    const done = pending.get(msg.id);
    if (done) {
      pending.delete(msg.id);
      done(msg);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  return { ws, send };
}

async function evaluate(send, expression) {
  const msg = await Promise.race([
    send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }),
    sleep(15_000).then(() => {
      throw new Error("cdp sans réponse");
    }),
  ]);
  if (msg.result?.exceptionDetails) {
    throw new Error(String(msg.result.exceptionDetails.text ?? "évaluation").slice(0, 200));
  }
  return msg.result?.result?.value;
}

async function waitCdp(child) {
  const start = Date.now();
  while (Date.now() - start < 180_000) {
    if (child.exitCode !== null) throw new Error(`tauri arrêté (${child.exitCode})`);
    try {
      const list = await fetch("http://127.0.0.1:9222/json");
      if (list.ok && (await list.json()).some((t) => t.type === "page")) return;
    } catch {
      /* pas encore */
    }
    await sleep(300);
  }
  throw new Error("webview");
}

async function setField(send, id, value) {
  const ok = await evaluate(
    send,
    `(() => {
      const el = document.getElementById(${JSON.stringify(id)});
      if (!el) return false;
      const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
      proto.set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`,
  );
  if (!ok) throw new Error(`champ ${id}`);
}

async function ouvrirTemps(send) {
  if (await evaluate(send, `Boolean(document.getElementById("temps-minutes"))`)) return;
  await evaluate(send, `document.querySelector("[data-testid=chrono-barre]")?.click()`);
  await sleep(400);
  if (!(await evaluate(send, `Boolean(document.getElementById("temps-minutes"))`))) {
    await evaluate(
      send,
      `[...document.querySelectorAll("button")].find((b) => /Saisir du temps/i.test(b.textContent || ""))?.click()`,
    );
    await sleep(400);
  }
}

async function login(send) {
  const debut = Date.now();
  while (Date.now() - debut < 60_000) {
    if (await evaluate(send, `Boolean(document.getElementById("instance-url"))`)) break;
    await sleep(200);
  }
  await setField(send, "instance-url", instanceUrl);
  await evaluate(send, `document.getElementById("instance-url")?.closest("form")?.requestSubmit()`);
  const creds = Date.now();
  while (Date.now() - creds < 45_000) {
    if (await evaluate(send, `Boolean(document.getElementById("email"))`)) break;
    await sleep(200);
  }
  await setField(send, "email", demoEmail);
  await setField(send, "password", demoPassword);
  await setField(send, "nom-appareil", "Poste S9");
  await evaluate(send, `document.getElementById("email")?.closest("form")?.requestSubmit()`);
  const totp = Date.now();
  let soumis = false;
  while (Date.now() - totp < 90_000) {
    if (!soumis && (await evaluate(send, `Boolean(document.getElementById("code-totp"))`))) {
      await setField(send, "code-totp", totpNow());
      await evaluate(send, `document.getElementById("code-totp")?.closest("form")?.requestSubmit()`);
      soumis = true;
    }
    if (soumis && !(await evaluate(send, `Boolean(document.getElementById("code-totp"))`))) {
      await ouvrirTemps(send);
      if (await evaluate(send, `Boolean(document.getElementById("temps-minutes"))`)) return;
    }
    await sleep(250);
  }
  throw new Error("écran temps absent");
}

function sqliteLocal(sql) {
  const roaming = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  const fichier = join(roaming, "fr.legalos.poste", `legalos-powersync-${posteId}.db`);
  return new Promise((resolve, reject) => {
    const child = spawn(
      "python",
      [
        "-c",
        `import sqlite3,sys,json
c=sqlite3.connect(sys.argv[1])
try:
  rows=c.execute(sys.argv[2]).fetchall()
except Exception as e:
  print(json.dumps({"err":str(e)})); raise SystemExit(0)
print(json.dumps(rows))`,
        fichier,
        sql,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => {
      out += c.toString();
    });
    child.stderr.on("data", (c) => {
      err += c.toString();
    });
    child.on("exit", (code) => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.slice(-300) || "sqlite"));
    });
  });
}

async function appelApi(chemin, jeton, methode, corps) {
  const reponse = await fetch(`${api}${chemin}`, {
    method: methode,
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: corps === undefined ? undefined : JSON.stringify(corps),
  });
  const texte = await reponse.text();
  if (!reponse.ok) fail(`${methode} ${chemin} → ${reponse.status} ${texte.slice(0, 200)}`);
  return texte ? JSON.parse(texte) : {};
}

function sqlServeur(requete) {
  return new Promise((resolve, reject) => {
    // LEGALOS_PSQL_CONTENEUR : conteneur Postgres de la pile (ex. legalos-demo-postgres-1) quand le projet
    // compose par défaut n'est pas celui de l'instance sous test.
    const conteneurPsql = process.env.LEGALOS_PSQL_CONTENEUR;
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
    child.stdout.on("data", (c) => {
      out += c.toString();
    });
    child.stderr.on("data", (c) => {
      err += c.toString();
    });
    child.on("exit", (code) => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.slice(-300) || "psql"));
    });
  });
}

async function attendreDom(send, expression, delaiMs, libelle) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (await evaluate(send, expression)) return;
    await sleep(250);
  }
  const presents = await evaluate(
    send,
    `JSON.stringify([...document.querySelectorAll("[data-testid]")].map((e) => e.getAttribute("data-testid")).slice(0, 40))`,
  );
  throw new Error(`${libelle} absent (data-testid présents : ${String(presents)})`);
}

/** Valeurs d'essai de l'identité du cabinet, saisies dans Réglages. */
const sirenCabinet = sirenDepuis(90_000_011);
const identiteSaisie = {
  denomination: "Cabinet de recette poste",
  forme_juridique: "SELARL",
  siren: sirenCabinet,
  numero_tva: tvaFr(sirenCabinet),
  adresse_ligne: "10 rue de la Recette",
  code_postal: "75008",
  ville: "Paris",
  pays: "FR",
  iban: ibanFr("98765432109876543210987"),
  bic: "RECEFRPP",
  delai_paiement_jours: "30",
  taux_tva_pourcent: "20",
  mentions_paiement: "Pénalités de retard : trois fois le taux d'intérêt légal.",
};

/** Réglages, section « Identité du cabinet » : les mentions manquantes s'affichent, la saisie les complète. */
async function renseignerIdentiteDansReglages(send) {
  // Une exécution antérieure (s9-factures) peut avoir laissé l'identité complète : on l'efface pour
  // rejouer la saisie, y compris le taux de TVA du cabinet.
  try {
    await sqlServeur(
      "UPDATE identite_cabinet SET denomination = NULL, forme_juridique = NULL, siren = NULL, numero_tva = NULL, adresse_ligne = NULL, code_postal = NULL, ville = NULL, pays = NULL, iban = NULL, bic = NULL, delai_paiement_jours = NULL, taux_tva_bp = NULL, mentions_paiement = NULL, revision = revision + 1",
    );
  } catch (error) {
    fail(`reset identité : ${error instanceof Error ? error.message : String(error)}`);
  }
  await evaluate(send, `document.querySelector("[data-testid=menu-compte]")?.click()`);
  await attendreDom(send, `Boolean(document.querySelector("[data-testid=menu-reglages]"))`, 10_000, "entrée Réglages du menu");
  await evaluate(send, `document.querySelector("[data-testid=menu-reglages]")?.click()`);
  await attendreDom(
    send,
    `Boolean(document.querySelector("[data-testid=reglages-section-identite-cabinet]"))`,
    30_000,
    "section Identité du cabinet",
  );
  await evaluate(send, `document.querySelector("[data-testid=reglages-section-identite-cabinet]")?.click()`);
  await attendreDom(
    send,
    `Boolean(document.querySelector("[data-testid=identite-cabinet-manquants]"))`,
    30_000,
    "liste des mentions manquantes",
  );
  const manquants = String(
    (await evaluate(send, `document.querySelector("[data-testid=identite-cabinet-manquants]")?.textContent ?? ""`)) ??
      "",
  );
  if (!manquants.includes("IBAN")) fail(`mentions manquantes sans IBAN (${manquants})`);
  for (const [champ, valeur] of Object.entries(identiteSaisie)) {
    await setField(send, `identite-cabinet-${champ}`, valeur);
  }
  await evaluate(send, `document.querySelector("[data-testid=identite-cabinet-formulaire]")?.requestSubmit()`);
  try {
    await attendreDom(
      send,
      `Boolean(document.querySelector("[data-testid=identite-cabinet-complete]"))`,
      30_000,
      "identité complète",
    );
  } catch (error) {
    const message = String(
      (await evaluate(send, `document.querySelector("[data-testid=identite-cabinet-message]")?.textContent ?? ""`)) ??
        "",
    );
    throw new Error(`${error instanceof Error ? error.message : String(error)} (${message})`);
  }
  // Contrôle visuel facultatif : LEGALOS_CAPTURE_IDENTITE=<fichier.png> enregistre la section telle qu'affichée.
  const fichierCapture = process.env.LEGALOS_CAPTURE_IDENTITE;
  if (fichierCapture) {
    await sleep(400);
    const capture = await send("Page.captureScreenshot", { format: "png" });
    if (!capture.result?.data) fail("capture de la section Identité du cabinet absente");
    writeFileSync(fichierCapture, Buffer.from(capture.result.data, "base64"));
  }
}

function lireSqlite() {
  return Promise.all([
    sqliteLocal(
      "SELECT minutes, libelle, taux_centimes_heure, ht_centimes, dossier_id FROM temps_saisis",
    ),
    sqliteLocal("SELECT numero, ht_centimes, libelle, dossier_id FROM brouillons_facture"),
  ]).then(([temps, brouillon]) => `${temps}\n${brouillon}`);
}

const sante = await fetch(`${instanceUrl}/health`).catch(() => null);
if (!sante?.ok) fail("instance injoignable");

const jeton = await demoAccessToken(api, "s9-poste");
const dossierId = randomUUID();
const creation = await fetch(`${api}/dossiers`, {
  method: "POST",
  headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
  body: JSON.stringify({
    id: dossierId,
    idempotence_cle: `${dossierId}:dossier`,
    nom: `Dossier temps S9 ${String(Date.now()).slice(-6)}`,
    chemise: "kraft",
    juridiction: "TJ de Lyon",
    numero_rg: `RG${String(Date.now()).slice(-6)}`,
    restreint: false,
  }),
});
if (!creation.ok) fail(`création dossier ${creation.status}`);
// J8 : le client unique du dossier est une fiche de l'Annuaire (SIREN, n° de TVA, adresse du siège) ; l'identité
// du cabinet est vidée de son IBAN pour que la saisie dans Réglages soit nécessaire.
{
  const sirenClient = sirenDepuis(90_000_601);
  const contactId = randomUUID();
  await appelApi("/contacts", jeton, "POST", {
    id: contactId,
    idempotence_cle: `${contactId}:contact`,
    nature: "morale",
    nom: `Société Poste ${String(Date.now()).slice(-6)}`,
    siren: sirenClient,
    numero_tva: tvaFr(sirenClient),
    type_client: "professionnel",
  });
  const coordonneeId = randomUUID();
  await appelApi(`/contacts/${contactId}/coordonnees`, jeton, "POST", {
    id: coordonneeId,
    idempotence_cle: `${coordonneeId}:coordonnee`,
    genre: "adresse",
    usage: "siege",
    valeur: "12 avenue Foch\n69006 Lyon",
    principale: true,
  });
  const qualiteClient = await sqlServeur(
    `SELECT id FROM qualites WHERE code = 'client' AND cabinet_id = (SELECT cabinet_id FROM dossiers WHERE id = '${dossierId}')`,
  );
  if (!/^[0-9a-f-]{36}$/.test(qualiteClient)) fail(`qualité client introuvable (${qualiteClient})`);
  const intervenantId = randomUUID();
  await appelApi(`/dossiers/${dossierId}/intervenants`, jeton, "POST", {
    id: intervenantId,
    idempotence_cle: `${intervenantId}:intervenant`,
    contact_id: contactId,
    qualite_id: qualiteClient,
  });
  const profil = await appelApi("/moi/profil", jeton, "GET");
  if (profil.role !== "administrateur") fail("le compte de recette n'est pas administrateur du cabinet");
  const identite = await appelApi("/cabinet/identite", jeton, "GET");
  await appelApi("/cabinet/identite", jeton, "PATCH", {
    base_revision: identite.revision,
    idempotence_cle: `s9-poste-${randomUUID()}`,
    iban: null,
  });
}
const tauxId = randomUUID();
await fetch(`${api}/taux-horaires`, {
  method: "POST",
  headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
  body: JSON.stringify({
    id: tauxId,
    centimes_par_heure: 6_000,
    dossier_id: dossierId,
    idempotence_cle: `${tauxId}:taux`,
  }),
});

resetBase();
const app = startApp();
try {
  await waitCdp(app);
  const { send, ws } = await connectCdp();
  await login(send);

  // Attendre la sync PowerSync (SQLite locale) avant d'exiger l'option du <select>.
  const syncDebut = Date.now();
  let syncOk = false;
  while (Date.now() - syncDebut < 120_000) {
    const local = await sqliteLocal(
      `SELECT id FROM dossiers WHERE id = '${dossierId}'`,
    ).catch(() => "[]");
    if (local.includes(dossierId)) {
      syncOk = true;
      break;
    }
    await sleep(1000);
  }
  if (!syncOk) fail(`dossier non synchronisé en SQLite locale (${dossierId})`);

  await renseignerIdentiteDansReglages(send);
  const identiteServeur = await appelApi("/cabinet/identite", jeton, "GET");
  if (identiteServeur.complete !== true || identiteServeur.iban !== identiteSaisie.iban) {
    fail("identité saisie dans Réglages absente ou incomplète côté serveur");
  }

  // Remonter le panneau pour forcer le rechargement de FormulaireTemps.
  await evaluate(send, `document.querySelector(".panneau-modal")?.click()`);
  await sleep(300);
  let optionOk = false;
  const formDebut = Date.now();
  while (Date.now() - formDebut < 60_000) {
    await ouvrirTemps(send);
    optionOk = Boolean(
      await evaluate(
        send,
        `Boolean(document.querySelector("#temps-dossier option[value='${dossierId}']"))`,
      ),
    );
    if (optionOk) break;
    await sleep(500);
  }
  if (!optionOk) {
    const options = await evaluate(
      send,
      `JSON.stringify([...document.querySelectorAll("#temps-dossier option")].map((o) => o.value))`,
    );
    fail(`dossier existant absent du formulaire (${dossierId}) options=${options}`);
  }

  await evaluate(
    send,
    `(() => {
      const sel = document.getElementById("temps-dossier");
      if (!sel) return false;
      sel.value = ${JSON.stringify(dossierId)};
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`,
  );
  await setField(send, "temps-minutes", "60");
  await setField(send, "temps-taux", "60");
  await setField(send, "temps-libelle", "Honoraires fictifs");
  await evaluate(send, `document.getElementById("temps-minutes")?.closest("form")?.requestSubmit()`);
  const debut = Date.now();
  let texte = "";
  while (Date.now() - debut < 20_000) {
    texte = String(
      (await evaluate(send, `document.querySelector("[data-testid=brouillon-hors-ligne]")?.textContent ?? ""`)) ??
        "",
    );
    if (texte.includes("sans numéro")) break;
    await sleep(200);
  }
  if (!texte.includes("sans numéro")) fail(`brouillon non affiché (${texte})`);
  const tempsLocal = await sqliteLocal(
    `SELECT minutes, libelle, taux_centimes_heure, ht_centimes FROM temps_saisis WHERE dossier_id = '${dossierId}' AND minutes = 60`,
  );
  if (!tempsLocal.includes("Honoraires fictifs") || !tempsLocal.includes("6000")) {
    fail(`temps local absent (${tempsLocal})`);
  }
  const brouillonAvant = await sqliteLocal(
    `SELECT numero, ht_centimes, libelle FROM brouillons_facture WHERE dossier_id = '${dossierId}' AND libelle = 'Honoraires fictifs'`,
  );
  if (!brouillonAvant.includes("null") && !brouillonAvant.includes("None")) {
    fail(`brouillon avait déjà un numéro (${brouillonAvant})`);
  }
  if (!brouillonAvant.includes("6000")) fail(`ht brouillon (${brouillonAvant})`);
  await evaluate(send, `document.getElementById("valider-facture")?.click()`);
  const numeroDebut = Date.now();
  let apres = "";
  while (Date.now() - numeroDebut < 30_000) {
    apres = String(
      (await evaluate(send, `document.querySelector("[data-testid=brouillon-hors-ligne]")?.textContent ?? ""`)) ??
        "",
    );
    if (/numéro \d+/.test(apres)) break;
    await sleep(250);
  }
  if (!/numéro \d+/.test(apres)) fail(`validation en ligne absente (${apres})`);
  const xml = String(
    (await evaluate(send, `document.querySelector("[data-testid=facture-cii]")?.textContent ?? ""`)) ?? "",
  );
  if (!xml.includes("urn:cen.eu:en16931:2017") || !xml.includes("60.00") || !xml.includes("Honoraires fictifs")) {
    fail("Factur-X absent du brouillon validé");
  }
  const brouillonApres = await sqliteLocal(
    `SELECT numero FROM brouillons_facture WHERE dossier_id = '${dossierId}' AND libelle = 'Honoraires fictifs'`,
  );
  if (brouillonApres.includes("null") || brouillonApres === "[]") {
    fail(`numéro local resté vide (${brouillonApres})`);
  }
  // Reprises, point 1 : le temps validé au formulaire quitte le non facturé, à l'instance puis sur le poste.
  const registre = await sqlServeur(
    `SELECT d.etat || '|' || (d.facture_id = b.id) FROM diligences d JOIN brouillons_facture b ON b.temps_id = d.id WHERE b.dossier_id = '${dossierId}' AND b.libelle = 'Honoraires fictifs'`,
  );
  if (registre !== "facturee|true") fail(`diligence du temps validé : ${registre || "absente"}, attendu facturee`);
  let etatLocal = "";
  for (const debut = Date.now(); Date.now() - debut < 30_000 && !etatLocal.includes("facturee"); await sleep(500)) {
    etatLocal = await sqliteLocal(`SELECT etat FROM diligences WHERE dossier_id = '${dossierId}' AND description = 'Honoraires fictifs'`);
  }
  if (!etatLocal.includes("facturee")) fail(`diligence du temps validé sur le poste : ${etatLocal}`);
  console.log(
    "s9-poste: OK — identité du cabinet saisie dans Réglages, dossier existant, taux paramétrable, brouillon sync sans numéro, puis numéro serveur",
  );
  ws.close();
} catch (error) {
  console.error(app.logTail());
  fail(error instanceof Error ? error.message : String(error));
} finally {
  await stopApp(app);
}
