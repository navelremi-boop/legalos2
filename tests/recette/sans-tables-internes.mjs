#!/usr/bin/env node
/**
 * Stabilisation du poste : aucune écriture INSERT / UPDATE / DELETE dans une table `ps_*`
 * sous `apps/poste/src`, `apps/poste/src-tauri/src` et `tests/recette`.
 * Les lectures (`SELECT … FROM ps_crud`) restent autorisées.
 *
 * Usage : node tests/recette/sans-tables-internes.mjs
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const racine = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const racines = [
  join(racine, "apps/poste/src"),
  join(racine, "apps/poste/src-tauri/src"),
  join(racine, "tests/recette"),
];
const EXT = /\.(rs|ts|tsx|mjs|js)$/u;
const ECRITURE_PS =
  /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+[`"']?(ps_[A-Za-z0-9_]+)/iu;

function fichiers(dossier, acc = []) {
  for (const nom of readdirSync(dossier)) {
    const chemin = join(dossier, nom);
    const st = statSync(chemin);
    if (st.isDirectory()) {
      if (nom === "node_modules" || nom === "target" || nom === "dist" || nom === "dist-recette") {
        continue;
      }
      fichiers(chemin, acc);
    } else if (EXT.test(nom)) {
      acc.push(chemin);
    }
  }
  return acc;
}

function sansCommentaires(texte) {
  return texte.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/.*$/gmu, "");
}

const fautes = [];
for (const dossier of racines) {
  for (const chemin of fichiers(dossier)) {
    const brut = readFileSync(chemin, "utf8");
    const texte = sansCommentaires(brut);
    const rel = relative(racine, chemin).replaceAll("\\", "/");
    const lignes = texte.split(/\r?\n/u);
    lignes.forEach((ligne, i) => {
      if (ECRITURE_PS.test(ligne)) {
        fautes.push(`${rel}:${i + 1}: ${ligne.trim()}`);
      }
    });
    // Instruction coupée sur plusieurs lignes.
    const compact = texte.replace(/\s+/gu, " ");
    if (ECRITURE_PS.test(compact) && !fautes.some((f) => f.startsWith(`${rel}:`))) {
      fautes.push(`${rel}: écriture ps_* (instruction multiligne)`);
    }
  }
}

if (fautes.length > 0) {
  console.error("sans-tables-internes: FAIL");
  for (const f of fautes) console.error(`  ${f}`);
  process.exit(1);
}
console.log("sans-tables-internes: OK");
