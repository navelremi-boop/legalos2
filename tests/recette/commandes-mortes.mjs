#!/usr/bin/env node
/**
 * Garde-fou « commandes mortes » (consigne du 28/12/2026, C3) : dans le code du poste, il refuse
 *   - un bouton sans action : ni `onClick` (ou `onMouseDown`) qui agit, ni envoi d'un formulaire dont `onSubmit` agit ;
 *     un bouton toujours désactivé ;
 *   - un rappel vide (`onX={() => {}}`) ;
 *   - un rappel facultatif que l'application réelle ne fournit pas. Un rappel appelé par `onX?.()`, ou posé tel quel sur un
 *     bouton, doit être fourni partout où le composant est monté ; un autre, au moins une fois. Seul compte ce qui est
 *     atteint depuis `App.tsx` ; la galerie ne compte pas ;
 *   - les textes « À venir », « prochain jalon » et « dans cette version ».
 *
 * Hors de portée : un rappel rangé dans un objet (`actions.onVoir?.()`).
 *
 * Usage : node tests/recette/commandes-mortes.mjs
 */
import { pathToFileURL } from "node:url";
import {
  admetVide,
  deballer,
  estBalise,
  expressionDe,
  lecteurDeSources,
  lieu,
  porteur,
  projetDeTextes,
  projetDuPoste,
  proprietesDuComposant,
  ts,
  VALEUR,
  visiter,
} from "./lib/arbre-typescript.mjs";

/**
 * Seule exception, jusqu'à la consigne d'écrans : les trois intercalaires vides. `DossierOuvert.tsx` les nomme dans une
 * constante ; le texte n'est admis que là où elle est lue, et tant qu'elle ne nomme que ces trois.
 */
const EXCEPTION = {
  fichier: "src/screens/DossierOuvert.tsx",
  constante: "INTERCALAIRES_VIDES",
  cles: "factures,mails,procedure",
  texte: "Vue non détaillée dans cette version.",
};

const TEXTES = [/(^|[^\p{L}\s]\s*)À venir(?!\p{L})/u, /prochain jalon/iu, /dans cette version/iu];
/** Texte entier, sans rien autour : dans une phrase, « à venir » n'est pas une promesse. */
const SEUL = /^[(\s]*à venir[).\s]*$/iu;
const RAPPEL = /^on[A-Z]/;
const RETENUES = new Set(["preventDefault", "stopPropagation"]);

export function controler(projet) {
  const { types } = projet;
  const production = projet.fichiers.filter((f) => !projet.deLaGalerie(f));
  const constats = [];
  const refuser = (noeud, texte) => constats.push(`${lieu(projet, noeud)} ${texte}`);

  const declarationDe = (noeud) => {
    let symbole = types.getSymbolAtLocation(noeud);
    if (symbole !== undefined && (symbole.flags & ts.SymbolFlags.Alias) !== 0) symbole = types.getAliasedSymbol(symbole);
    return symbole?.valueDeclaration;
  };

  /** Fonction qui ne fait rien ; `retenir` : arrêter l'événement ne compte pas pour une action. */
  function vide(expression, retenir = false) {
    const e = deballer(expression);
    if (ts.isIdentifier(e)) {
      const d = declarationDe(e);
      if (d === undefined) return e.text === "undefined";
      if (ts.isFunctionDeclaration(d)) return corpsVide(d.body, retenir);
      return ts.isVariableDeclaration(d) && d.initializer !== undefined && ts.isFunctionLike(deballer(d.initializer)) && vide(d.initializer, retenir);
    }
    if (e.kind === ts.SyntaxKind.NullKeyword) return true;
    return (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) && corpsVide(e.body, retenir);
  }
  const retient = (e) => ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && RETENUES.has(e.expression.name.text);
  function corpsVide(corps, retenir) {
    if (corps === undefined) return false;
    if (ts.isBlock(corps)) {
      return corps.statements.every(
        (s) =>
          (ts.isReturnStatement(s) && (s.expression === undefined || corpsVide(s.expression, retenir))) ||
          (ts.isExpressionStatement(s) && corpsVide(s.expression, retenir)),
      );
    }
    const e = deballer(corps);
    if (ts.isVoidExpression(e)) return ts.isLiteralExpression(e.expression);
    if (retenir && retient(e)) return true;
    return e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined") || (ts.isObjectLiteralExpression(e) && e.properties.length === 0);
  }

  /** Éléments JSX atteints depuis l'application. */
  const elements = [];
  const appels = [];
  const atteints = new Set();
  const suite = projet.fichiers.filter((f) => projet.relatif(f) === "src/App.tsx");
  if (suite.length === 0) throw new Error("src/App.tsx introuvable");
  while (suite.length > 0) {
    visiter(suite.pop(), (noeud) => {
      if (ts.isJsxOpeningLikeElement(noeud)) elements.push(noeud);
      if (ts.isCallExpression(noeud) && noeud.questionDotToken !== undefined) appels.push(noeud);
      if (!ts.isIdentifier(noeud)) return;
      const d = declarationDe(noeud);
      if (d === undefined || atteints.has(d) || !(ts.isFunctionDeclaration(d) || ts.isVariableDeclaration(d))) return;
      atteints.add(d);
      if (production.includes(d.getSourceFile()) && projet.relatif(d.getSourceFile()) !== "src/App.tsx" && !estLocale(d)) suite.push(d);
    });
  }

  /** Fonction qui ne rend rien : une commande, quel que soit son nom. */
  const estAction = (type) =>
    types.getNonNullableType(type).getCallSignatures().some((s) => (s.getReturnType().flags & ts.TypeFlags.Void) !== 0);
  /** Rappel d'une fonction qui ne fait que `if (onX) onX()` ou `onX && onX()` : sans lui, le bouton ne fait rien. */
  const seulRappel = (expression) => {
    const f = deballer(expression);
    if (!ts.isArrowFunction(f) && !ts.isFunctionExpression(f)) return undefined;
    let corps = f.body;
    if (ts.isBlock(corps)) {
      if (corps.statements.length !== 1) return undefined;
      const [seule] = corps.statements;
      if (ts.isIfStatement(seule)) return seule.elseStatement === undefined && ts.isIdentifier(seule.expression) ? seule.expression : undefined;
      if (!ts.isExpressionStatement(seule)) return undefined;
      corps = seule.expression;
    }
    const e = deballer(corps);
    return ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && ts.isIdentifier(e.left) ? e.left : undefined;
  };

  const attribut = (element, nom) => element.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText() === nom);
  const deploye = (element) => element.attributes.properties.some(ts.isJsxSpreadAttribute);
  const texteDe = (a) => (a?.initializer !== undefined && ts.isStringLiteral(a.initializer) ? a.initializer.text : undefined);

  // Rappels facultatifs : où chaque composant est monté, et ce que chaque montage fournit.
  const montages = new Map();
  const { sources } = lecteurDeSources(types, (d) => montages.has(d));
  for (const element of elements) {
    const attendu = proprietesDuComposant(projet, element);
    for (const symbole of attendu === undefined ? [] : types.getPropertiesOfType(attendu)) {
      const declaration = symbole.declarations?.[0];
      if (declaration === undefined || !production.includes(declaration.getSourceFile())) continue;
      const type = types.getTypeOfSymbol(symbole);
      if (!admetVide(type) || !(RAPPEL.test(symbole.name) || estAction(type))) continue;
      const a = attribut(element, symbole.name);
      if (!montages.has(declaration)) montages.set(declaration, []);
      montages.get(declaration).push({ element, expression: a === undefined ? undefined : expressionDe(a) });
    }
  }
  const fournit = ({ element, expression }, partout) =>
    deploye(element) ||
    (expression !== undefined && sources(expression).some((s) => s === VALEUR || (partout ? manque(s) === undefined : montages.get(s).some((m) => fournit(m, false)))));
  const manque = (rappel) => montages.get(rappel).find((m) => !fournit(m, true))?.element;

  for (const [rappel, sites] of montages) {
    if (!sites.some((s) => fournit(s, false))) refuser(rappel, `rappel facultatif que l'application ne fournit jamais : ${porteur(rappel)}.${rappel.name.getText()}`);
  }
  const exiger = (noeud, expression) => {
    const incertains = admetVide(types.getTypeAtLocation(expression)) ? sources(expression).filter((s) => s !== VALEUR) : [];
    for (const rappel of incertains) {
      const site = manque(rappel);
      if (site !== undefined) refuser(noeud, `commande sans effet : ${rappel.name.getText()} n'est pas fourni en ${lieu(projet, site)}`);
    }
  };
  for (const appel of appels) exiger(appel, appel.expression);

  /** Le bouton envoie un formulaire qui agit : autour de lui, ou autour de chaque montage du composant qui le contient. */
  function envoie(noeud, vus = new Set()) {
    for (let n = noeud.parent; n !== undefined; n = n.parent) {
      if (ts.isJsxElement(n) && n.openingElement.tagName.getText() === "form") return agit(attribut(n.openingElement, "onSubmit"));
      if (!ts.isFunctionDeclaration(n) || vus.has(n)) continue;
      const sites = elements.filter((e) => !estBalise(e) && declarationDe(e.tagName) === n);
      return sites.length > 0 && sites.every((e) => envoie(e, new Set([...vus, n])));
    }
    return false;
  }
  const agit = (a) => {
    const expression = a === undefined ? undefined : expressionDe(a);
    return expression !== undefined && !vide(expression, true);
  };

  for (const fichier of production) {
    visiter(fichier, (noeud) => {
      if (ts.isJsxOpeningLikeElement(noeud) && estBalise(noeud) && (noeud.tagName.getText() === "button" || texteDe(attribut(noeud, "role")) === "button")) {
        const clic = attribut(noeud, "onClick");
        const type = attribut(noeud, "type");
        const soumet = type === undefined || texteDe(type) === "submit";
        const eteint = attribut(noeud, "disabled");
        if (!agit(clic) && !agit(attribut(noeud, "onMouseDown")) && !(soumet && envoie(noeud)) && !deploye(noeud)) refuser(noeud, "bouton sans action");
        else if (eteint !== undefined && (eteint.initializer === undefined || expressionDe(eteint)?.kind === ts.SyntaxKind.TrueKeyword)) refuser(noeud, "bouton toujours désactivé");
        if (clic !== undefined && expressionDe(clic) !== undefined) exiger(noeud, seulRappel(expressionDe(clic)) ?? expressionDe(clic));
      }
      const rappel = ts.isJsxAttribute(noeud) ? expressionDe(noeud) : ts.isPropertyAssignment(noeud) ? noeud.initializer : undefined;
      if (rappel !== undefined && RAPPEL.test(noeud.name.getText()) && deballer(rappel).kind !== ts.SyntaxKind.NullKeyword && !(ts.isIdentifier(rappel) && rappel.text === "undefined") && vide(rappel)) {
        refuser(noeud, `rappel vide : ${noeud.name.getText()}`);
      }
      const texte = ts.isStringLiteralLike(noeud) || ts.isJsxText(noeud) || ts.isTemplateHead(noeud) || ts.isTemplateMiddleOrTemplateTail(noeud) ? noeud.text.trim() : "";
      const promet = TEXTES.some((t) => t.test(texte)) || ((ts.isStringLiteralLike(noeud) || ts.isJsxText(noeud)) && SEUL.test(texte));
      if (promet && !intercalaireVide(noeud)) refuser(noeud, `promesse à l'écran : « ${texte.slice(0, 80)} »`);
    });
  }
  return constats;

  function estLocale(d) {
    for (let n = d.parent; n !== undefined; n = n.parent) if (ts.isFunctionLike(n)) return true;
    return false;
  }

  function intercalaireVide(noeud) {
    if (projet.relatif(noeud.getSourceFile()) !== EXCEPTION.fichier || noeud.text !== EXCEPTION.texte) return false;
    for (let n = noeud.parent; n !== undefined; n = n.parent) {
      if (!ts.isConditionalExpression(n)) continue;
      let lue;
      visiter(n.condition, (c) => {
        if (ts.isIdentifier(c) && c.text === EXCEPTION.constante) lue = declarationDe(c);
      });
      const objet = lue !== undefined && ts.isVariableDeclaration(lue) && lue.initializer !== undefined ? deballer(lue.initializer) : undefined;
      if (objet === undefined || !ts.isObjectLiteralExpression(objet)) continue;
      let dansLaBranche = false;
      visiter(n.whenTrue, (c) => {
        if (c === noeud) dansLaBranche = true;
      });
      return dansLaBranche && objet.properties.map((p) => p.name?.getText()).sort().join() === EXCEPTION.cles;
    }
    return false;
  }
}

const VIDES = (cles, condition = "id in INTERCALAIRES_VIDES", dans = "src/screens/DossierOuvert.tsx") => ({
  "src/App.tsx": `export { Dossier as App } from "./${dans.slice(4)}";`,
  [dans]: `const INTERCALAIRES_VIDES = { ${cles.map((c) => `${c}: "x"`).join(", ")} };
export const Dossier = ({ id }: { id: string }) => <div>{${condition} ? <p>{"Vue non détaillée dans cette version."}</p> : INTERCALAIRES_VIDES.mails}</div>;`,
});
const TROIS = ["procedure", "mails", "factures"];
const app = (corps, avant = "") => ({ "src/App.tsx": `declare const agir: () => void;\n${avant}\nexport const App = () => ${corps};` });
const RANGEE = `function Rangee({ onVoir, onOter }: { onVoir?: () => void; onOter?: () => void }) {
  return <div><button onClick={() => { onVoir?.(); }}>Voir</button>{onOter ? <button onClick={onOter}>Ôter</button> : null}</div>;
}`;

/** Nom, début de chaque constat attendu, fichiers. */
const ESSAIS = [
  ["bouton sans action", ["bouton sans action"], app(`<button type="button">Voir</button>`)],
  ["envoi hors d'un formulaire", ["bouton sans action"], app(`<button type="submit">Envoyer</button>`)],
  ["envoi d'un formulaire qui retient l'événement et rien d'autre", ["bouton sans action"], app(`<form onSubmit={(e) => { e.preventDefault(); }}><button type="submit">Envoyer</button></form>`)],
  ["bouton toujours désactivé", ["bouton toujours désactivé"], app(`<button onClick={agir} disabled>Voir</button>`)],
  ["boutons qui agissent", [], app(`<form onSubmit={agir}><Envoi /><button type="button" onClick={agir}>Voir</button><button type="button" onMouseDown={() => { agir(); }}>Choisir</button></form>`, `function Envoi() { return <button type="submit">Envoyer</button>; }`)],
  ["onClick vide", ["bouton sans action", "rappel vide"], app(`<button onClick={() => { /* rien */ }}>Voir</button>`)],
  ["onClick vide sous un nom", ["bouton sans action", "rappel vide"], app(`<button onClick={rien}>Voir</button>`, "const rien = () => undefined;")],
  ["rappel vide donné à un composant", ["rappel vide"], app(`<Rangee onVoir={() => {}} onOter={agir} />`, RANGEE)],
  ["rappel facultatif jamais fourni", ["commande sans effet", "rappel facultatif", "rappel facultatif"], app("<Rangee />", RANGEE)],
  ["rappel appelé sans condition, oublié à un seul endroit", ["commande sans effet"], app(`<div><Rangee onVoir={agir} onOter={agir} /><Rangee onOter={agir} /></div>`, RANGEE)],
  ["rappel gardé par une condition, fourni une fois", [], app(`<div><Rangee onVoir={agir} onOter={agir} /><Rangee onVoir={agir} /></div>`, RANGEE)],
  ["rappel relayé que personne ne fournit en haut", ["commande sans effet", "rappel facultatif", "rappel facultatif"], app("<Relais />", `${RANGEE}\nfunction Relais({ onVoir }: { onVoir?: () => void }) { return <Rangee onVoir={onVoir} onOter={agir} />; }`)],
  ["rappel fourni par la seule galerie", ["commande sans effet", "rappel facultatif", "rappel facultatif"], {
    "src/Rangee.tsx": `export ${RANGEE}`,
    "src/App.tsx": `import { Rangee } from "./Rangee.tsx"; export const App = () => <Rangee />;`,
    "src/screens/GalerieDemo.tsx": `import { Rangee } from "../Rangee.tsx"; export const Galerie = () => <Rangee onVoir={() => undefined} onOter={() => undefined} />;`,
  }],
  ["rappel gardé dans le bouton, oublié à un seul endroit", ["commande sans effet", "commande sans effet"], app(`<div><Garde onVoir={agir} /><Garde /></div>`, `function Garde({ onVoir }: { onVoir?: () => void }) {
  return <div><button onClick={() => { if (onVoir) onVoir(); }}>Voir</button><button onClick={() => onVoir && onVoir()}>Voir</button></div>;
}`)],
  ["commande facultative qui ne s'appelle pas « on… »", ["commande sans effet", "rappel facultatif"], app("<Bloc />", `function Bloc({ action }: { action?: () => void }) { return <button onClick={action}>Voir</button>; }`)],
  ["promesses sous d'autres formes", ["promesse", "promesse", "promesse"], app("<div><p>(À venir)</p><p>Vue — À venir</p><p>à venir</p></div>")],
  ["promesses à l'écran", ["promesse", "promesse", "promesse"], app(`<div><p>À venir</p><p>{"L'aperçu arrive au prochain jalon."}</p><p>{\`Absent dans cette version : \${"x"}\`}</p></div>`)],
  ["« à venir » dans une phrase n'est pas une promesse", [], app("<p>Aucune échéance à venir</p>")],
  ["les trois intercalaires vides", [], VIDES(TROIS)],
  ["un quatrième intercalaire vide", ["promesse"], VIDES([...TROIS, "documents"])],
  ["le texte hors de la condition", ["promesse"], VIDES(TROIS, `INTERCALAIRES_VIDES.mails === "" ? "" : id === "mails"`)],
  ["le texte dans un autre écran", ["promesse"], VIDES(TROIS, undefined, "src/screens/Autre.tsx")],
];

function essayer() {
  for (const [nom, attendus, textes] of ESSAIS) {
    const constats = controler(projetDeTextes(textes)).map((c) => c.slice(c.indexOf(" ") + 1)).sort();
    if (constats.length !== attendus.length || !attendus.every((a, i) => constats[i].startsWith(a))) {
      throw new Error(`essai « ${nom} » : attendu [${attendus.join(", ")}], vu [${constats.join(", ")}]`);
    }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  essayer();
  const constats = controler(projetDuPoste());
  for (const constat of constats) console.error(`commandes-mortes: FAIL — ${constat}`);
  if (constats.length > 0) {
    console.error("commandes-mortes: brancher la commande si ce qu'elle promet existe, sinon la retirer ; un rappel nécessaire devient obligatoire.");
    process.exit(1);
  }
  console.log(`commandes-mortes: OK — ${String(ESSAIS.length)} essais, chaque commande de l'application agit`);
}
