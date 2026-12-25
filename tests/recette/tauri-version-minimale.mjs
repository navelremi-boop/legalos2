#!/usr/bin/env node
/**
 * Consigne de l'architecte du 22/12/2026 : aucun `Cargo.lock` avec `tauri-runtime-wry` sous 2.13.0.
 * En dessous, le poste meurt de `0xC0000374` (tauri-apps/tauri#15408, corrigé par #15411).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const racine = join(dirname(fileURLToPath(import.meta.url)), "../..");
const PLANCHER = [2, 13, 0];

function fail(message) {
  console.error(`tauri-version-minimale: FAIL — ${message}`);
  process.exit(1);
}

function versions(verrou) {
  return [...verrou.matchAll(/^name = "tauri-runtime-wry"\r?\nversion = "([^"]+)"/gm)].map((m) => m[1]);
}

/** Une préversion du plancher (`2.13.0-rc`) est sous le plancher. */
function sousLePlancher(version) {
  const [nombres, preversion] = version.split("-", 2);
  const parties = nombres.split(".").map(Number);
  for (let i = 0; i < PLANCHER.length; i += 1) {
    if (parties[i] !== PLANCHER[i]) return parties[i] < PLANCHER[i];
  }
  return preversion !== undefined;
}

for (const essai of ["2.12.0", "1.9.9", "2.13.0-rc.1"]) {
  if (!sousLePlancher(essai)) fail(`essai négatif muet : ${essai}`);
}
for (const essai of ["2.13.0", "2.14.0", "3.0.0"]) {
  if (sousLePlancher(essai)) fail(`faux positif : ${essai}`);
}

const verrous = ["Cargo.lock", "apps/poste/src-tauri/Cargo.lock"];
let lues = 0;
for (const chemin of verrous) {
  const absolu = join(racine, chemin);
  if (!existsSync(absolu)) fail(`${chemin} absent`);
  for (const version of versions(readFileSync(absolu, "utf8"))) {
    lues += 1;
    if (sousLePlancher(version)) fail(`${chemin} : tauri-runtime-wry ${version} sous ${PLANCHER.join(".")}`);
  }
}
if (lues === 0) fail("tauri-runtime-wry introuvable : le contrôle ne lit plus les verrous");
console.log(`tauri-version-minimale: OK (${lues} verrou(s), plancher ${PLANCHER.join(".")})`);
