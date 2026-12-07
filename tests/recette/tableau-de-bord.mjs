#!/usr/bin/env node
/**
 * Recette Tableau de bord : définitions `docs/tableau-de-bord.md`, calculs purs
 * (jeu fixe aux valeurs écrites à la main), hors composants.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
const out = String(unitaires.stdout ?? "");
if (!out.includes("pass 8") && !/ℹ pass 8/.test(out) && !/tests 8/.test(out)) {
  // Node test reporter variants
  const m = /(?:pass|ℹ pass) (\d+)/.exec(out) || /tests (\d+)/.exec(out);
  if (!m || Number(m[1]) < 8) {
    fail(`unitaires incomplets : ${out.slice(0, 400)}`);
  }
}
ok("unitaires tableauDeBord + encours (jeu fixe)");

console.log("tableau-de-bord: OK");
