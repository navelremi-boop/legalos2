/**
 * Remise à zéro d'un poste d'essai, application arrêtée : base, identité, caches, effacement interrompu et entrées du
 * trousseau. Un identifiant vide désigne le poste de développement : il est refusé partout ici.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SERVICE = "fr.legalos.poste";
const COMPTES = ["session", "refresh", "epreuve"];

/** Même règle que `trousseau::poste_id` : un identifiant hors de cette règle y vaut « vide », donc le poste de développement. */
export function exigerPosteEssai(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9]+$/u.test(id)) {
    throw new Error("identifiant de poste d'essai vide ou invalide : le poste de développement n'est jamais touché");
  }
  return id;
}

export function repertoireDonnees() {
  return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), SERVICE);
}

/** Emplacements d'un poste d'essai (`src-tauri/src/lieux.rs`). */
export function lieuxPoste(id) {
  exigerPosteEssai(id);
  const racine = repertoireDonnees();
  const base = join(racine, `legalos-powersync-${id}.db`);
  return {
    base,
    wal: `${base}-wal`,
    shm: `${base}-shm`,
    identite: join(racine, `identite-poste-${id}.json`),
    documents: join(racine, "cache", `documents-${id}`),
    references: join(racine, "cache", `references-${id}`),
    aEffacer: join(racine, `a-effacer-${id}`),
  };
}

const cible = (compte, id) => `${compte}-${exigerPosteEssai(id)}.${SERVICE}`;

function cmdkey(...args) {
  if (process.platform !== "win32") throw new Error("trousseau des postes d'essai : Windows seulement");
  const r = spawnSync("cmdkey.exe", args, { encoding: "latin1", windowsHide: true });
  if (r.error) throw r.error;
  return { code: r.status, sortie: r.stdout ?? "" };
}

/** Une entrée existe-t-elle ? Son contenu n'est jamais lu. Le titre de la réponse nomme aussi la cible, sur une autre ligne. */
function cibleAuTrousseau(nom) {
  return cmdkey(`/list:${nom}`)
    .sortie.split(/\r?\n/u)
    .some((ligne) => ligne.trimEnd().endsWith(`: ${nom}`));
}

export function entreePresente(compte, id) {
  return cibleAuTrousseau(cible(compte, id));
}

export function entreesPresentes(id) {
  return COMPTES.filter((compte) => entreePresente(compte, id));
}

export function supprimerEntree(compte, id) {
  if (!entreePresente(compte, id)) return;
  cmdkey(`/delete:${cible(compte, id)}`);
  if (entreePresente(compte, id)) throw new Error(`entrée ${compte} du poste ${id} encore au trousseau`);
}

/** Remplace la session par un contenu que l'application ne sait pas lire. */
export function poserEntreeIllisible(id) {
  cmdkey(`/generic:${cible("session", id)}`, `/user:session-${id}`, "/pass:illisible");
  if (!entreePresente("session", id)) throw new Error("entrée illisible non posée");
}

/** Copies du poste lancées par les recettes pour cet identifiant (nom posé par `startApp`) : jamais une autre application. */
function arreterCopies(id) {
  if (process.platform !== "win32") return;
  const r = spawnSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "latin1", windowsHide: true });
  const copie = new RegExp(`^"(?:legal-os-poste-[^"]*-${id}-\\d+\\.exe)","(\\d+)"`, "u");
  for (const ligne of String(r.stdout ?? "").split(/\r?\n/u)) {
    const pid = copie.exec(ligne)?.[1];
    if (pid !== undefined) spawnSync("taskkill", ["/F", "/T", "/PID", pid], { stdio: "ignore", windowsHide: true });
  }
}

export function effacerPosteLocal(id) {
  exigerPosteEssai(id);
  arreterCopies(id);
  for (const chemin of Object.values(lieuxPoste(id))) {
    // Windows libère un fichier un peu après l'arrêt du processus qui le tenait.
    rmSync(chemin, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    if (existsSync(chemin)) throw new Error(`poste d'essai ${id} : ${chemin} n'a pas été supprimé`);
  }
  for (const compte of COMPTES) supprimerEntree(compte, id);
}

/**
 * Empreinte du poste de développement (sans identifiant) : fichiers et présence des entrées, sans rien lire de leur
 * contenu. Prise avant et après une recette, elle montre qu'aucun fichier n'a changé et qu'aucune entrée n'est apparue ni
 * n'a disparu. Une entrée réécrite ne se verrait pas.
 */
export function empreintePosteDeveloppement() {
  const racine = repertoireDonnees();
  const decrire = (chemin) => {
    if (!existsSync(chemin)) return "absent";
    const etat = statSync(chemin);
    return etat.isDirectory() ? `répertoire:${createHash("sha256").update(readdirSync(chemin).sort().join("|")).digest("hex")}` : `${etat.size}:${etat.mtimeMs}`;
  };
  const noms = [
    "legalos-powersync.db",
    "legalos-powersync.db-wal",
    "legalos-powersync.db-shm",
    "identite-poste.json",
    "a-effacer",
    join("cache", "documents"),
    join("cache", "references"),
  ];
  const fichiers = noms.map((nom) => `${nom}=${decrire(join(racine, nom))}`);
  const entrees = COMPTES.map((compte) => {
    const nom = `${compte}.${SERVICE}`;
    return `${nom}=${cibleAuTrousseau(nom) ? "présente" : "absente"}`;
  });
  return [...fichiers, ...entrees].join("\n");
}
