import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * La révision d'une ligne synchronisée vient de l'instance. Le connecteur la lit pour dire sur quelle version porte une
 * modification (`lire_revision`) : une écriture locale qui l'avance annonce une version que l'instance n'a pas, et la
 * modification est refusée (400), donc perdue.
 */

const SRC = fileURLToPath(new URL("../", import.meta.url));
const CONNECTEUR = fileURLToPath(new URL("../../src-tauri/src/powersync_connect.rs", import.meta.url));

const tablesLues = [...readFileSync(CONNECTEUR, "utf8").matchAll(/"SELECT revision FROM (\w+) WHERE id = \?1"/gu)]
  .map((m) => m[1] ?? "")
  .filter((table) => table !== "revision_edition");

/** Modifications locales qui avancent d'elles-mêmes la révision d'une table synchronisée. */
function revisionsAvancees(source: string): string[] {
  const trouvees: string[] = [];
  for (const [, table = "", affectations = ""] of source.matchAll(/UPDATE (\w+)\s+SET([\s\S]*?)\bWHERE\b([\s\S]{0,200})/gu)) {
    if (!tablesLues.includes(table)) continue;
    if (/\brevision\s*=\s*revision\s*\+/u.test(affectations)) trouvees.push(table);
  }
  for (const [bloc, table = ""] of source.matchAll(/UPDATE (\w+)\s+SET[^`"]*\brevision\s*=\s*\?[\s\S]{0,300}/gu)) {
    if (tablesLues.includes(table) && /\brevision\s*(?:\?\?\s*\d+\s*\)?)?\s*\+\s*1/u.test(bloc)) trouvees.push(table);
  }
  return trouvees;
}

function sources(dossier: string): string[] {
  return readdirSync(dossier).flatMap((nom) => {
    const chemin = join(dossier, nom);
    if (statSync(chemin).isDirectory()) return sources(chemin);
    return /\.tsx?$/u.test(nom) && !nom.endsWith(".test.ts") ? [chemin] : [];
  });
}

describe("révision des lignes synchronisées", () => {
  it("le connecteur lit la révision des conventions et des diligences sur leur ligne", () => {
    assert.ok(tablesLues.includes("conventions_honoraires"));
    assert.ok(tablesLues.includes("diligences"));
  });

  it("aucune modification locale n'avance la révision", () => {
    const fautives = sources(SRC).flatMap((chemin) =>
      revisionsAvancees(readFileSync(chemin, "utf8")).map((table) => `${relative(SRC, chemin)} : ${table}`),
    );
    assert.deepEqual(fautives, []);
  });

  it("essai négatif : les deux écritures qui perdaient la modification sont reconnues", () => {
    assert.deepEqual(
      revisionsAvancees("`UPDATE diligences\n SET facturable = ?, revision = revision + 1, modifie_le = ?\n WHERE id = ?`"),
      ["diligences"],
    );
    assert.deepEqual(
      revisionsAvancees(
        `"UPDATE conventions_honoraires SET statut = 'envoyee', revision = ?, modifie_le = ? WHERE id = ?",\n [ligne.revision + 1, maintenant, id],`,
      ),
      ["conventions_honoraires"],
    );
  });

  it("la révision rendue par l'instance peut être rangée", () => {
    assert.deepEqual(revisionsAvancees("`UPDATE diligences SET dossier_id = ?, revision = ? WHERE id = ?`, [d, corps.revision, id]"), []);
  });
});
