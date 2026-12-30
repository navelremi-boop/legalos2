/**
 * Construction du poste pour les recettes : binaire de débogage dans `target-recette`, crochets de recette activés, CSP de
 * développement (posée par `apps/poste/tauri-cli.mjs`). Jamais un build distribué.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const racine = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CIBLE = join(racine, "target-recette");
const EXE = join(CIBLE, "debug", "legal-os-poste.exe");

/** Essais unitaires, et permission écrite par `build.rs` lui-même pour les constructions de WebdriverIO. */
const EST_ESSAI = /\.test\.tsx?$|__tests__|^webdriver\.json$/u;

/** Tout ce qui entre dans la construction du poste, dépendances comprises. */
const ENTREES = [
  "src",
  "public",
  "index.html",
  "package.json",
  "vite.config.ts",
  "tsconfig.json",
  "src-tauri/src",
  "src-tauri/build.rs",
  "src-tauri/capabilities",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
  "src-tauri/tauri.conf.json",
  "../../design/tokens.css",
  "../../pnpm-lock.yaml",
];

/** Date de la dernière modification d'un fichier compilé dans le poste : `EST_ESSAI` n'y entre pas. */
function dernierChangement() {
  const app = join(racine, "apps", "poste");
  const suivre = (chemin) =>
    statSync(chemin).isDirectory() ? Math.max(0, ...readdirSync(chemin).filter((nom) => !EST_ESSAI.test(nom)).map((nom) => suivre(join(chemin, nom)))) : statSync(chemin).mtimeMs;
  return Math.max(...ENTREES.filter((nom) => existsSync(join(app, nom))).map((nom) => suivre(join(app, nom))));
}

let pret = false;

/**
 * Construit le poste si la recette est lancée avec `--build` (ou si `construire`), puis fait lancer ce binaire par la
 * recette (`CARGO_TARGET_DIR`). Une fois par exécution. Lève si la construction échoue, ou si le binaire manque ou est
 * plus ancien que le code : jamais de repli sur un autre binaire.
 */
export function preparerPosteRecette({ construire = process.argv.includes("--build"), etiquette }) {
  if (pret) return;
  if (construire) {
    const config = join(tmpdir(), `legalos-${etiquette}-build-${process.pid}.json`);
    writeFileSync(
      config,
      JSON.stringify({
        build: {
          frontendDist: "../dist-recette",
          beforeBuildCommand: "pnpm exec vite build --outDir dist-recette --emptyOutDir",
        },
      }),
      "utf8",
    );
    console.log(`${etiquette}: construction du poste`);
    const r = spawnSync("cmd.exe", ["/d", "/s", "/c", `pnpm tauri build --debug --no-bundle --config ${config}`], {
      cwd: join(racine, "apps", "poste"),
      env: {
        ...process.env,
        RUST_BACKTRACE: "1",
        CARGO_TARGET_DIR: CIBLE,
        CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "4",
        VITE_LEGALOS_RECETTE_HOOKS: "1",
        LEGALOS_RECETTE: "1",
        LIBCLANG_PATH: process.env.LIBCLANG_PATH ?? "C:\\Program Files\\LLVM\\bin",
      },
      stdio: "inherit",
      windowsHide: true,
    });
    rmSync(config, { force: true });
    if (r.status !== 0) throw new Error(`construction du poste : sortie ${r.status ?? r.signal ?? "inconnue"}`);
  }
  if (!existsSync(EXE)) throw new Error(`binaire de recette absent (${EXE}) : relancer avec --build`);
  if (statSync(EXE).mtimeMs < dernierChangement()) throw new Error("binaire de recette plus ancien que le code : relancer avec --build");
  process.env.CARGO_TARGET_DIR = CIBLE;
  pret = true;
}
