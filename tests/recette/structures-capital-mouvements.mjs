/**
 * Acceptation Structures et capital — critère Graphique (mouvements datés).
 * Consigne architecte 29/10 : « mouvements datés avec leur source, ceux
 * postérieurs à la date affichée atténués » (maquette prototype-contacts.html).
 *
 * Contrôleur : preuve d'absence côté poste (aucune modification de production).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const racine = join(dirname(fileURLToPath(import.meta.url)), "../..");
const fiche = readFileSync(join(racine, "apps/poste/src/contacts/FicheStructure.tsx"), "utf8");
const maquette = readFileSync(join(racine, "design/maquettes/prototype-contacts.html"), "utf8");

function fail(msg) {
  console.error(`structures-capital-mouvements: ÉCHEC — ${msg}`);
  process.exit(1);
}

if (!/Mouvements enregistrés/.test(maquette) || !/\.mvt\.apres/.test(maquette)) {
  fail("la maquette ne porte plus le motif Mouvements / .mvt.apres (référence invalide)");
}

const aListe =
  /Mouvements enregistrés/.test(fiche) ||
  /data-testid=["']structure-mouvements["']/.test(fiche) ||
  /structure-mouvements/.test(fiche);
const aAttenuation =
  /\bapres\b/.test(fiche) ||
  /postérieu/.test(fiche) ||
  /opacity:\s*0\.5/.test(fiche) ||
  /opacity-50/.test(fiche) ||
  /texte-secondaire.*source/.test(fiche);

if (!aListe) {
  fail(
    "FicheStructure.tsx : liste « Mouvements enregistrés » absente (critère Graphique PLAN.md / consigne 29/10)",
  );
}
if (!aAttenuation) {
  fail(
    "FicheStructure.tsx : aucun marqueur d'atténuation des mouvements postérieurs à la date affichée",
  );
}

console.log("structures-capital-mouvements: OK");
