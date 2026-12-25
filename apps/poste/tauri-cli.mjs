#!/usr/bin/env node
/**
 * Enveloppe du CLI Tauri : `tauri dev` et `tauri build --debug` fusionnent la CSP de développement
 * (instance sur localhost). `tauri build` seul garde la CSP du build distribué (`tauri.conf.json`).
 * La configuration de développement passe en premier : un `--config` de l'appelant la complète.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const racine = dirname(fileURLToPath(import.meta.url));
const cli = createRequire(import.meta.url).resolve("@tauri-apps/cli/tauri.js");
const args = process.argv.slice(2);

const miseAuPoint = args.includes("--debug") || args.includes("-d");
if (args[0] === "dev" || (args[0] === "build" && miseAuPoint)) {
  args.splice(1, 0, "--config", join(racine, "src-tauri", "tauri.dev.conf.json"));
}

const r = spawnSync(process.execPath, [cli, ...args], { cwd: racine, stdio: "inherit" });
process.exit(r.status ?? 1);
