#!/usr/bin/env node
/**
 * Refuse le clic simulé dans les recettes (consigne du 28/12/2026, C1). `element.click()` et un événement de souris
 * fabriqué réussissent sur un bouton que personne ne peut voir, un formulaire envoyé par `requestSubmit` se passe même du
 * bouton : le code envoyé à la page n'en contient aucun. Le clic passe par `cliquer` (lib/cliquer.mjs) ou par
 * Playwright, dont `click` est un vrai clic, sauf avec `force: true`.
 *
 * Code envoyé à la page : tout texte du fichier, et toute fonction donnée à `evaluate` et à ses semblables ou changée en
 * texte. Les commentaires sont ignorés. Aucune exception.
 *
 * Hors de portée : une fonction importée d'un autre module avant d'être changée en texte.
 *
 * Usage : node tests/recette/sans-clic-simule.mjs
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ts } from "./lib/arbre-typescript.mjs";

const ici = dirname(fileURLToPath(import.meta.url));

const DANS_UN_TEXTE = [
  [/\.\s*click\b|\[\s*["'`]click["'`]\s*\]/u, "clic simulé"],
  [
    /\bnew\s+(?:window\.|globalThis\.)?(?:Mouse|Pointer)Event\b|createEvent\(\s*["'`]MouseEvents?["'`]|\bnew\s+(?:window\.|globalThis\.)?(?:Custom)?Event\(\s*["'`](?:click|dblclick|mouse\w+|pointer\w+)["'`]/u,
    "événement de souris simulé",
  ],
  [/\.\s*(?:requestSubmit|submit)\s*(?:\?\.)?\(|\bnew\s+(?:window\.|globalThis\.)?Event\(\s*["'`]submit["'`]/u, "envoi simulé"],
  [/__reactProps/u, "rappel de React appelé sans geste"],
];
const EVENEMENT_DE_SOURIS = /^(?:click|dblclick|mouse\w+|pointer\w+)$/u;
const VERS_LA_PAGE = new Set(["evaluate", "evaluateAll", "evaluateHandle", "$eval", "$$eval", "waitForFunction", "addInitScript"]);
const EFFACEMENTS = new Set(["rm", "rmSync"]);

const nomAppele = (appel) =>
  ts.isPropertyAccessExpression(appel.expression) ? appel.expression.name.text : ts.isIdentifier(appel.expression) ? appel.expression.text : "";
const estFonction = (noeud) => ts.isArrowFunction(noeud) || ts.isFunctionExpression(noeud) || ts.isFunctionDeclaration(noeud);

function parcourir(noeud, visiter) {
  visiter(noeud);
  ts.forEachChild(noeud, (enfant) => parcourir(enfant, visiter));
}

/** Fonctions dont le corps s'exécute dans la page. */
function fonctionsDePage(source) {
  const nommees = new Map();
  parcourir(source, (n) => {
    if (ts.isFunctionDeclaration(n) && n.name) nommees.set(n.name.text, n);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && estFonction(n.initializer)) nommees.set(n.name.text, n.initializer);
  });
  const trouvees = new Set();
  const retenir = (n) => {
    const fonction = ts.isIdentifier(n) ? nommees.get(n.text) : n;
    if (fonction !== undefined && estFonction(fonction)) trouvees.add(fonction);
  };
  parcourir(source, (n) => {
    if (ts.isTemplateSpan(n)) retenir(n.expression);
    if (!ts.isCallExpression(n)) return;
    const nom = nomAppele(n);
    if (VERS_LA_PAGE.has(nom) || nom === "String") n.arguments.forEach(retenir);
    if (nom === "toString") retenir(n.expression.expression);
  });
  return trouvees;
}

/** « ligne raison » de chaque clic simulé. */
function controler(nom, contenu) {
  const source = ts.createSourceFile(nom, contenu, ts.ScriptTarget.Latest, true);
  const constats = new Set();
  const noter = (noeud, raison, decalage = 0) => {
    constats.add(`${String(source.getLineAndCharacterOfPosition(noeud.getStart(source)).line + 1 + decalage)} ${raison}`);
  };
  parcourir(source, (n) => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      for (const [motif, raison] of DANS_UN_TEXTE) {
        const vu = motif.exec(n.text);
        if (vu !== null) noter(n, raison, n.text.slice(0, vu.index).split("\n").length - 1);
      }
    }
    // Clic simulé de Playwright, hors de la page.
    if (ts.isCallExpression(n) && nomAppele(n) === "dispatchEvent" && n.arguments.some((a) => ts.isStringLiteralLike(a) && EVENEMENT_DE_SOURIS.test(a.text))) {
      noter(n.expression, "événement de souris simulé");
    }
    const option = ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) ? n.name.text : undefined;
    if (option === "force" && (ts.isShorthandPropertyAssignment(n) || n.initializer.kind === ts.SyntaxKind.TrueKeyword)) {
      const appel = ts.findAncestor(n, ts.isCallExpression);
      if (appel === undefined || !EFFACEMENTS.has(nomAppele(appel))) noter(n, "clic forcé");
    }
  });
  for (const fonction of fonctionsDePage(source)) {
    parcourir(fonction, (n) => {
      if (ts.isPropertyAccessExpression(n) && n.name.text === "click") noter(n.name, "clic simulé");
      if (ts.isPropertyAccessExpression(n) && /^(?:requestSubmit|submit)$/u.test(n.name.text)) noter(n.name, "envoi simulé");
      if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === "click") noter(n, "clic simulé");
      if (!ts.isNewExpression(n)) return;
      const evenement = n.expression.getText(source).replace(/^(?:window|globalThis)\./u, "");
      const premier = n.arguments?.[0];
      const nomme = /^(?:Custom)?Event$/u.test(evenement) && premier !== undefined && ts.isStringLiteralLike(premier) ? premier.text : "";
      if (/^(?:Mouse|Pointer)Event$/u.test(evenement) || EVENEMENT_DE_SOURIS.test(nomme)) noter(n, "événement de souris simulé");
      if (nomme === "submit") noter(n, "envoi simulé");
    });
  }
  return [...constats];
}

/** Mots coupés : ce fichier n'échappe pas à son propre contrôle. */
const CLIC = ["cl", "ick"].join("");
const ENVOI = ["request", "Submit"].join("");
const SOURIS = ["Mouse", "Event"].join("");
const FORCE = ["force:", "true"].join(" ");
const APPUI = ["mouse", "down"].join("");
const SOUMISSION = ["sub", "mit"].join("");
const PROPRIETES = ["__react", "Props"].join("");

/** Nom, constats attendus, source. */
const ESSAIS = [
  ["clic dans un texte évalué", ["1 clic simulé"], `await evaluate(send, 'document.querySelector("#a")?.${CLIC}()');`],
  ["clic dans un gabarit, à sa ligne", ["3 clic simulé"], "await js(`(() => {\n  const b = document.querySelector(${sel});\n  b." + CLIC + "();\n})()`);"],
  ["clic dans un texte gardé à part", ["1 clic simulé"], `const code = "b?.${CLIC}?.()"; await evaluate(send, code);`],
  ["clic par son nom entre crochets", ["1 clic simulé"], `await evaluate(send, "b['${CLIC}']()");`],
  ["clic dans une fonction donnée à la page", ["1 clic simulé"], `await page.evaluate(() => document.querySelector("#a").${CLIC}());`],
  ["clic dans une fonction nommée", ["1 clic simulé"], `const f = (e) => { e.${CLIC}(); };\nawait locator.evaluateAll(f);`],
  ["clic dans une fonction changée en texte", ["1 clic simulé"], `function f() { b.${CLIC}(); }\nawait evaluate(send, f.toString());`],
  ["événement de souris dans un texte", ["1 événement de souris simulé"], `await evaluate(send, 'e.dispatchEvent(new ${SOURIS}("dblclick", { bubbles: true }))');`],
  ["événement de souris dans une fonction", ["1 événement de souris simulé"], `await page.evaluate((e) => e.dispatchEvent(new ${SOURIS}("mouseenter")), x);`],
  ["événement ordinaire nommé clic", ["1 événement de souris simulé"], `await page.evaluate((e) => e.dispatchEvent(new Event("${CLIC}")), x);`],
  ["envoi de formulaire dans un texte", ["1 envoi simulé"], `await evaluate(send, 'f?.closest("form")?.${ENVOI}()');`],
  ["envoi de formulaire dans une fonction", ["1 envoi simulé"], `await page.evaluate(() => document.forms[0].${ENVOI}());`],
  ["clic simulé de Playwright", ["1 événement de souris simulé"], `await page.locator("#a").dispatchEvent("${CLIC}");`],
  ["clic simulé de Playwright, par la page", ["1 événement de souris simulé"], `await page.dispatchEvent("#a", "${CLIC}");`],
  ["événement de souris pris dans la fenêtre", ["1 événement de souris simulé"], `await evaluate(send, 'e.dispatchEvent(new window.${SOURIS}("${APPUI}"))');`],
  ["ancien événement de souris", ["1 événement de souris simulé"], `await evaluate(send, 'document.createEvent("${SOURIS}s")');`],
  ["appui simulé dans une fonction", ["1 événement de souris simulé"], `await page.evaluate((e) => e.dispatchEvent(new Event("${APPUI}")), x);`],
  ["envoi simulé par un événement", ["1 envoi simulé"], `await page.evaluate((f) => f.dispatchEvent(new Event("${SOUMISSION}")), x);`],
  ["rappel de React appelé directement", ["1 rappel de React appelé sans geste"], `await evaluate(send, 'b[Object.keys(b).find((c) => c.startsWith("${PROPRIETES}"))].onClick()');`],
  ["clic forcé, option entre guillemets", ["1 clic forcé"], `await page.locator("#a").${CLIC}({ "force": true });`],
  ["clic forcé, option abrégée", ["1 clic forcé"], `const force = true; await page.locator("#a").${CLIC}({ force });`],
  ["saisie simulée, qui n'est pas un clic", [], `await page.evaluate((e) => e.dispatchEvent(new Event("input")), x);`],
  ["clic de Playwright forcé", ["1 clic forcé"], `await page.locator("#a").${CLIC}({ ${FORCE} });`],
  ["clic forcé par une option gardée à part", ["1 clic forcé"], `const options = { ${FORCE} };`],
  ["vrai clic de Playwright", [], `await page.getByRole("button", { name: "Voir" }).${CLIC}();`],
  ["vrai clic de la souris", [], `await cliquer(send, "[data-testid=a]", { delaiMs: 5_000 });`],
  ["écoute d'un clic", [], `await page.evaluate((e) => { e.addEventListener("${CLIC}", () => {}); }, x);`],
  ["commentaire", [], `// b.${CLIC}() réussit sur un bouton caché\nconst a = 1;`],
  ["effacement d'un fichier", [], `rmSync(chemin, { recursive: true, ${FORCE} });`],
];

for (const [nom, attendus, source] of ESSAIS) {
  const constats = controler("essai.mjs", source);
  if (constats.join() !== attendus.join()) {
    console.error(`sans-clic-simule: FAIL — essai « ${nom} » : attendu [${attendus.join(", ")}], vu [${constats.join(", ")}]`);
    process.exit(1);
  }
}

const fichiers = readdirSync(ici, { recursive: true })
  .map((nom) => nom.replaceAll("\\", "/"))
  .filter((nom) => /\.(?:mjs|js|ts)$/u.test(nom))
  .sort();
const constats = fichiers.flatMap((nom) => controler(nom, readFileSync(join(ici, nom), "utf8")).map((c) => `tests/recette/${nom}:${c}`));
for (const constat of constats) console.error(`sans-clic-simule: FAIL — ${constat}`);
if (constats.length > 0) {
  console.error("sans-clic-simule: cliquer avec `cliquer` (tests/recette/lib/cliquer.mjs) ; un refus révèle un défaut de l'écran.");
  process.exit(1);
}
console.log(`sans-clic-simule: OK — ${String(ESSAIS.length)} essais, ${String(fichiers.length)} fichiers sans clic simulé`);
