#!/usr/bin/env node
/**
 * Recette Tableau de bord (PLAN) : définitions, unitaires (jeu fixe),
 * ouverture Facturation sur l'onglet Tableau de bord, schéma PA, puis app Tauri.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliquer } from "./lib/cliquer.mjs";
import { creerSession, sleep } from "./lib/poste-session.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function fail(msg) {
  console.error(`tableau-de-bord: FAIL — ${msg}`);
  process.exit(1);
}

function ok(msg) {
  console.log(`tableau-de-bord: ${msg}`);
}

const doc = readFileSync(join(root, "docs", "tableau-de-bord.md"), "utf8");
for (const mot of [
  "Facturé, hors taxes",
  "Encaissé, TTC",
  "Encours à ce jour",
  "Diligences non facturées",
  "Rentabilité par dossier",
  "Rentabilité par client",
  "Plateforme agréée",
  "Mails à classer",
  "dossiers auxquels vous avez accès",
  "émission",
]) {
  if (!doc.includes(mot)) fail(`docs/tableau-de-bord.md sans « ${mot} »`);
}
ok("définitions présentes dans docs/tableau-de-bord.md");

const unitaires = spawnSync(
  process.execPath,
  [
    "--import",
    "./tests/recette/lib/enregistrer-alias.mjs",
    "--test",
    "apps/poste/src/facturation/tableauDeBord.test.ts",
    "apps/poste/src/facturation/encours.test.ts",
  ],
  { cwd: root, encoding: "utf8" },
);
if (unitaires.status !== 0) {
  fail(unitaires.stderr?.slice(0, 500) || unitaires.stdout?.slice(0, 500) || `exit ${unitaires.status}`);
}
ok("unitaires tableauDeBord + encours (jeu fixe)");

const ecran = readFileSync(join(root, "apps", "poste", "src", "facturation", "EcranFacturation.tsx"), "utf8");
const lire = readFileSync(join(root, "apps", "poste", "src", "facturation", "lireTableauDeBord.ts"), "utf8");
const schema = readFileSync(join(root, "apps", "poste", "src", "sync", "AppSchema.ts"), "utf8");

if (/SELECT\s|getPowerSyncDatabase/.test(ecran)) {
  fail("EcranFacturation.tsx ne doit pas accéder à la base");
}
if (!ecran.includes("lireTableauDeBord")) fail("EcranFacturation doit appeler lireTableauDeBord");
if (!lire.includes("getPowerSyncDatabase")) fail("lireTableauDeBord doit lire SQLite local");
if (!ecran.includes("dossiers auxquels vous avez accès")) fail("mention d'accès absente");
const defaut = /ongletInitial\s*=\s*"([^"]+)"/.exec(ecran);
if (!defaut || defaut[1] !== "tableau") {
  fail(`ongletInitial par défaut = « ${defaut?.[1] ?? "?"} », attendu tableau`);
}
if (!schema.includes("statut_pa")) fail("AppSchema factures sans statut_pa (rejets / PA)");
const indicateurs = readFileSync(join(root, "apps", "poste", "src", "facturation", "tableauDeBord.ts"), "utf8");
if (!lire.includes("compterPlateformeARegarder(factures)") || !indicateurs.includes('f.statutPa === "rejetee"')) {
  fail("lireTableauDeBord doit tenir compte des rejets PA");
}
ok("structure source : onglet tableau, modules, statut_pa");

if (process.env.LEGALOS_SKIP_TAURI === "1") {
  ok("API/source seule (SKIP_TAURI)");
  console.log("tableau-de-bord: OK");
  process.exit(0);
}

process.env.LEGALOS_INSTANCE_URL ??= "http://127.0.0.1:8188";
const session = creerSession("tableau-de-bord");
const { marque, resetPostes } = session;
const posteId = "tdb";
const port = "9367";
resetPostes([posteId]);
const { demoEmail, demoPassword, totpSecretB32 } = await import("./lib/demo-auth.mjs");
const { child, page } = await session.ouvrirPoste(posteId, port, {
  email: demoEmail,
  password: demoPassword,
  secret: totpSecretB32,
  nomAppareil: `Tableau ${marque}`,
});

try {
  async function evaluate(expression) {
    const r = await page.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    return r?.result?.result?.value;
  }
  async function attendre(nom, expression, delaiMs = 90_000) {
    const debut = Date.now();
    while (Date.now() - debut < delaiMs) {
      if (await evaluate(expression)) return;
      await sleep(400);
    }
    fail(`tauri ${nom}`);
  }

  await attendre("menu", `Boolean(document.querySelector("[data-testid=menu-compte]"))`);
  await cliquer(page.send, "[data-testid=nav-facturation]");
  await attendre(
    "écran facturation",
    `Boolean(document.querySelector("[data-testid=ecran-facturation]"))`,
  );
  await attendre(
    "onglet tableau actif",
    `document.querySelector("[data-testid=ecran-facturation]")?.dataset?.onglet === "tableau"`,
  );
  await attendre(
    "KPI facturé",
    `Boolean(document.querySelector("[data-testid=facturation-kpi-facture]"))`,
  );
  const pieces = await evaluate(`({
    onglet: document.querySelector("[data-testid=ecran-facturation]")?.dataset?.onglet,
    facture: Boolean(document.querySelector("[data-testid=facturation-kpi-facture]")),
    encaisse: Boolean(document.querySelector("[data-testid=facturation-kpi-encaisse]")),
    encours: Boolean(document.querySelector("[data-testid=facturation-encours-total]")),
    diligences: Boolean(document.querySelector("[data-testid=facturation-kpi-diligences]")),
    pa: Boolean(document.querySelector("[data-testid=facturation-kpi-pa]")),
    mails: Boolean(document.querySelector("[data-testid=facturation-kpi-mails]")),
    rent: Boolean(document.querySelector("[data-testid=facturation-rentabilite]")),
    mention: (document.querySelector("[data-testid=facturation-tdb-mention]")?.textContent || "").includes("dossiers auxquels vous avez accès"),
  })`);
  if (pieces?.onglet !== "tableau") fail(`onglet actif ${pieces?.onglet}`);
  if (!pieces?.facture || !pieces?.encaisse || !pieces?.encours || !pieces?.diligences) {
    fail(`KPI incomplets ${JSON.stringify(pieces)}`);
  }
  if (!pieces?.pa || !pieces?.mails || !pieces?.rent || !pieces?.mention) {
    fail(`TDB incomplet ${JSON.stringify(pieces)}`);
  }
  ok("app Tauri : Facturation s'ouvre sur Tableau de bord avec KPI et mention");
} finally {
  // Windows : child.kill() ne tue que le shell parent et laisse legal-os-poste.
  spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  session.fermer();
}

console.log("tableau-de-bord: OK");
