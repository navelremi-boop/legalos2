#!/usr/bin/env node
/**
 * Acceptation jalon Coque de l'app — jetons § 7.3, testid coque, absence de couleurs hors tokens.
 * Usage : node tests/recette/coque-app.mjs
 * Captures (optionnel, Playwright) : node tests/recette/coque-app.mjs --captures
 */
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const wantCaptures = process.argv.includes("--captures");

function fail(msg) {
  console.error(`coque-app: FAIL — ${msg}`);
  process.exit(1);
}

function ok(msg) {
  console.log(`coque-app: ${msg}`);
}

/**
 * Arrête Vite et ses descendants. `shell: true` lance cmd.exe puis pnpm puis node :
 * sous Windows, `child.kill()` ne tue que cmd.exe et laisse le port 1420 occupé.
 */
function arreterArbre(child) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill();
  }
}

const CHEMISES = [
  "kraft",
  "bleu-classeur",
  "vert-amande",
  "jaune-paille",
  "rose-buvard",
  "lilas",
  "vert-eau",
  "gris-perle",
];
const VALEURS = ["fond", "teinte", "texte", "accent"];

const tokens = readFileSync(join(root, "design/tokens.css"), "utf8");
if (!existsSync(join(root, "design/grain.svg"))) fail("design/grain.svg manquant");
if (!/--neutre:/u.test(tokens)) fail("--neutre absent");
if (!/--grain:/u.test(tokens)) fail("--grain absent");
if (!/--lumiere:/u.test(tokens)) fail("--lumiere absent");
if (!/--sur-chemise:/u.test(tokens)) fail("--sur-chemise absent");

for (const chemise of CHEMISES) {
  for (const valeur of VALEURS) {
    const re = new RegExp(
      `data-chemise="${chemise}"[\\s\\S]{0,400}--chemise-${valeur}:\\s*#`,
      "u",
    );
    if (!re.test(tokens)) {
      fail(`jeton --chemise-${valeur} manquant ou incomplet pour ${chemise}`);
    }
  }
}
ok("tokens § 7.3 (8 chemises × 4 valeurs, neutre, grain, lumière)");

const TESTIDS = [
  "barre-haut",
  "etiquette-dossier",
  "jauge-echeance",
  "feuille",
  "intercalaires",
  "barre-actions",
  "ecran-journee",
  "fond-neutre",
];

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, acc);
    else if (/\.(tsx|ts|css)$/u.test(name)) acc.push(path);
  }
  return acc;
}

const srcDir = join(root, "apps/poste/src");
const srcFiles = walk(srcDir);
const srcBlob = srcFiles.map((p) => readFileSync(p, "utf8")).join("\n");
for (const id of TESTIDS) {
  if (!srcBlob.includes(`data-testid="${id}"`)) {
    fail(`data-testid="${id}" absent du code source`);
  }
}
ok("data-testid coque présents");

const colorRe = /(?:\brgb\s*\(|\bhsl\s*\(|#[0-9a-fA-F]{3,8}\b)/g;
for (const path of srcFiles) {
  const rel = relative(root, path).replaceAll("\\", "/");
  let text = readFileSync(path, "utf8");
  text = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  colorRe.lastIndex = 0;
  const match = colorRe.exec(text);
  if (match) {
    fail(`couleur en dur dans ${rel} : ${match[0]}`);
  }
}
ok("aucune couleur en dur dans apps/poste/src");

if (!srcBlob.includes("import.meta.env.DEV")) {
  fail("galerie DEV : import.meta.env.DEV absent");
}
if (!/GalerieDemo/u.test(srcBlob)) fail("GalerieDemo absente");
ok("galerie réservée au DEV");

if (!srcBlob.includes("libelleReferenceDossier")) {
  fail("référence dossier : libelleReferenceDossier absent");
}
if (!srcBlob.includes('REFERENCE_EN_ATTENTE = "Référence en attente"')) {
  fail("référence dossier : « Référence en attente » (cahier § 3.4) absent");
}
if (!/reference:\s*column\.text/u.test(srcBlob)) {
  fail("AppSchema : dossiers.reference absent");
}
ok("référence de dossier (§ 3.4) branchée");

if (/useState<OngletDossier\[\]>\(\(\) =>\s*DOSSIERS_DEMO/u.test(srcBlob)) {
  fail("onglets initialisés avec DOSSIERS_DEMO (dette Coque)");
}
if (!srcBlob.includes("instanceReachable")) {
  fail("sonde d'instance (instanceReachable) absente — navigator.onLine seul insuffisant");
}
ok("onglets sans démo ; sonde d'instance présente");

const rType = spawnSync("pnpm", ["--filter", "@legal-os/poste", "typecheck"], {
  cwd: root,
  stdio: "inherit",
  shell: true,
});
if (rType.status !== 0) fail(`typecheck exit ${rType.status ?? 1}`);

const rLint = spawnSync("pnpm", ["--filter", "@legal-os/poste", "lint"], {
  cwd: root,
  stdio: "inherit",
  shell: true,
});
if (rLint.status !== 0) fail(`lint exit ${rLint.status ?? 1}`);

ok("typecheck + lint OK");

if (wantCaptures) {
  await runCaptures();
} else {
  const capturesDir = join(root, "design/captures");
  mkdirSync(capturesDir, { recursive: true });
  const note = join(capturesDir, "README.md");
  if (!existsSync(note)) {
    writeFileSync(
      note,
      `# Captures coque

Lancer : \`node tests/recette/coque-app.mjs --captures\`

Ou manuellement : \`pnpm --filter @legal-os/poste dev\` puis ouvrir \`http://127.0.0.1:1420/?galerie=1\`
(jour / nuit × kraft / bleu-classeur / vert-amande + La journée).
`,
      "utf8",
    );
  }
  ok("captures : lancer avec --captures (Playwright) ou via ?galerie=1 en DEV");
}

console.log("coque-app: OK");

async function runCaptures() {
  let chromium;
  try {
    const pw = await import("playwright");
    chromium = pw.chromium;
  } catch {
    fail("playwright non installé (pnpm install à la racine)");
  }

  const outDir = join(root, "design/captures");
  mkdirSync(outDir, { recursive: true });

  const vite = spawn(
    "pnpm",
    ["--filter", "@legal-os/poste", "exec", "vite", "--host", "127.0.0.1", "--port", "1420"],
    { cwd: root, shell: true, stdio: "ignore" },
  );

  const ready = await waitForUrl("http://127.0.0.1:1420/?galerie=1", 60_000).catch((err) => {
    arreterArbre(vite);
    fail(`Vite n'a pas démarré : ${err}`);
  });
  if (!ready) {
    arreterArbre(vite);
    fail("Vite timeout");
  }

  let browser;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
    await page.goto("http://127.0.0.1:1420/?galerie=1", { waitUntil: "networkidle" });
    await page.waitForSelector("[data-testid=galerie-demo]");

    const commandes = page.locator("[data-testid=galerie-commandes]");
    const chemises = ["kraft", "bleu-classeur", "vert-amande"];
    const fondAttendu = {
      light: {
        kraft: "rgb(206, 154, 85)",
        "bleu-classeur": "rgb(111, 162, 224)",
        "vert-amande": "rgb(108, 191, 132)",
        // Fond lin du jour (Coque claire, 07/10/2026) ; l'ardoise sombre rgb(42, 51, 55) est l'ancienne valeur.
        neutre: "rgb(214, 207, 194)",
      },
      dark: {
        kraft: "rgb(110, 81, 40)",
        "bleu-classeur": "rgb(47, 79, 122)",
        "vert-amande": "rgb(46, 90, 61)",
        neutre: "rgb(30, 38, 41)",
      },
    };
    for (const theme of ["light", "dark"]) {
      await commandes.getByRole("button", { name: theme === "light" ? "Jour" : "Nuit", exact: true }).click();
      await commandes.getByRole("button", { name: "Dossier", exact: true }).click();
      for (const chemise of chemises) {
        const label = chemise.replace(/-/g, " ");
        await commandes.getByRole("button", { name: label, exact: true }).click();
        await page.waitForSelector(`[data-testid=ecran-dossier][data-chemise=${chemise}]`);
        const cible = fondAttendu[theme][chemise];
        await page.waitForFunction(
          (attendu) => {
            const el = document.querySelector("[data-testid=ecran-dossier]");
            return el !== null && getComputedStyle(el).backgroundColor === attendu;
          },
          cible,
          { timeout: 5_000 },
        );
        // Laisser les layout effects d’overflow des onglets se stabiliser (§ 7.4).
        await page.waitForFunction(
          () => {
            const overflow = document.querySelector("[data-testid=onglets-overflow]");
            const onglets = document.querySelectorAll(".onglet-dossier");
            // Avec 4 dossiers démo, le menu doit apparaître à 1240px.
            return overflow !== null || onglets.length <= 2;
          },
          { timeout: 3_000 },
        ).catch(() => undefined);
        await page.waitForTimeout(100);
        const scene = page.locator("[data-testid=galerie-scene]");
        await scene.screenshot({
          path: join(outDir, `dossier-${chemise}-${theme === "light" ? "jour" : "nuit"}.png`),
        });
      }
      await commandes.getByRole("button", { name: "La journée", exact: true }).click();
      await page.waitForSelector("[data-testid=ecran-journee]");
      const neutre = fondAttendu[theme].neutre;
      await page.waitForFunction(
        (attendu) => {
          const el = document.querySelector("[data-testid=ecran-journee]");
          return el !== null && getComputedStyle(el).backgroundColor === attendu;
        },
        neutre,
        { timeout: 5_000 },
      );
      await page.locator("[data-testid=galerie-scene]").screenshot({
        path: join(outDir, `journee-${theme === "light" ? "jour" : "nuit"}.png`),
      });

      const horsDossier = [
        ["Dossiers", "ecran-dossiers", "dossiers"],
        ["Mails", "ecran-mails", "mails"],
        ["Agenda", "ecran-agenda", "agenda"],
        ["Facturation", "ecran-facturation", "facturation"],
        ["Temps", "ecran-temps", "temps"],
        ["Réglages", "ecran-reglages", "reglages"],
      ];
      for (const [nom, testid, fichier] of horsDossier) {
        await commandes.getByRole("button", { name: nom, exact: true }).click();
        await page.waitForSelector(`[data-testid=${testid}][data-fond=neutre]`);
        await page.waitForFunction(
          (attendu) => {
            const el = document.querySelector("[data-fond=neutre]");
            return el !== null && getComputedStyle(el).backgroundColor === attendu;
          },
          neutre,
          { timeout: 5_000 },
        );
        if (testid === "ecran-mails") {
          await page.waitForSelector("[data-testid=banniere-classer]");
          await page.waitForSelector("[data-testid=pastille-mail]");
          await page.waitForSelector("[data-testid=lecture-date]");
        }
        if (testid === "ecran-agenda") {
          await page.getByTestId("agenda-vue-jour").click();
          await page.waitForSelector("[data-testid=agenda-vue-jour-contenu]");
          await page.waitForSelector("[data-testid=agenda-element-heure]");
        }
        await page.waitForTimeout(100);
        await page.locator("[data-testid=galerie-scene]").screenshot({
          path: join(outDir, `${fichier}-${theme === "light" ? "jour" : "nuit"}.png`),
        });
        if (testid === "ecran-agenda") {
          await page.getByTestId("agenda-vue-semaine").click();
          await page.waitForSelector("[data-testid=agenda-vue-semaine-contenu]");
          await page.waitForSelector("[data-testid=agenda-element-heure]");
          await page.waitForTimeout(100);
          await page.locator("[data-testid=galerie-scene]").screenshot({
            path: join(outDir, `agenda-semaine-${theme === "light" ? "jour" : "nuit"}.png`),
          });
        }
      }

      const etatsConnexion = [
        ["adresse", "adresse"],
        ["chiffrement", "chiffrement"],
        ["connexion", "connexion"],
        ["mdp", "mdp"],
        ["otp", "otp"],
        ["otpe", "otp-refuse"],
        ["sync", "sync"],
        ["verrou", "verrou"],
        ["horsligne", "hors-ligne"],
        ["revoque", "revoque"],
        ["trousseau", "trousseau"],
      ];
      await commandes.getByRole("button", { name: "Écran de connexion", exact: true }).click();
      for (const [id, fichier] of etatsConnexion) {
        await page.getByTestId(`connexion-etat-${id}`).click();
        await page.waitForSelector(`[data-testid=ecran-connexion][data-etat=${id}]`);
        if (id === "otp" || id === "otpe") {
          await page.getByTestId("connexion-secours").waitFor();
        }
        await page.waitForTimeout(100);
        await page.locator("[data-testid=galerie-scene]").screenshot({
          path: join(outDir, `connexion-${fichier}-${theme === "light" ? "jour" : "nuit"}.png`),
        });
      }

      // Vue scindée (§ 7.4) : chrono + aperçu, jour et nuit (chemise kraft).
      await commandes.getByRole("button", { name: "Dossier", exact: true }).click();
      await commandes.getByRole("button", { name: "kraft", exact: true }).click();
      await page.waitForSelector("[data-testid=ecran-dossier][data-chemise=kraft]");
      await page.waitForSelector("[data-testid=chrono-liste]");
      await page.waitForSelector("[data-testid=chrono-apercu]");
      await page.waitForFunction(
        (attendu) => {
          const el = document.querySelector("[data-testid=ecran-dossier]");
          return el !== null && getComputedStyle(el).backgroundColor === attendu;
        },
        fondAttendu[theme].kraft,
        { timeout: 5_000 },
      );
      await page.waitForTimeout(100);
      await page.locator("[data-testid=galerie-scene]").screenshot({
        path: join(outDir, `vue-scindee-${theme === "light" ? "jour" : "nuit"}.png`),
      });
    }
    ok(`captures écrites dans ${relative(root, outDir)}`);
    await capturesLargeurs(browser, outDir);
  } finally {
    if (browser) await browser.close();
    arreterArbre(vite);
  }
}

/**
 * Captures de l'harmonisation (docs/design.md) : chaque écran du poste, jour et nuit,
 * à 1366 × 768, 1920 × 1080 et 2560 × 1440, galerie en plein écran (`&plein=1`).
 * Vérifie au passage les règles de grille : feuille bornée et centrée, aucun débordement horizontal.
 */
async function capturesLargeurs(browser, outDir) {
  const dossier = join(outDir, "harmonisation");
  mkdirSync(dossier, { recursive: true });
  const LARGEURS = [
    [1366, 768],
    [1920, 1080],
    [2560, 1440],
  ];
  const ECRANS = [
    { fichier: "journee", vue: "La journée", attendre: "ecran-journee" },
    { fichier: "dossiers", vue: "Dossiers", attendre: "ecran-dossiers" },
    { fichier: "dossier", vue: "Dossier", attendre: "ecran-dossier" },
    { fichier: "dossier-convention", vue: "Dossier", attendre: "ecran-dossier", clic: "convention-ouvrir", panneau: true },
    { fichier: "mails", vue: "Mails", attendre: "banniere-classer" },
    { fichier: "agenda-jour", vue: "Agenda", attendre: "ecran-agenda", clic: "agenda-vue-jour" },
    { fichier: "agenda-semaine", vue: "Agenda", attendre: "ecran-agenda", clic: "agenda-vue-semaine" },
    { fichier: "agenda-nouvel-element", vue: "Agenda", attendre: "ecran-agenda", clic: "agenda-creer", panneau: true },
    { fichier: "temps", vue: "Temps", attendre: "ecran-temps" },
    { fichier: "facturation", vue: "Facturation", attendre: "ecran-facturation" },
    { fichier: "reglages", vue: "Réglages", attendre: "ecran-reglages" },
    { fichier: "connexion", vue: "Écran de connexion", attendre: "ecran-connexion" },
  ];
  let total = 0;
  for (const [largeur, hauteur] of LARGEURS) {
    const page = await browser.newPage({ viewport: { width: largeur, height: hauteur } });
    try {
      await page.goto("http://127.0.0.1:1420/?galerie=1&plein=1", { waitUntil: "networkidle" });
      await page.waitForSelector("[data-testid=galerie-demo]");
      const commandes = page.locator("[data-testid=galerie-commandes]");
      for (const theme of ["Jour", "Nuit"]) {
        await commandes.getByRole("button", { name: theme, exact: true }).click();
        for (const ecran of ECRANS) {
          await commandes.getByRole("button", { name: ecran.vue, exact: true }).click();
          if (ecran.vue === "Dossier") {
            await commandes.getByRole("button", { name: "kraft", exact: true }).click();
          }
          await page.waitForSelector(`[data-testid=${ecran.attendre}]`);
          if (ecran.clic) await page.getByTestId(ecran.clic).click();
          if (ecran.panneau) await page.locator(".panneau-lateral:not([hidden])").waitFor({ timeout: 5_000 });
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.waitForTimeout(200);
          const mesure = await page.evaluate(() => {
            const scene = document.querySelector("[data-testid=galerie-scene]");
            const pile = document.querySelector("[data-testid=galerie-scene] .feuille-pile");
            const boite = pile?.getBoundingClientRect();
            return {
              deborde: scene ? scene.scrollWidth > scene.clientWidth + 1 : false,
              feuille: boite ? { gauche: boite.left, droite: window.innerWidth - boite.right, largeur: boite.width } : null,
            };
          });
          if (mesure.deborde) fail(`${ecran.fichier} à ${String(largeur)} px : débordement horizontal`);
          if (mesure.feuille && mesure.feuille.largeur > 1440.5) {
            fail(`${ecran.fichier} à ${String(largeur)} px : feuille de ${String(Math.round(mesure.feuille.largeur))} px`);
          }
          if (mesure.feuille && ecran.vue !== "Dossier" && Math.abs(mesure.feuille.gauche - mesure.feuille.droite) > 2) {
            fail(`${ecran.fichier} à ${String(largeur)} px : feuille non centrée (${JSON.stringify(mesure.feuille)})`);
          }
          await page.locator("[data-testid=galerie-scene]").screenshot({
            path: join(dossier, `${ecran.fichier}-${String(largeur)}-${theme === "Jour" ? "jour" : "nuit"}.png`),
          });
          total += 1;
          // Un panneau latéral ouvert couvre la fenêtre : il se ferme avant l'écran suivant.
          await page.keyboard.press("Escape");
          await page.waitForTimeout(50);
        }
      }
    } finally {
      await page.close();
    }
  }
  ok(`${String(total)} captures d'harmonisation écrites dans ${relative(root, dossier)} (grille vérifiée)`);
}

function waitForUrl(url, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(url);
        if (res.ok || res.status === 200) {
          resolve(true);
          return;
        }
      } catch {
        /* retry */
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error("timeout"));
        return;
      }
      setTimeout(() => {
        void tick();
      }, 500);
    };
    void tick();
  });
}
