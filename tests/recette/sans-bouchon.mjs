#!/usr/bin/env node
/**
 * Garde-fou « sans bouchon » (J8, lot correctif Factur-X) : le code de production ne contient ni marque
 * d'inachèvement, ni valeur d'amorçage qui tienne lieu de donnée lue. Il échoue si un fichier de production contient :
 *   - `todo!()` ou `unimplemented!()` ;
 *   - les mots « stub », « TODO », « FIXME », « bouchon », « fictif », « fictive » (commentaires compris) ;
 *   - un littéral de chaîne qui a la forme d'un n° de TVA français, d'un SIREN, d'un SIRET ou d'un IBAN ;
 *   - (code TypeScript et JavaScript) un taux horaire numérique en dur : un identifiant qui contient « taux » (hors TVA)
 *     affecté d'un nombre, par `:`, `=`, `??`, `||` ou `useState(…)`. Le poste n'invente aucun taux : il lit celui du cabinet
 *     ou celui de la saisie (`apps/poste/src/facturation/tauxHoraire.ts`) ;
 *   - un taux de TVA numérique en dur (20 % / 2 000 points de base) : `taux_tva_bp` / `TAUX_TVA…` affecté de `2000` ou `2_000`,
 *     ou `tauxTva` affecté de `20`. Le taux vient de l'identité du cabinet (`identite_cabinet.taux_tva_bp`) ;
 *   - (code TypeScript et JavaScript) un calcul de « la date du jour » hors du module `apps/poste/src/lib/jourParis.ts` :
 *     `getFullYear`, `getMonth`, `getDate`, `getDay`, `getHours`, `getMinutes`, `toLocaleDateString`, `toLocaleTimeString`,
 *     ou `toISOString()` coupé par `slice`, `substring`, `substr` ou `split` (c'est le jour UTC, pas celui de Paris).
 *     Le module `jourParis.ts` n'en a pas besoin (il lit l'heure à Paris par `Intl`) : aucune exception n'est déclarée.
 *     Les lectures `getUTC…` (calcul sur le calendrier civil) ne sont pas visées. Les lignes de commentaire ne sont pas lues.
 *
 * Périmètre : fichiers de code (.rs, .ts, .tsx, .js, .mjs, .sql, .typ, .sh) et de configuration (.yaml, .yml, .toml) sous apps/, crates/, instance/, xtask/ et
 * scripts/. Hors périmètre, sans exception de motif :
 *   - tout fichier de test : dossiers `tests/` ou `__tests__/`, fichiers `*.test.*` et `*.spec.*`, et en Rust le bloc
 *     qui suit `#[cfg(test)]` (module de tests, délimité par accolades, pas « jusqu'à la fin du fichier ») ;
 *   - sorties de construction et dépendances : node_modules, target, dist*, .git, .worktrees (copies de travail).
 *
 * Exclusions déclarées (le motif ne s'affaiblit pas : seuls ces chemins, listés un à un, sont écartés) :
 *   - `instance/demo/` : données de démonstration chargées par `cargo xtask demo` (jamais par une migration) ;
 *   - `instance/simulateur-pa/` : simulateur de la plateforme agréée, fictif par nature (cahier § 3.7) ;
 *   - `apps/poste/src-tauri/patches/` : code tiers rapiécé, hors de notre code ;
 *   - les fichiers de données de démonstration de la galerie du poste (jeux de la maquette, captures), listés dans
 *     GALERIE : ils ne servent qu'à la galerie et aux captures, jamais au chemin de production.
 * Aucun référentiel de codes ne porte aujourd'hui de littéral de ces formes : s'il en apparaît un, il se déclare ici
 * avec sa justification, après décision de l'architecte.
 *
 * Les fichiers de GALERIE ne sont pas contrôlés, mais aucun fichier de production ne peut en dépendre : le script échoue
 * si un fichier de production (hors tests, hors GALERIE) importe un fichier de GALERIE, par `import`, `export … from`,
 * `import()` ou `require()` (spécificateurs relatifs ou `@/`). Seuls les `import()` listés un à un dans
 * IMPORTS_DYNAMIQUES_AUTORISES échappent à la règle : la galerie chargée à la demande en développement, dont l'absence du
 * bundle distribué est prouvée par `galerie-absente.mjs`. L'identifiant du cabinet, par exemple, ne vient jamais d'une
 * constante de démonstration (voir `apps/poste/src/lib/session/cabinetCourant.ts`).
 *
 * Essai négatif : avant de contrôler le dépôt, le script contrôle un arbre factice qui contient chaque défaut et chaque
 * cas toléré, et exige de les voir ou de ne pas les voir.
 *
 * Usage : node tests/recette/sans-bouchon.mjs
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";

const racine = join(dirname(fileURLToPath(import.meta.url)), "../..");

const RACINES = ["apps", "crates", "instance", "xtask", "scripts"];
const EXTENSIONS = new Set([".rs", ".ts", ".tsx", ".js", ".mjs", ".sql", ".typ", ".sh", ".yaml", ".yml", ".toml"]);
const DOSSIERS_IGNORES = new Set(["node_modules", "target", ".git", ".worktrees"]);

const EXCLUSIONS = [
  "instance/demo/",
  "instance/simulateur-pa/",
  "apps/poste/src-tauri/patches/",
];
/** Données de démonstration de la galerie du poste : fichiers listés un à un. */
const GALERIE = [
  "apps/poste/src/contacts/jeuGalerie.ts",
  "apps/poste/src/coque/chrono/donneesDemo.ts",
  "apps/poste/src/screens/GalerieDemo.tsx",
  "apps/poste/src/screens/journeeDemo.ts",
  "apps/poste/src/sync/demoCabinet.ts",
];
/** `import()` d'un fichier de GALERIE toléré depuis un fichier de production : [importeur, fichier de GALERIE]. */
const IMPORTS_DYNAMIQUES_AUTORISES = [
  ["apps/poste/src/main.tsx", "apps/poste/src/screens/GalerieDemo.tsx"],
  ["apps/poste/src/coque/CoqueApp.tsx", "apps/poste/src/screens/GalerieDemo.tsx"],
];
const EXTENSIONS_IMPORT = new Set([".ts", ".tsx", ".js", ".mjs"]);
const SUFFIXES_RESOLUTION = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"];
/** Racine de l'alias `@/` (tsconfig et vite du poste). */
const RACINE_ALIAS = "apps/poste/src/";

const MOTS = [
  [/\btodo!\s*[([{]/, "todo!()"],
  [/\bunimplemented!\s*[([{]/, "unimplemented!()"],
  [/\bstub/i, "mot « stub »"],
  [/\bTODO\b/, "mot « TODO »"],
  [/\bFIXME\b/, "mot « FIXME »"],
  [/bouchon/i, "mot « bouchon »"],
  [/fictif|fictive/i, "mot « fictif » ou « fictive »"],
];

/** Formes de littéraux interdits, cherchées dans le contenu des chaînes. */
const LITTERAUX = [
  [/(?<![\w.-])FR[0-9A-Z]{2}[ ]?\d{9}(?![\w.-])/, "littéral de la forme d'un n° de TVA français"],
  [/(?<![\w.-])\d{3}[ ]?\d{3}[ ]?\d{3}[ ]?\d{5}(?![\w.-])/, "littéral de la forme d'un SIRET"],
  [/(?<![\w.-])\d{3}[ ]?\d{3}[ ]?\d{3}(?![\w.-])/, "littéral de la forme d'un SIREN"],
  [/(?<![\w.-])[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,3})?(?![\w.-])/, "littéral de la forme d'un IBAN"],
];

/** Règles propres au code TypeScript et JavaScript. */
const EXTENSIONS_TS_JS = new Set([".ts", ".tsx", ".js", ".mjs"]);
const REGLES_TS_JS = [
  [/\b(?!\w*tva)\w*taux\w*\s*[:=]\s*-?\d/i, "taux horaire numérique en dur"],
  [/\b(?!\w*tva)\w*taux\w*\s*(?:\?\?|\|\|)\s*-?\d/i, "taux horaire de repli numérique en dur"],
  [/\b(?!\w*tva)\w*taux\w*[^;\n]*=\s*useState(?:<[^>]*>)?\(\s*-?\d/i, "taux horaire numérique en dur dans un état"],
  [/\btaux_tva(?:_bp)?\s*[:=]\s*2_?000\b/i, "taux de TVA numérique en dur (20 %)"],
  [/\bTAUX_TVA\w*\s*[:=]\s*2_?000\b/, "taux de TVA numérique en dur (20 %)"],
  [/\btauxTva\b\s*[:=]\s*20\b/, "taux de TVA numérique en dur (20 %)"],
  [
    /\.(?:getFullYear|getMonth|getDate|getDay|getHours|getMinutes|toLocaleDateString|toLocaleTimeString)\(/,
    "date du jour calculée hors de jourParis.ts",
  ],
  [/toISOString\(\)\s*\.\s*(?:slice|substring|substr|split)\(/, "jour UTC pris sur toISOString() : utiliser jourParis.ts"],
];

/** Règles sur tout fichier de production (Rust compris), commentaires blanchis ligne à ligne. */
const REGLES_TOUTES = [
  [/\btaux_tva_bp\s*[:=]\s*2_?000\b/, "taux de TVA numérique en dur (20 %)"],
];

/** Règles TypeScript et JavaScript sur le texte entier (un appel peut s'écrire sur plusieurs lignes), commentaires blanchis. */
function reglesTsJs(rel, texte) {
  const trouves = [];
  const sansCommentaires = texte
    .split("\n")
    .map((l) => (/^\s*(\/\/|\/\*|\*)/.test(l) ? "" : l))
    .join("\n");
  for (const [motif, nom] of REGLES_TS_JS) {
    const re = new RegExp(motif.source, `${motif.flags}g`);
    let m;
    while ((m = re.exec(sansCommentaires)) !== null) {
      const ligne = sansCommentaires.slice(0, m.index).split("\n").length;
      trouves.push(`${rel}:${ligne} ${nom} — ${m[0].replace(/\s+/g, " ").slice(0, 80)}`);
    }
  }
  return trouves;
}

function estTest(chemin) {
  return (
    /(^|\/)(tests?|__tests__)\//.test(chemin) ||
    /\.(test|spec)\.[a-z]+$/.test(chemin)
  );
}

/** Avance d'un littéral de chaîne, de caractère ou d'un commentaire Rust ; renvoie l'indice suivant ou -1. */
function sauter(texte, i) {
  const c = texte[i];
  if (c === "/" && texte[i + 1] === "/") {
    const fin = texte.indexOf("\n", i);
    return fin < 0 ? texte.length : fin;
  }
  if (c === "/" && texte[i + 1] === "*") {
    const fin = texte.indexOf("*/", i + 2);
    return fin < 0 ? texte.length : fin + 2;
  }
  const brute = /^(?:b?r)(#*)"/.exec(texte.slice(i, i + 12));
  if (brute) {
    const fermeture = `"${brute[1]}`;
    const fin = texte.indexOf(fermeture, i + brute[0].length);
    return fin < 0 ? texte.length : fin + fermeture.length;
  }
  if (c === '"') {
    let j = i + 1;
    while (j < texte.length && texte[j] !== '"') j += texte[j] === "\\" ? 2 : 1;
    return j + 1;
  }
  if (c === "'") {
    // Caractère (`'{'`, `'\n'`) et non durée de vie (`'a`).
    const m = /^'(?:\\.[^']*|[^\\'])'/.exec(texte.slice(i, i + 12));
    if (m) return i + m[0].length;
  }
  return -1;
}

/** Retire de la source Rust les items précédés de `#[cfg(test)]` (bloc entre accolades, ou item terminé par `;`). */
export function retirerBlocsDeTest(texte) {
  const motif = /^[ \t]*#\[cfg\(test\)\][ \t]*\r?\n/gm;
  let resultat = "";
  let depart = 0;
  let m;
  while ((m = motif.exec(texte)) !== null) {
    if (m.index < depart) continue;
    let i = m.index + m[0].length;
    let fin = -1;
    while (i < texte.length) {
      const saut = sauter(texte, i);
      if (saut >= 0) {
        i = saut;
        continue;
      }
      if (texte[i] === ";") {
        fin = i + 1;
        break;
      }
      if (texte[i] === "{") {
        let profondeur = 0;
        while (i < texte.length) {
          const s = sauter(texte, i);
          if (s >= 0) {
            i = s;
            continue;
          }
          if (texte[i] === "{") profondeur += 1;
          if (texte[i] === "}") {
            profondeur -= 1;
            if (profondeur === 0) break;
          }
          i += 1;
        }
        fin = i + 1;
        break;
      }
      i += 1;
    }
    if (fin < 0) throw new Error("bloc `#[cfg(test)]` non délimité");
    // Les lignes retirées sont remplacées par des lignes vides : les numéros de ligne restent ceux du fichier.
    resultat += texte.slice(depart, m.index) + texte.slice(m.index, fin).replace(/[^\n]/g, "");
    depart = fin;
    motif.lastIndex = fin;
  }
  return resultat + texte.slice(depart);
}

/** Chaînes d'un texte de code (contenu seulement), avec leur ligne. */
function litteraux(texte) {
  const trouves = [];
  const re = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`|r#+"([\s\S]*?)"#+/g;
  let m;
  while ((m = re.exec(texte)) !== null) {
    const contenu = m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
    const ligne = texte.slice(0, m.index).split("\n").length;
    trouves.push({ contenu, ligne });
  }
  return trouves;
}

/** Spécificateurs d'import d'un fichier TypeScript ou JavaScript, avec leur ligne et leur nature (statique ou dynamique). */
function imports(source) {
  // Lignes entièrement en commentaire (`//`, `/*`, ` * `) écartées ; les numéros de ligne restent ceux du fichier.
  const texte = source
    .split("\n")
    .map((l) => (/^\s*(\/\/|\/\*|\*)/.test(l) ? "" : l))
    .join("\n");
  const trouves = [];
  const motifs = [
    [/\b(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\sfrom\s*)?["']([^"']+)["']/g, false],
    [/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, true],
    [/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g, false],
  ];
  for (const [motif, dynamique] of motifs) {
    let m;
    while ((m = motif.exec(texte)) !== null) {
      trouves.push({ specifieur: m[1], dynamique, ligne: texte.slice(0, m.index).split("\n").length });
    }
  }
  return trouves;
}

/** Fichier de GALERIE désigné par un spécificateur relatif ou `@/`, ou `null`. */
function fichierGalerieVise(depuis, specifieur, galerie) {
  let chemin;
  if (specifieur.startsWith("@/")) chemin = RACINE_ALIAS + specifieur.slice(2);
  else if (specifieur.startsWith(".")) chemin = posix.normalize(posix.join(posix.dirname(depuis), specifieur));
  else return null;
  return SUFFIXES_RESOLUTION.map((s) => chemin + s).find((c) => galerie.includes(c)) ?? null;
}

function* fichiers(base, dossier) {
  for (const nom of readdirSync(dossier)) {
    if (DOSSIERS_IGNORES.has(nom) || nom.startsWith("dist")) continue;
    const chemin = join(dossier, nom);
    const rel = relative(base, chemin).replace(/\\/g, "/");
    if (statSync(chemin).isDirectory()) {
      yield* fichiers(base, chemin);
    } else if (EXTENSIONS.has(nom.slice(nom.lastIndexOf(".")))) {
      yield { chemin, rel };
    }
  }
}

/** Contrôle un arbre ; renvoie la liste des défauts « fichier:ligne motif ». */
export function controler(
  base,
  exclusions = EXCLUSIONS,
  galerie = GALERIE,
  dynamiquesAutorises = IMPORTS_DYNAMIQUES_AUTORISES,
) {
  const defauts = [];
  for (const dossierRacine of RACINES) {
    let existe = true;
    try {
      statSync(join(base, dossierRacine));
    } catch {
      existe = false;
    }
    if (!existe) continue;
    for (const { chemin, rel } of fichiers(base, join(base, dossierRacine))) {
      if (estTest(rel) || galerie.includes(rel) || exclusions.some((e) => rel.startsWith(e))) continue;
      let texte = readFileSync(chemin, "utf8");
      if (rel.endsWith(".rs")) texte = retirerBlocsDeTest(texte);
      if (EXTENSIONS_IMPORT.has(rel.slice(rel.lastIndexOf(".")))) {
        for (const { specifieur, dynamique, ligne } of imports(texte)) {
          const vise = fichierGalerieVise(rel, specifieur, galerie);
          if (vise === null) continue;
          if (dynamique && dynamiquesAutorises.some(([de, vers]) => de === rel && vers === vise)) continue;
          defauts.push(`${rel}:${ligne} import d'un fichier de GALERIE depuis la production — ${specifieur}`);
        }
      }
      texte.split("\n").forEach((ligne, k) => {
        for (const [motif, nom] of MOTS) {
          if (motif.test(ligne)) defauts.push(`${rel}:${k + 1} ${nom} — ${ligne.trim().slice(0, 100)}`);
        }
      });
      if (EXTENSIONS_TS_JS.has(rel.slice(rel.lastIndexOf(".")))) defauts.push(...reglesTsJs(rel, texte));
      const sansCommentaires = texte
        .split("\n")
        .map((l) => (/^\s*(\/\/|\/\*|\*|#|--)/.test(l) ? "" : l))
        .join("\n");
      for (const [motif, nom] of REGLES_TOUTES) {
        const re = new RegExp(motif.source, `${motif.flags}g`);
        let m;
        while ((m = re.exec(sansCommentaires)) !== null) {
          const ligne = sansCommentaires.slice(0, m.index).split("\n").length;
          defauts.push(`${rel}:${ligne} ${nom} — ${m[0].replace(/\s+/g, " ").slice(0, 80)}`);
        }
      }
      for (const { contenu, ligne } of litteraux(texte)) {
        for (const [motif, nom] of LITTERAUX) {
          if (motif.test(contenu)) {
            defauts.push(`${rel}:${ligne} ${nom} — ${contenu.slice(0, 40)}`);
            break;
          }
        }
      }
    }
  }
  return defauts;
}

/** Arbre factice : chaque défaut doit être vu, chaque cas toléré ne doit pas l'être. */
function essaiNegatif() {
  const base = mkdtempSync(join(tmpdir(), "legalos-sans-bouchon-"));
  const ecrire = (rel, texte) => {
    const chemin = join(base, rel);
    mkdirSync(dirname(chemin), { recursive: true });
    writeFileSync(chemin, texte, "utf8");
  };
  try {
    const defauts = {
      "crates/x/src/todo.rs": "pub fn a() { todo!() }\n",
      "crates/x/src/inachevee.rs": "pub fn a() { unimplemented!(\"plus tard\") }\n",
      "crates/x/src/mot_stub.rs": "// version stub de l'envoi\npub fn a() {}\n",
      "crates/x/src/mot_todo.rs": "// TODO brancher la base\npub fn a() {}\n",
      "crates/x/src/mot_fixme.rs": "// FIXME arrondi\npub fn a() {}\n",
      "crates/x/src/mot_bouchon.rs": "// bouchon de la plateforme\npub fn a() {}\n",
      "crates/x/src/mot_fictif.rs": "pub const NOM: &str = \"Cabinet fictif\";\n",
      "crates/x/src/mot_fictive.rs": "/// Valeur fictive\npub fn a() {}\n",
      "apps/poste/src/ecran.tsx": "export const x = 'Client fictif';\n",
      "crates/x/src/tva.rs": "pub const TVA: &str = \"FR32123456789\";\n",
      "crates/x/src/tva_espace.rs": "pub const TVA: &str = \"FR 32 123456789\";\n",
      "crates/x/src/siren.rs": "pub const SIREN: &str = \"123456789\";\n",
      "crates/x/src/siren_espaces.ts": "export const SIREN = '123 456 789';\n",
      "crates/x/src/siret.rs": "pub const SIRET: &str = \"12345678901234\";\n",
      "crates/x/src/iban.rs": "pub const IBAN: &str = \"FR7630006000011234567890189\";\n",
      "crates/x/src/iban_espaces.rs": "pub const IBAN: &str = \"FR76 3000 6000 0112 3456 7890 189\";\n",
      "crates/x/src/litteral_brut.rs": "pub const X: &str = r#\"<id>FR32123456789</id>\"#;\n",
      "instance/x/regles.yaml": "iban: \"FR7630006000011234567890189\"\n",
      "instance/x/mot.yml": "# stub de la plateforme\nchamp: 1\n",
      "crates/x/config.toml": "siren = \"123456789\"\n",
      "crates/x/src/apres_tests.rs":
        "#[cfg(test)]\nmod tests {\n    fn a() { let _ = \"{\"; }\n}\n\npub fn production() { todo!() }\n",
      // Import d'un fichier de GALERIE depuis la production, sous toutes ses formes.
      "apps/poste/src/ecran_alias.tsx": "import { DEMO_CABINET_ID } from \"@/sync/demoCabinet\";\nexport const x = DEMO_CABINET_ID;\n",
      "apps/poste/src/sync/relatif.ts": "import { DEMO_CABINET_ID } from \"./demoCabinet.ts\";\nexport const x = DEMO_CABINET_ID;\n",
      "apps/poste/src/lib/remonte.ts": "import { DEMO_CABINET_ID } from \"../sync/demoCabinet\";\nexport const x = DEMO_CABINET_ID;\n",
      "apps/poste/src/sync/reexport.ts": "export { DEMO_CABINET_ID } from \"./demoCabinet\";\n",
      "apps/poste/src/sync/multiligne.ts": "import {\n  DEMO_CABINET_ID,\n  type Autre,\n} from '@/sync/demoCabinet';\nexport const x = DEMO_CABINET_ID;\n",
      "apps/poste/src/sync/effet.ts": "import \"@/sync/demoCabinet\";\n",
      "apps/poste/src/sync/dynamique.ts": "export const charger = () => import(\"@/sync/demoCabinet\");\n",
      "apps/poste/src/screens/Autre.tsx": "export const g = () => import(\"@/screens/GalerieDemo\");\n",
      "apps/poste/src/sync/commonjs.js": "const { DEMO_CABINET_ID } = require(\"./demoCabinet.ts\");\n",
      "apps/poste/src/coque/Statique.tsx": "import { GalerieDemo } from \"@/screens/GalerieDemo\";\nexport const g = GalerieDemo;\n",
      "apps/poste/src/coque/chrono/Chrono.tsx": "import { CHRONO_DEMO } from \"./donneesDemo\";\nexport const c = CHRONO_DEMO;\n",
      // Taux horaire numérique en dur, sous toutes ses formes.
      "apps/poste/src/facturation/taux_const.ts": "export const TAUX_PAR_DEFAUT_CENTIMES = 6_000;\n",
      "apps/poste/src/facturation/taux_objet.tsx": "export const apercu = { minutes: null, taux: 6000 };\n",
      "apps/poste/src/facturation/taux_etat.tsx": "const [tauxSuggere, setTauxSuggere] = useState(6_000);\n",
      "apps/poste/src/facturation/taux_etat_type.tsx": "const [tauxSuggere, setTauxSuggere] = useState<number>(6_000);\n",
      "apps/poste/src/facturation/taux_repli.ts": "export const t = (tauxCabinet: number | null) => tauxCabinet ?? 6000;\n",
      "apps/poste/src/facturation/taux_repli_ou.ts": "export const t = (tauxCabinet: number) => tauxCabinet || 6000;\n",
      "apps/poste/src/facturation/taux_local.ts": "export function f() {\n  const taux = 6_000;\n  return taux;\n}\n",
      "apps/poste/src/facturation/taux_champ.ts": "export const x = { tauxCentimesHeure: 9000 };\n",
      // Taux de TVA 20 % / 2 000 en dur (poste et Rust).
      "apps/poste/src/facturation/taux_tva.ts":
        "export const x = { taux_tva_bp: 2000, tauxTva: 20 };\nexport const TAUX_TVA_NORMAL_BP = 2000;\n",
      "crates/x/src/taux_tva.rs": "pub const X: i32 = { let taux_tva_bp = 2_000; taux_tva_bp };\n",
      // Date du jour calculée hors de jourParis.ts.
      "apps/poste/src/screens/jour_utc.tsx": "export const a = new Date().toISOString().slice(0, 10);\n",
      "apps/poste/src/screens/jour_utc_split.ts": "export const a = new Date().toISOString().split('T')[0];\n",
      "apps/poste/src/screens/jour_utc_lignes.ts": "export const a = d\n  .toISOString()\n  .slice(0, 10);\n",
      "apps/poste/src/screens/jour_local.tsx":
        "export function a(d: Date) {\n  return String(d.getFullYear()) + String(d.getMonth()) + String(d.getDate());\n}\n",
      "apps/poste/src/screens/heure_locale.ts": "export const m = (d: Date) => d.getHours() * 60 + d.getMinutes();\n",
      "apps/poste/src/screens/jour_semaine.ts": "export const j = (d: Date) => d.getDay();\n",
      "apps/poste/src/screens/jour_locale.ts": "export const j = (d: Date) => d.toLocaleDateString('fr-FR');\n",
      "apps/poste/src/lib/jourParisBis.ts": "export const a = new Date().getDate();\n",
      "scripts/jour.mjs": "export const a = new Date().toISOString().slice(0, 10);\n",
    };
    const toleres = {
      "crates/x/src/tests_en_fin.rs":
        "pub fn a() {}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn b() { let _ = \"FR32123456789\"; todo!(); }\n}\n",
      "crates/x/src/tests_avec_accolades.rs":
        "pub fn a() {}\n#[cfg(test)]\nmod tests {\n    fn b() { let _ = r#\"{ \"stub\": } \"#; let _ = '}'; }\n    fn c() { let _ = \"fictif\"; }\n}\n",
      "crates/x/tests/integration.rs": "const TVA: &str = \"FR32123456789\"; // fictif\n",
      "apps/poste/src/ecran.test.ts": "const x = 'Client fictif'; // TODO\n",
      "apps/poste/src/__tests__/a.tsx": "const x = 'stub';\n",
      "instance/demo/seed.sql": "INSERT INTO cabinets VALUES ('Cabinet fictif', 'FR32123456789');\n",
      "instance/simulateur-pa/serveur.mjs": "// Données fictives\nconst iban = 'FR7630006000011234567890189';\n",
      "apps/poste/src/sync/demoCabinet.ts": "/** Cabinet fictif */\n",
      // La galerie se sert de ses propres fichiers ; les tests peuvent les importer ; la galerie chargée à la demande
      // en développement est déclarée ; un import sans rapport avec la galerie passe.
      "apps/poste/src/screens/GalerieDemo.tsx": "import { DEMO_CABINET_ID } from \"@/sync/demoCabinet\";\nexport const x = DEMO_CABINET_ID;\n",
      "apps/poste/src/sync/cabinet.test.ts": "import { DEMO_CABINET_ID } from \"./demoCabinet.ts\";\nexport const x = DEMO_CABINET_ID;\n",
      "apps/poste/src/main.tsx": "export const monter = async () => (await import(\"@/screens/GalerieDemo\")).GalerieDemo;\n",
      "apps/poste/src/coque/CoqueApp.tsx": "export const G = () => import(\"@/screens/GalerieDemo\").then((m) => m.GalerieDemo);\n",
      "apps/poste/src/sync/cabinetCourant.ts": "import { resoudre } from \"@/lib/session/cabinetCourant\";\nimport { autre } from \"./demoCabinetBis\";\nexport const x = [resoudre, autre];\n",
      "apps/poste/src/sync/commentaire.ts": "// import { DEMO_CABINET_ID } from \"@/sync/demoCabinet\" : interdit en production\nexport const x = 1;\n",
      // Types, commentaires, tests, calendrier civil en UTC et horodatages entiers : aucun taux ni jour du jour.
      "apps/poste/src/facturation/taux_type.ts":
        "export type T = { tauxCentimesHeure: number };\nexport const f = (taux: number | null) => taux ?? null;\nexport const g = async () => { const taux = await lire(); return taux; };\n",
      "apps/poste/src/facturation/taux_commentaire.ts":
        "// taux: 6000 est interdit en dur\n/**\n * taux = 6_000\n * taux_tva_bp: 2000\n */\nexport const x = 1;\n",
      "apps/poste/src/facturation/taux_essai.test.ts": "export const taux = 6_000;\nexport const taux_tva_bp = 2000;\n",
      "crates/x/src/taux_commentaire.rs": "// taux_tva_bp: 2000\npub fn a() -> i32 { 1 }\n",
      "crates/x/src/taux_test.rs":
        "pub fn a() {}\n#[cfg(test)]\nmod tests {\n    const TAUX: i32 = { let taux_tva_bp = 2_000; taux_tva_bp };\n}\n",
      "apps/poste/src/screens/jour_calendrier_utc.ts":
        "export const j = (d: Date) => [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()];\nexport const m = (d: Date) => d.getTime();\n",
      "apps/poste/src/screens/jour_commentaire.ts":
        "// ne jamais appeler getFullYear() ni toISOString().slice(0, 10) ici\nexport const x = 1;\n",
      "apps/poste/src/screens/jour_essai.test.ts": "export const a = new Date().toISOString().slice(0, 10) + new Date().getDate();\n",
      "apps/poste/src/screens/horodatage.ts": "export const creeLe = new Date().toISOString();\nexport const t = Date.now();\n",
      "crates/x/src/propre.rs":
        "pub fn a() -> i64 { 123_456_789 + 1234567890 }\n// numéro 12345 et FR plus tard\npub const UUID: &str = \"0195f5a0-1234-7000-8000-000000000001\";\n",
      "crates/x/src/duree_de_vie.rs":
        "pub fn a<'a>(x: &'a str) -> &'a str { x }\n#[cfg(test)]\nmod tests { fn b() { let c = '{'; } }\n",
      "instance/demo/regles.yaml": "iban: \"FR7630006000011234567890189\"\n",
      "instance/x/propre.yaml": "colonnes: [id, cabinet_id]\nversion: \"0195f5a0-1234-7000-8000-000000000001\"\n",
      "node_modules/m/index.js": "// TODO\n",
      "crates/x/target/debug/a.rs": "todo!()\n",
      ".worktrees/branche/crates/x/src/lib.rs": "todo!()\n",
    };
    for (const [rel, texte] of Object.entries({ ...defauts, ...toleres })) ecrire(rel, texte);
    const vus = controler(base);
    const erreurs = [];
    for (const rel of Object.keys(defauts)) {
      if (!vus.some((v) => v.startsWith(`${rel}:`))) erreurs.push(`essai négatif : défaut non vu dans ${rel}`);
    }
    for (const rel of Object.keys(toleres)) {
      const vu = vus.filter((v) => v.startsWith(`${rel}:`));
      if (vu.length > 0) erreurs.push(`essai négatif : cas toléré signalé à tort — ${vu[0]}`);
    }
    const apres = vus.filter((v) => v.startsWith("crates/x/src/apres_tests.rs:"));
    if (!apres.some((v) => v.includes("todo!()"))) {
      erreurs.push("essai négatif : le code qui suit un module de tests n'est plus contrôlé");
    }
    return { erreurs, nbDefauts: Object.keys(defauts).length, nbToleres: Object.keys(toleres).length };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

const essai = essaiNegatif();
if (essai.erreurs.length > 0) {
  for (const e of essai.erreurs) console.error(`sans-bouchon: FAIL — ${e}`);
  process.exit(1);
}

const defauts = controler(racine);
if (defauts.length > 0) {
  for (const d of defauts) console.error(`sans-bouchon: FAIL — ${d}`);
  console.error(`sans-bouchon: ${defauts.length} défaut(s) dans le code de production`);
  process.exit(1);
}
console.log(
  `sans-bouchon: OK (code de production sans marque d'inachèvement ni valeur d'amorçage ; essai négatif : ${essai.nbDefauts} défauts vus, ${essai.nbToleres} cas tolérés)`,
);
