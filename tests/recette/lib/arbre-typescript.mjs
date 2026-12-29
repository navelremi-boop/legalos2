/**
 * Arbre TypeScript du poste, avec ses types : outillage commun de `champs-galerie.mjs` et `commandes-mortes.mjs`.
 *
 * `renseignements` dit, pour chaque champ facultatif ou annulable, si le code de production lui donne une valeur. Il suit
 * les valeurs, pas les noms : un attribut JSX, une propriété d'objet, une affectation, ou un objet d'une autre forme passé
 * là où le type est attendu. Un champ recopié d'un autre champ ne vaut que ce que vaut l'autre.
 */
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const racine = join(dirname(fileURLToPath(import.meta.url)), "../../..").replace(/\\/g, "/");
const POSTE = posix.join(racine, "apps/poste");
export const ts = createRequire(posix.join(POSTE, "package.json"))("typescript");

/** Écrans et jeux de démonstration : ce qu'ils renseignent ne compte pas. Mêmes fichiers que `sans-bouchon.mjs`. */
const GALERIE = [
  "src/contacts/jeuGalerie.ts",
  "src/coque/chrono/donneesDemo.ts",
  "src/screens/GalerieDemo.tsx",
  "src/screens/journeeDemo.ts",
  "src/sync/demoCabinet.ts",
];
/** Portes ouvertes aux recettes, absentes d'un build distribué. */
const OUTILS_DE_RECETTE = ["src/sync/recetteHooks.ts", "src/messagerie/oauthRecette.ts"];
const estEssai = (rel) => /(^|\/)__tests__\/|\.test\.tsx?$/.test(rel) || OUTILS_DE_RECETTE.includes(rel);

function monter(base, options, noms, hote) {
  const programme = ts.createProgram(noms, options, hote);
  const relatif = (fichier) => posix.relative(base, fichier.fileName);
  const fichiers = programme
    .getSourceFiles()
    .filter((f) => !f.isDeclarationFile && relatif(f).startsWith("src/") && !estEssai(relatif(f)));
  return { programme, types: programme.getTypeChecker(), fichiers, relatif, deLaGalerie: (f) => GALERIE.includes(relatif(f)) };
}

export function projetDuPoste() {
  const { config, error } = ts.readConfigFile(posix.join(POSTE, "tsconfig.json"), ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  const { options, fileNames } = ts.parseJsonConfigFileContent(config, ts.sys, POSTE);
  return monter(POSTE, options, fileNames.filter((f) => !estEssai(posix.relative(POSTE, f))));
}

const JSX_MINIMAL = `
type Rappel = ((evenement: { preventDefault(): void; stopPropagation(): void }) => void) | undefined;
declare namespace JSX {
  interface Element { readonly jsx: true }
  interface ElementChildrenAttribute { children: unknown }
  interface Balise { onClick?: Rappel; onMouseDown?: Rappel; onSubmit?: Rappel; type?: string; disabled?: boolean; children?: unknown }
  interface IntrinsicElements { button: Balise; form: Balise; div: Balise; p: Balise }
}`;

const declarationsLues = new Map();

/** Projet fait de textes : essais des contrôles. Clés : chemins « src/… ». */
export function projetDeTextes(textes) {
  const base = "/essai";
  const contenus = new Map(Object.entries({ "src/jsx.d.ts": JSX_MINIMAL, ...textes }).map(([nom, texte]) => [`${base}/${nom}`, texte]));
  const options = {
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts"],
    jsx: ts.JsxEmit.Preserve,
  };
  const hote = ts.createCompilerHost(options, true);
  const { getSourceFile, fileExists, readFile } = hote;
  hote.getCurrentDirectory = () => base;
  hote.directoryExists = undefined;
  hote.fileExists = (nom) => contenus.has(nom) || fileExists(nom);
  hote.readFile = (nom) => contenus.get(nom) ?? readFile(nom);
  hote.getSourceFile = (nom, cible, ...reste) => {
    if (contenus.has(nom)) return ts.createSourceFile(nom, contenus.get(nom), cible, true);
    if (!declarationsLues.has(nom)) declarationsLues.set(nom, getSourceFile(nom, cible, ...reste));
    return declarationsLues.get(nom);
  };
  const projet = monter(base, options, [...contenus.keys()], hote);
  const erreurs = ts.getPreEmitDiagnostics(projet.programme);
  if (erreurs.length > 0) throw new Error(`essai qui ne compile pas : ${ts.flattenDiagnosticMessageText(erreurs[0].messageText, "\n")}`);
  return projet;
}

export function visiter(noeud, voir) {
  voir(noeud);
  ts.forEachChild(noeud, (enfant) => visiter(enfant, voir));
}

/** « src/x.tsx:12 » d'un nœud. */
export function lieu(projet, noeud) {
  const fichier = noeud.getSourceFile();
  return `${projet.relatif(fichier)}:${String(fichier.getLineAndCharacterOfPosition(noeud.getStart(fichier)).line + 1)}`;
}

export function deballer(expression) {
  let e = expression;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
  return e;
}

const membres = (type) => (type.isUnionOrIntersection() ? type.types.flatMap(membres) : [type]);
const VIDE = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
export const admetVide = (type) => membres(type).some((m) => (m.flags & VIDE) !== 0);
const inconnu = (type) => (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;

/** Expression d'un attribut JSX ; `undefined` : texte, ou attribut sans valeur. */
export const expressionDe = (attribut) =>
  attribut.initializer !== undefined && ts.isJsxExpression(attribut.initializer) ? attribut.initializer.expression : undefined;

/** Type des propriétés d'un composant ; `undefined` pour une balise HTML. */
export function proprietesDuComposant({ types }, element) {
  if (estBalise(element)) return undefined;
  const parametre = types.getTypeAtLocation(element.tagName).getCallSignatures()[0]?.getParameters()[0];
  return parametre === undefined ? undefined : types.getTypeOfSymbol(parametre);
}

/** Composant ou type qui porte un champ : « BarreHautProps ». */
export function porteur(champ) {
  for (let n = champ.parent; n !== undefined; n = n.parent) {
    if (ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isFunctionDeclaration(n)) return n.name?.text ?? "";
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) return n.name.text;
  }
  return "";
}

export const estBalise = (element) => ts.isIdentifier(element.tagName) && /^[a-z]/.test(element.tagName.text);

/** Attribut ou enfant JSX : les attributs d'un composant sont lus un à un, et une balise HTML n'attend aucun champ du poste. */
function placeJsx(noeud) {
  let n = noeud;
  while (
    ts.isParenthesizedExpression(n.parent) ||
    ts.isConditionalExpression(n.parent) ||
    ts.isBinaryExpression(n.parent) ||
    ts.isArrowFunction(n.parent) ||
    ts.isJsxExpression(n.parent)
  ) {
    n = n.parent;
  }
  return ts.isJsxAttribute(n.parent) || ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent);
}

/** Lus propriété par propriété, ou sans champ : leur type n'a pas à être comparé à celui qui est attendu. */
const LITTERAUX = new Set([
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.TemplateExpression,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.JsxElement,
  ts.SyntaxKind.JsxFragment,
  ts.SyntaxKind.JsxSelfClosingElement,
  ts.SyntaxKind.JsxOpeningElement,
  ts.SyntaxKind.JsxAttributes,
]);

/** Valeur certaine : tout ce qui n'est ni vide ni recopié d'un champ. */
export const VALEUR = "valeur";

/** Ce que vaut une expression : rien, une valeur, ou d'autres champs (les déclarations que `estChamp` retient). */
export function lecteurDeSources(types, estChamp) {
  function sources(expression, vus = new Set()) {
    const e = deballer(expression);
    if (vus.has(e)) return [];
    vus.add(e);
    if (e.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(e) || (ts.isIdentifier(e) && e.text === "undefined")) return [];
    if (ts.isConditionalExpression(e)) return [...sources(e.whenTrue, vus), ...sources(e.whenFalse, vus)];
    if (ts.isBinaryExpression(e)) {
      const operateur = e.operatorToken.kind;
      if (operateur === ts.SyntaxKind.QuestionQuestionToken || operateur === ts.SyntaxKind.BarBarToken) {
        return [...sources(e.left, vus), ...sources(e.right, vus)];
      }
      if (operateur === ts.SyntaxKind.AmpersandAmpersandToken) return sources(e.right, vus);
    }
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) return sourcesDuSymbole(types.getSymbolAtLocation(e), vus);
    return [VALEUR];
  }

  function sourcesDuSymbole(symbole, vus = new Set()) {
    const declarations = symbole?.declarations ?? [];
    return declarations.length === 0 ? [VALEUR] : declarations.flatMap((d) => sourcesDeDeclaration(d, vus));
  }

  function sourcesDeDeclaration(d, vus) {
    if (estChamp(d)) return [d];
    if (ts.isPropertyAssignment(d)) return sources(d.initializer, vus);
    if (ts.isShorthandPropertyAssignment(d)) return sourcesDuSymbole(types.getShorthandAssignmentValueSymbol(d), vus);
    if (ts.isVariableDeclaration(d) && d.initializer !== undefined && (ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) !== 0) {
      return sources(d.initializer, vus);
    }
    if (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent) && d.dotDotDotToken === undefined) {
      if (d.initializer !== undefined && sources(d.initializer, vus).length > 0) return [VALEUR];
      const nom = d.propertyName ?? d.name;
      if (!ts.isIdentifier(nom)) return [VALEUR];
      return sourcesDuSymbole(types.getPropertyOfType(types.getTypeAtLocation(d.parent), nom.text), vus);
    }
    return [VALEUR];
  }

  return { sources, sourcesDuSymbole, sourcesDeDeclaration };
}

export function renseignements(projet) {
  const { types, fichiers } = projet;
  const duProjet = new Set(fichiers);

  /** Champ facultatif ou annulable déclaré par le code de production. */
  const champs = new Map();
  for (const fichier of fichiers) {
    if (projet.deLaGalerie(fichier)) continue;
    visiter(fichier, (noeud) => {
      if (!ts.isPropertySignature(noeud) || !(ts.isIdentifier(noeud.name) || ts.isStringLiteral(noeud.name))) return;
      const type = types.getTypeAtLocation(noeud);
      if ((noeud.questionToken === undefined && !admetVide(type)) || membres(type).every((m) => (m.flags & VIDE) !== 0)) return;
      champs.set(noeud, { noeud, nom: noeud.name.text, production: new Set(), galerie: new Set() });
    });
  }

  const { sources, sourcesDuSymbole, sourcesDeDeclaration } = lecteurDeSources(types, (d) => champs.has(d));

  /** Champs qu'un composant reçoit, directement ou au fond de ses données. */
  const recus = new Set();
  const parcourus = new Set();
  function recevoir(type) {
    for (const m of membres(type)) {
      if (parcourus.has(m)) continue;
      parcourus.add(m);
      if (enveloppe(m)) arguments_(m).forEach(recevoir);
      for (const signature of m.getCallSignatures()) signature.getParameters().forEach((p) => recevoir(types.getTypeOfSymbol(p)));
      for (const symbole of proprietes(m)) {
        if (!declareIci(symbole)) continue;
        symbole.declarations.forEach((d) => recus.add(d));
        recevoir(types.getTypeOfSymbol(symbole));
      }
    }
  }

  let origine = "production";
  function noter(symbole, valeurs) {
    for (const declaration of symbole?.declarations ?? []) {
      const champ = champs.get(declaration);
      for (const valeur of valeurs) if (valeur !== declaration) champ?.[origine].add(valeur);
    }
  }

  function propriete(type, nom) {
    return membres(type).map((m) => types.getPropertyOfType(m, nom)).filter((s) => s !== undefined);
  }

  const proprietes = (type) => ((type.flags & ts.TypeFlags.Object) !== 0 ? types.getPropertiesOfType(type) : []);
  const declareIci = (symbole) => (symbole.declarations ?? []).some((d) => duProjet.has(d.getSourceFile()));
  const enveloppe = (type) => ["Array", "ReadonlyArray", "Promise", "PromiseLike", "Map", "ReadonlyMap", "Set", "ReadonlySet"].includes(type.getSymbol()?.name) || types.isTupleType(type);
  const arguments_ = (type) => ((type.flags & ts.TypeFlags.Object) !== 0 ? types.getTypeArguments(type) : []);

  /** Donnée venue du dehors (base, API, JSON) : tous les champs de son type sont tenus pour renseignés. */
  const dehors = new Set();
  function venuDuDehors(type, lu = () => true) {
    for (const m of membres(type)) {
      const cle = `${origine}:${String(m.id)}`;
      if (dehors.has(cle)) continue;
      dehors.add(cle);
      if (enveloppe(m)) arguments_(m).forEach((a) => venuDuDehors(a));
      for (const symbole of proprietes(m)) {
        if (!declareIci(symbole) || !lu(symbole.name)) continue;
        noter(symbole, [VALEUR]);
        venuDuDehors(types.getTypeOfSymbol(symbole));
      }
    }
  }

  const relies = new Set();
  /** Une valeur de type `de` sert là où `vers` est attendu : ses propriétés renseignent les champs de `vers`. */
  function relier(de, vers) {
    if (de === vers) return;
    const cle = `${origine}:${String(de.id)}:${String(vers.id)}`;
    if (relies.has(cle)) return;
    relies.add(cle);
    if (inconnu(de)) {
      if (!inconnu(vers)) venuDuDehors(vers);
      return;
    }
    const departs = membres(de);
    const arrivees = membres(vers);
    if (departs.length > 1 || arrivees.length > 1) {
      for (const a of arrivees) for (const d of departs) if (a !== d && (arrivees.length === 1 || types.isTypeAssignableTo(d, a))) relier(d, a);
      return;
    }
    if (enveloppe(de) && enveloppe(vers)) {
      const [args, attendus] = [arguments_(de), arguments_(vers)];
      args.forEach((a, i) => {
        const attendu = attendus[i] ?? attendus.at(-1);
        if (attendu !== undefined) relier(a, attendu);
      });
      return;
    }
    const [appel] = de.getCallSignatures();
    const [attendu] = vers.getCallSignatures();
    if (appel !== undefined && attendu !== undefined) {
      relier(appel.getReturnType(), attendu.getReturnType());
      appel.getParameters().forEach((p, i) => {
        const recu = attendu.getParameters()[i];
        if (recu !== undefined) relier(types.getTypeOfSymbol(recu), types.getTypeOfSymbol(p));
      });
      return;
    }
    const [parCle, attenduParCle] = [de, vers].map((type) => types.getIndexTypeOfType(type, ts.IndexKind.String));
    if (parCle !== undefined && attenduParCle !== undefined) relier(parCle, attenduParCle);
    for (const cible of proprietes(vers)) {
      if (!declareIci(cible)) continue;
      const source = types.getPropertyOfType(de, cible.name);
      if (source === undefined || source === cible) continue;
      noter(cible, sourcesDuSymbole(source));
      relier(types.getTypeOfSymbol(source), types.getTypeOfSymbol(cible));
    }
  }

  /** Une requête écrite sur place ne renseigne que les colonnes qu'elle nomme ; ailleurs, rien ne permet d'en juger. */
  function colonnesLues(requete) {
    if (requete === undefined || !(ts.isStringLiteralLike(requete) || ts.isTemplateExpression(requete))) return undefined;
    const debut = ts.isTemplateExpression(requete) ? requete.head.text : requete.text;
    if (!/^\s*SELECT\b/iu.test(debut)) return undefined;
    const texte = ts.isTemplateExpression(requete) ? [debut, ...requete.templateSpans.map((s) => s.literal.text)].join(" ") : debut;
    // Liste de colonnes composée, ou tout : la requête peut tout lire.
    if ((ts.isTemplateExpression(requete) && !/\bFROM\b/iu.test(debut)) || /\*(?!\s*\))/u.test(texte)) return undefined;
    return (nom) => new RegExp(`\\b${nom}\\b`, "u").test(texte);
  }

  /** `getAll<Ligne>(…)`, `listen<Annonce>(…)` : le type est annoncé par l'appelant et la valeur vient du dehors. */
  function typeAnnonce(appel) {
    if (appel.typeArguments === undefined) return;
    const declaration = types.getResolvedSignature(appel)?.getDeclaration();
    if (declaration?.typeParameters === undefined) return;
    const module = declaration.getSourceFile().fileName;
    if (/\/@types\/react\//.test(module)) return;
    declaration.typeParameters.forEach((parametre, i) => {
      const cite = (noeud) => {
        let trouve = false;
        visiter(noeud, (n) => {
          if (ts.isIdentifier(n) && n.text === parametre.name.text) trouve = true;
        });
        return trouve;
      };
      const annonce = appel.typeArguments[i];
      if (annonce !== undefined && (module.includes("/@tauri-apps/") || !declaration.parameters.some(cite))) venuDuDehors(types.getTypeFromTypeNode(annonce), colonnesLues(appel.arguments[0]));
    });
  }

  /** Nom d'une propriété ; une clé calculée (`[cle]: …`) vaut chacun des textes que son type permet. */
  const nomsDe = (nom) =>
    ts.isComputedPropertyName(nom)
      ? membres(types.getTypeAtLocation(nom.expression)).filter((m) => m.isStringLiteral()).map((m) => m.value)
      : [nom.text];

  function lire(noeud) {
    if (ts.isJsxAttributes(noeud)) {
      const attendu = proprietesDuComposant(projet, noeud.parent);
      if (attendu !== undefined && origine === "production") recevoir(attendu);
      if (attendu === undefined) return;
      for (const attribut of noeud.properties) {
        if (ts.isJsxSpreadAttribute(attribut)) relier(types.getTypeAtLocation(attribut.expression), attendu);
        else {
          const valeur = expressionDe(attribut);
          for (const s of propriete(attendu, attribut.name.getText())) {
            noter(s, valeur === undefined ? [VALEUR] : sources(valeur));
            if (valeur !== undefined && !LITTERAUX.has(valeur.kind)) relier(types.getTypeAtLocation(valeur), types.getTypeOfSymbol(s));
          }
        }
      }
      const element = noeud.parent.parent;
      if (ts.isJsxElement(element) && element.children.length > 0) propriete(attendu, "children").forEach((s) => noter(s, [VALEUR]));
      return;
    }
    if (ts.isObjectLiteralExpression(noeud)) {
      const attendu = types.getContextualType(noeud);
      if (attendu === undefined) return;
      for (const p of noeud.properties) {
        if (ts.isSpreadAssignment(p)) relier(types.getTypeAtLocation(p.expression), attendu);
        else {
          const vaut = ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) ? sourcesDeDeclaration(p, new Set()) : [VALEUR];
          for (const nom of nomsDe(p.name)) propriete(attendu, nom).forEach((s) => noter(s, vaut));
        }
      }
      return;
    }
    if (ts.isAsExpression(noeud) && !ts.isConstTypeReference(noeud.type)) {
      const [de, vers] = [types.getTypeAtLocation(noeud.expression), types.getTypeFromTypeNode(noeud.type)];
      relier(de, vers);
      if (!enveloppe(vers)) arguments_(vers).forEach((a) => venuDuDehors(a));
      // Champ affirmé que la valeur de départ ne connaît pas : lu dans une donnée du dehors.
      for (const s of membres(vers).flatMap(proprietes)) if (declareIci(s) && types.getPropertyOfType(de, s.name) === undefined) noter(s, [VALEUR]);
    }
    if (ts.isTypePredicateNode(noeud) && noeud.type !== undefined && ts.isFunctionLike(noeud.parent)) {
      const teste = noeud.parent.parameters.find((p) => p.name.getText() === noeud.parameterName.getText());
      if (teste !== undefined && inconnu(types.getTypeAtLocation(teste))) venuDuDehors(types.getTypeFromTypeNode(noeud.type));
    }
    if (ts.isBinaryExpression(noeud) && noeud.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(noeud.left)) {
      noter(types.getSymbolAtLocation(noeud.left), sources(noeud.right));
    }
    if (ts.isCallExpression(noeud)) typeAnnonce(noeud);
    if (ts.isExpression(noeud) && !LITTERAUX.has(noeud.kind) && !placeJsx(noeud)) {
      const attendu = types.getContextualType(noeud);
      if (attendu !== undefined) relier(types.getTypeAtLocation(noeud), attendu);
    }
  }

  for (const fichier of fichiers) {
    origine = projet.deLaGalerie(fichier) ? "galerie" : "production";
    visiter(fichier, lire);
  }

  /** Un champ est renseigné s'il reçoit une valeur, ou la copie d'un champ renseigné. */
  function gagner(lireSources) {
    const renseignes = new Set();
    let avance = true;
    while (avance) {
      avance = false;
      for (const champ of champs.values()) {
        if (renseignes.has(champ.noeud)) continue;
        if ([...lireSources(champ)].some((s) => s === VALEUR || renseignes.has(s))) {
          renseignes.add(champ.noeud);
          avance = true;
        }
      }
    }
    return renseignes;
  }
  const production = gagner((c) => c.production);
  const partout = gagner((c) => [...c.production, ...c.galerie]);
  return [...champs.values()].map(({ noeud, nom }) => ({
    noeud,
    nom,
    porteur: porteur(noeud),
    affiche: recus.has(noeud) || noeud.getSourceFile().fileName.endsWith(".tsx"),
    production: production.has(noeud),
    galerie: partout.has(noeud) && !production.has(noeud),
  }));
}
