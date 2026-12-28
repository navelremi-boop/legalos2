/**
 * Session Tauri partagée par les recettes dossiers-contacts.
 * Ne journalise aucun secret.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliquer, taperDans } from "./cliquer.mjs";
import { totpNow } from "./demo-auth.mjs";
import { effacerPosteLocal, exigerPosteEssai } from "./effacer-poste.mjs";
import {
  activerDiagnostic,
  creerCollecteur,
  creerRelanceUnique,
  diagnosticLancement,
  EchecLancement,
} from "./lancement.mjs";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");

/** Clichés complets du filet de recette (attache cdb), hors du rapport d'erreurs Windows. */
export const DOSSIER_CLICHES_POSTE = "C:\\Users\\PC\\CrashDumps\\legal-os-poste";

export function racineInstance() {
  if (existsSync(join(repoRoot, ".env"))) return repoRoot;
  const principal = join(repoRoot, "..", "..");
  if (existsSync(join(principal, ".env"))) return principal;
  return repoRoot;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Dernières lignes du journal d'erreurs du poste (D4, consigne de l'architecte du 24/10/2026) : panics, erreurs JavaScript
 * non capturées, sessions dont le processus a disparu sans sortie normale. Lues dans le répertoire de données, sans passer
 * par l'app, qui peut avoir disparu. Les trois fichiers de rotation, du plus ancien au plus récent.
 */
export function lireJournalErreursPoste(n = 200) {
  const roaming = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  const dossier = join(roaming, "fr.legalos.poste", "journal-erreurs");
  const lignes = [];
  for (const nom of ["poste.log.2", "poste.log.1", "poste.log"]) {
    try {
      lignes.push(...readFileSync(join(dossier, nom), "utf8").split(/\r?\n/u).filter((l) => l !== ""));
    } catch {
      /* fichier absent : pas encore de rotation, ou pas de journal */
    }
  }
  return lignes.slice(-n);
}

/**
 * État du poste à l'instant d'un échec (D4) : le lanceur (code de sortie), le processus `legal-os-poste` (présent ? répond ?
 * fils d'exécution, temps de processeur sur 2 s : un processus vivant et inactif n'est pas un processus qui tourne en
 * boucle), l'écoute du port de débogage et la fin de la sortie standard du poste. À appeler AVANT `stopApp`, qui tue le
 * processus. N'écrit ni ne lit aucun contenu de l'app. Ne lève jamais.
 */
export function diagnosticProcessusPoste(child) {
  const lignes = [];
  try {
    if (!child) return ["aucun poste lancé"];
    const nomCrash = child.exitCode === 3221226356 ? " (0xC0000374 STATUS_HEAP_CORRUPTION)" : "";
    const lanceur =
      child.exitCode !== null
        ? `terminé, code ${child.exitCode}${nomCrash}`
        : child.signalCode
          ? `signal ${child.signalCode}`
          : "encore actif";
    lignes.push(`lanceur (pid ${child.pid}) : ${lanceur}`);
    if (process.platform === "win32") {
      const script = [
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
        "$p=@(Get-Process -Name 'legal-os-poste*' -ErrorAction SilentlyContinue)",
        "if($p.Count -eq 0){ 'aucun processus legal-os-poste' } else {",
        "$c=@{}; $p | ForEach-Object { $c[$_.Id]=$_.CPU }; Start-Sleep 2",
        "$p | ForEach-Object { $q=Get-Process -Id $_.Id -ErrorAction SilentlyContinue;",
        "if($q){ 'processus ' + $q.Id + ' : répond=' + $q.Responding + ' fils=' + $q.Threads.Count + ' processeur=+' + [math]::Round($q.CPU-$c[$q.Id],2) + ' s en 2 s, mémoire=' + [int]($q.WorkingSet64/1MB) + ' Mo' } else { 'processus ' + $_.Id + ' : disparu pendant la mesure' } } }",
        "'webviews : ' + @(Get-Process -Name msedgewebview2 -ErrorAction SilentlyContinue).Count",
        `$e=Get-NetTCPConnection -LocalPort ${Number(child.port) || 0} -State Listen -ErrorAction SilentlyContinue; if($e){ 'port ${Number(child.port) || 0} : écouté par le processus ' + $e[0].OwningProcess } else { 'port ${Number(child.port) || 0} : personne n''écoute' }`,
      ].join("; ");
      const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 30_000, windowsHide: true });
      for (const l of String(r.stdout ?? "").split(/\r?\n/u)) if (l.trim() !== "") lignes.push(l.trim());
    }
    // Poste vivant mais muet : piles d'appels de tous ses fils (débogueur Windows, attache sans interruption). Uniquement
    // des noms de modules et de fonctions : jamais la mémoire du processus. Facultatif : `LEGALOS_CDB` ou l'emplacement
    // usuel du kit de débogage ; absent, rien n'est tenté.
    if (process.platform === "win32") {
      const cdb = process.env.LEGALOS_CDB ?? "C:\\Program Files (x86)\\Windows Kits\\10\\Debuggers\\x64\\cdb.exe";
      const vivants = lignes.map((l) => /^processus (\d+) : répond=/u.exec(l)?.[1]).filter(Boolean);
      for (const pid of vivants.slice(0, 1)) {
        if (!existsSync(cdb)) break;
        const symboles = `srv*${join(tmpdir(), "legalos-symboles")}*https://msdl.microsoft.com/download/symbols`;
        const r = spawnSync(cdb, ["-pv", "-p", String(pid), "-y", symboles, "-c", "~*kn 30;q"], { encoding: "utf8", timeout: 240_000, windowsHide: true });
        const piles = String(r.stdout ?? "")
          .split(/\r?\n/u)
          .filter((l) => /!|\bId:\s/u.test(l))
          .slice(0, 400);
        lignes.push(`piles d'appels du processus ${pid} (${piles.length} lignes) :`);
        for (const l of piles) lignes.push(`  ${l.trim().slice(0, 200)}`);
      }
    }
    const sortie = typeof child.logTail === "function" ? child.logTail().replace(/\x1b\[[0-9;]*m/g, "").trim() : "";
    lignes.push(`fin de la sortie du poste : ${sortie === "" ? "(vide)" : sortie.split(/\r?\n/u).slice(-12).join(" ⏎ ").slice(-1_200)}`);
  } catch (err) {
    lignes.push(`diagnostic du processus impossible : ${String(err instanceof Error ? err.message : err).slice(0, 200)}`);
  }
  return lignes;
}

export function sqlServeur(requete) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      [
        "compose",
        "-f",
        "instance/docker-compose.yml",
        "--env-file",
        ".env",
        "exec",
        "-T",
        "postgres",
        "psql",
        "-U",
        "legalos",
        "-d",
        "legalos",
        "-tAc",
        requete,
      ],
      { cwd: racineInstance(), stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    // Un `docker compose exec` qui ne rend jamais la main suspendait toute la recette (série du 22/10) :
    // après 90 s l'appel échoue et nomme la requête.
    const garde = setTimeout(() => {
      child.kill();
      reject(new Error(`sql sans réponse après 90 s : ${requete.slice(0, 120)}`));
    }, 90_000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(garde);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`sql ${code}: ${err.slice(0, 200)}`));
    });
  });
}

export function sqliteLocal(id, requete) {
  const roaming = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  const fichier = join(roaming, "fr.legalos.poste", `legalos-powersync-${id}.db`);
  return new Promise((resolve, reject) => {
    const child = spawn(
      "python",
      [
        "-c",
        "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); r=c.execute(sys.argv[2]).fetchone(); print('' if r is None else r[0])",
        fichier,
        requete,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.on("exit", (code) => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.slice(-200) || `sqlite ${code}`));
    });
  });
}

export function creerSession(etiquette) {
  const root = repoRoot;
  const poste = join(root, "apps/poste");
  const instanceUrl = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8088";
  const api = `${instanceUrl}/api`;
  const marque = String(Date.now()).slice(-6);

  const sockets = [];
  /** Profils WebView2 créés par cette session : 40 à 90 Mo chacun, retirés à la fermeture. */
  const profils = new Set();

  function fermer() {
    for (const ws of sockets) {
      try {
        ws.close();
      } catch {
        /* déjà fermé */
      }
    }
    for (const profil of profils) {
      try {
        rmSync(profil, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      } catch {
        /* encore tenu par une WebView qui se ferme : sans conséquence sur la recette */
      }
    }
  }
  /** Postes lancés par cette session et dont l'état a déjà été relevé à un échec (D4). */
  const postesLances = [];
  const postesReleves = new WeakSet();
  /**
   * À tout échec, avant que l'appelant n'arrête le poste : son état (mort de `STATUS_HEAP_CORRUPTION`, figé, vivant).
   * Sans cela, un poste mort passe pour un « délai dépassé » de l'interface.
   */
  function releverEtatPoste() {
    const poste = postesLances.at(-1);
    if (!poste || postesReleves.has(poste)) return;
    postesReleves.add(poste);
    console.error(`${etiquette}: état du poste à l'instant de l'échec :`);
    for (const ligne of diagnosticProcessusPoste(poste)) console.error(`  ${ligne}`);
  }
  /** Page CDP la plus récente de la session : sa console et sa capture sont jointes à tout échec. */
  let pageCourante = null;
  const pagesCapturees = new WeakSet();
  /**
   * D12 (consigne de l'architecte du 26/10/2026) : à toute attente dépassée ou tout échec d'une recette du poste,
   * la console de la WebView, le journal du poste et une capture d'écran. Les deux premiers sont écrits tout de suite ;
   * la capture part sans attendre et finit pendant l'arrêt du poste (fichier du dossier temporaire, hors dépôt).
   */
  function joindreEtatPage() {
    const page = pageCourante;
    if (!page || pagesCapturees.has(page.send)) return;
    pagesCapturees.add(page.send);
    const console_ = page.collecteur?.console ?? [];
    console.error(`${etiquette}: console de la WebView à l'échec (${console_.length} entrée(s)) :`);
    for (const ligne of console_.slice(-40)) console.error(`  ${ligne}`);
    const erreurs = page.collecteur?.erreurs ?? [];
    if (erreurs.length > 0) {
      console.error(`${etiquette}: erreurs JavaScript et réseau vues par la page :`);
      for (const ligne of erreurs) console.error(`  ${ligne}`);
    }
    try {
      const journal = lireJournalErreursPoste(30);
      console.error(`${etiquette}: journal du poste (${journal.length} dernière(s) ligne(s)) :`);
      for (const ligne of journal) console.error(`  ${ligne}`);
    } catch {
      /* journal absent */
    }
    const chemin = join(tmpdir(), `legalos-echec-${etiquette}-${Date.now()}.png`);
    void Promise.race([page.send("Page.captureScreenshot", { format: "png" }), sleep(10_000).then(() => null)])
      .then((reponse) => {
        const donnees = reponse?.result?.data;
        if (donnees) {
          writeFileSync(chemin, Buffer.from(donnees, "base64"));
          console.error(`${etiquette}: capture d'écran à l'échec : ${chemin}`);
        } else {
          console.error(`${etiquette}: capture d'écran à l'échec impossible (page muette)`);
        }
      })
      .catch(() => {});
  }
  function fail(message) {
    console.error(`${etiquette}: FAIL — ${message}`);
    joindreEtatPage();
    releverEtatPoste();
    throw new Error(message);
  }
  function ok(message) {
    console.log(`${etiquette}: ${message}`);
  }

  /** Remet des postes d'essai à zéro : fichiers et trousseau. Un identifiant vide est refusé. */
  function resetPostes(ids) {
    for (const id of ids) effacerPosteLocal(id);
  }

  function cheminBinairePoste() {
    // `.cargo/config.toml` fixe `target-dir = "target"` à la racine du dépôt.
    const target = process.env.CARGO_TARGET_DIR ?? join(root, "target");
    const profil = process.env.LEGALOS_POSTE_PROFIL === "release" ? "release" : "debug";
    return join(target, profil, "legal-os-poste.exe");
  }

  /**
   * Filet de recette (consigne du 27/10/2026, étendue le 28/10) : attache cdb au processus déjà créé.
   * Lancer le poste sous le débogueur activerait le tas de débogage ; l'attache, non.
   * Sur `c0000374` (corruption du tas) et `c0000409` (arrêt sur panique), écrit un cliché complet puis quitte.
   * Le fichier n'existe qu'en cas d'exception.
   */
  function attacherFiletCdb(pid) {
    if (process.platform !== "win32") return null;
    const cdb = process.env.LEGALOS_CDB ?? "C:\\Program Files (x86)\\Windows Kits\\10\\Debuggers\\x64\\cdb.exe";
    if (!existsSync(cdb)) {
      console.error(`${etiquette}: cdb introuvable, le filet de cliché n'est pas posé`);
      return null;
    }
    mkdirSync(DOSSIER_CLICHES_POSTE, { recursive: true });
    const cliche = join(DOSSIER_CLICHES_POSTE, `legal-os-poste-${pid}-${Date.now()}.dmp`).replaceAll("\\", "/");
    const journal = join(tmpdir(), `cdb-filet-${pid}.log`);
    const symboles = dirname(cheminBinairePoste());
    // `c0000374` est précédé d'un `int 3`. `sxi bpe` laisse passer ces interruptions ; l'exception,
    // elle, écrit le cliché. Un `g` dans la commande d'interruption fait quitter le débogueur (0xC0000354).
    const commande = [
      ".echo CDB_ATTACHE",
      "sxi bpe",
      `sxe -c ".echo CRASH_C0000374; .dump /ma ${cliche}; ~*kn 80; lmv; !heap -s; q" c0000374`,
      `sxe -c ".echo CRASH_C0000409; .dump /ma ${cliche}; ~*kn 80; lmv; !heap -s; q" c0000409`,
      "g",
    ].join("; ");
    const filet = spawn(cdb, ["-lines", "-p", String(pid), "-logo", journal, "-y", symboles, "-c", commande], {
      stdio: "ignore",
      windowsHide: true,
    });
    filet.cliche = cliche;
    filet.journal = journal;
    return filet;
  }

  function pidsImage(image) {
    const r = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/FO", "CSV", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const pids = [];
    for (const ligne of String(r.stdout ?? "").split(/\r?\n/u)) {
      const m = /^"[^"]+","(\d+)"/u.exec(ligne.trim());
      if (m) pids.push(m[1]);
    }
    return pids;
  }

  /** Le lancement `tauri dev` n'est pas le poste : on attache le filet quand `legal-os-poste.exe` apparaît. */
  function surveillerPoste(child) {
    if (process.platform !== "win32") return;
    const deja = new Set(pidsImage("legal-os-poste.exe"));
    const timer = setInterval(() => {
      if (child.filet) {
        clearInterval(timer);
        return;
      }
      for (const pid of pidsImage("legal-os-poste.exe")) {
        if (!deja.has(pid)) {
          child.filet = attacherFiletCdb(pid);
          clearInterval(timer);
          return;
        }
      }
    }, 1000);
    child.filetTimer = timer;
    child.on("exit", () => clearInterval(timer));
  }

  function ecrireConfig(id, port) {
    const configPath = join(tmpdir(), `legalos-${etiquette}-${id}-${marque}.json`);
    writeFileSync(
      configPath,
      JSON.stringify({
        // Hypothèse « course au démarrage de Vite » : avec LEGALOS_VITE_PRECHAUFFE=1, Vite est chauffé avant que le
        // port 1420 s'ouvre, donc avant que Tauri lance l'application. Sans guillemets : Tauri les transmet tels quels.
        ...(process.env.LEGALOS_VITE_PRECHAUFFE === "1"
          ? { build: { beforeDevCommand: `node ${join(root, "tests/recette/lib/vite-prechauffe.mjs")}` } }
          : {}),
        app: {
          windows: [
            {
              width: 1280,
              height: 900,
              additionalBrowserArgs: `--remote-debugging-port=${port} --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`,
            },
          ],
        },
      }),
    );
    return configPath;
  }

  function startApp(id, port, mode, args = []) {
    exigerPosteEssai(id);
    const dir = join(tmpdir(), `legalos-webview-${etiquette}-${id}-${marque}`);
    mkdirSync(dir, { recursive: true });
    profils.add(dir);
    const env = {
      ...process.env,
      RUST_BACKTRACE: "1",
      LEGALOS_POSTE_ID: id,
      WEBVIEW2_USER_DATA_FOLDER: dir,
      CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? "2",
      VITE_LEGALOS_RECETTE_HOOKS: "1",
      LIBCLANG_PATH: process.env.LIBCLANG_PATH ?? "C:\\Program Files\\LLVM\\bin",
    };
    if (process.env.LEGALOS_CARGO_TARGET) {
      env.CARGO_TARGET_DIR = process.env.LEGALOS_CARGO_TARGET;
    } else {
      delete env.CARGO_TARGET_DIR;
    }
    let child;
    if (mode === "copie") {
      const src = cheminBinairePoste();
      if (!existsSync(src)) throw new Error(`binaire absent (${src})`);
      // Série A Stabilisation : IFEO / LocalDumps / gflags ciblent legal-os-poste.exe.
      // Copier sous ce nom exact dans un dossier unique, sinon le tas pleine page et les clichés WER ne s'appliquent pas.
      const dest =
        process.env.LEGALOS_POSTE_IMAGE_IFEO === "1"
          ? (() => {
              const dir = join(tmpdir(), `legalos-poste-ifeo-${etiquette}-${id}-${marque}`);
              mkdirSync(dir, { recursive: true });
              return join(dir, "legal-os-poste.exe");
            })()
          : join(tmpdir(), `legal-os-poste-${etiquette}-${id}-${marque}.exe`);
      copyFileSync(src, dest);
      env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${port} --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`;
      child = spawn(dest, args, { cwd: poste, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      child.exeCopie = dest;
      // Sous IFEO/LocalDumps (série A), le filet cdb provoque des 0xC0000354 hors corruption :
      // les clichés WER suffisent ; pas d'attache.
      child.filet =
        process.env.LEGALOS_POSTE_IMAGE_IFEO === "1" || process.env.LEGALOS_SANS_FILET === "1"
          ? null
          : attacherFiletCdb(child.pid);
    } else {
      const configPath = ecrireConfig(id, port);
      child = spawn("cmd.exe", ["/d", "/s", "/c", `pnpm tauri dev --config ${configPath}`], {
        cwd: poste,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      surveillerPoste(child);
    }
    let log = "";
    const onData = (chunk) => {
      log += chunk.toString();
      if (log.length > 14_000) log = log.slice(-14_000);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.port = port;
    postesLances.push(child);
    child.logTail = () => log.slice(-2_000);
    child.logVite = (n = 3_000) =>
      log
        .replace(/\x1b\[[0-9;]*m/g, "")
        .split(/\r?\n/)
        .filter((l) => l.trim() !== "" && !/Building \[|Compiling/.test(l))
        .join(" ⏎ ")
        .slice(-n);
    child.on("exit", (code) => {
      // Marqueur machine-lisible pour les séries Stabilisation (jamais de jugement par recherche de texte).
      if (mode === "copie" && code !== null) {
        const u = code < 0 ? code + 2 ** 32 : code;
        const image = child.exeCopie ? child.exeCopie.split(/[/\\]/u).pop() : "legal-os-poste.exe";
        console.error(`POSTE_EXIT code=${code} unsigned=0x${u.toString(16)} pid=${child.pid} image=${image}`);
      }
      if (code === null || code === 0 || code === 1) return;
      const u = code < 0 ? code + 2 ** 32 : code;
      if (u < 0x80000000) return;
      setTimeout(() => {
        let pile = "";
        try {
          if (child.filet?.journal && existsSync(child.filet.journal)) {
            pile = readFileSync(child.filet.journal, "utf8")
              .split(/\r?\n/u)
              .map((l) => l.trim())
              .filter((l) => l.includes("!") && !/cdb|DbgBreak|DebugBreak/u.test(l))
              .slice(0, 3)
              .map((l) => l.slice(0, 90))
              .join(" ; ");
          }
        } catch {
          /* journal pas encore lisible */
        }
        if (pile === "") {
          pile = child
            .logTail()
            .split(/\r?\n/u)
            .filter((l) => /panic|stack backtrace|^\s+\d+:/u.test(l))
            .slice(0, 3)
            .join(" ; ")
            .slice(0, 240);
        }
        console.error(`${etiquette}: mort 0x${u.toString(16)} (${u})${pile ? ` — ${pile}` : ""}`);
      }, 2_000);
    });
    return child;
  }

  /**
   * Marqueur lu par la série B : le filet était-il réellement attaché, et a-t-il vu une exception fatale ?
   * Sous débogueur, un crash autre que `c0000374` sort en 0xC0000354 sans cliché : seul le journal de cdb le dit.
   */
  function marquerFilet(child) {
    let journal = "";
    try {
      journal = readFileSync(child.filet.journal, "utf8");
    } catch {
      /* journal absent : le filet ne s'est pas attaché */
    }
    const attache = /^CDB_ATTACHE\s*$/mu.test(journal) ? 1 : 0;
    const exception = /second chance|^CRASH_C0000/mu.test(journal) ? 1 : 0;
    console.error(`FILET_CDB pid=${child.pid} attache=${attache} exception=${exception}`);
  }

  async function stopApp(child) {
    if (child?.filetTimer) clearInterval(child.filetTimer);
    if (child?.filet && child.filet.exitCode === null) {
      if (child.exitCode !== null) {
        const debut = Date.now();
        while (child.filet.exitCode === null && Date.now() - debut < 120_000) await sleep(500);
      }
      if (child.filet.exitCode === null) {
        await new Promise((resolve) => {
          spawn("taskkill", ["/PID", String(child.filet.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("exit", resolve);
        });
      }
    }
    if (child?.filet) marquerFilet(child);
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      }).on("exit", resolve);
    });
    await sleep(2_000);
    if (child.exeCopie) {
      for (let i = 0; i < 8; i += 1) {
        try {
          rmSync(child.exeCopie, { force: true });
          break;
        } catch {
          await sleep(400);
        }
      }
    }
  }

  /**
   * Suit l'application qui vient de se relancer seule (`relancer_application`) : même exécutable, autre processus.
   * L'image porte le nom du poste d'essai et de cette exécution : aucun autre poste ne peut être pris pour elle.
   */
  async function adopterRelance(ancien, delaiMs = 60_000) {
    if (!ancien.exeCopie) throw new Error("relance suivie seulement pour un binaire de recette");
    const image = ancien.exeCopie.split(/[/\\]/u).pop();
    const debut = Date.now();
    while (Date.now() - debut < delaiMs) {
      const r = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${image}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
      const pids = [...String(r.stdout).matchAll(/^"[^"]+","(\d+)"/gmu)].map((m) => Number(m[1]));
      if (pids.length === 1 && pids[0] !== ancien.pid) {
        const { port, exeCopie, logTail, logVite } = ancien;
        const relancee = { pid: pids[0], port, exeCopie, logTail, logVite, exitCode: null, filet: null };
        postesLances.push(relancee);
        return relancee;
      }
      await sleep(250);
    }
    throw new Error("l'application ne s'est pas relancée");
  }

  async function waitCdp(child) {
    const start = Date.now();
    while (Date.now() - start < 420_000) {
      if (child.exitCode !== null) {
        throw new Error(`tauri arrêté (${child.exitCode}) : ${child.logTail()}`);
      }
      try {
        const list = await fetch(`http://127.0.0.1:${child.port}/json`);
        if (list.ok) {
          const pages = await list.json();
          if (pages.some((t) => t.type === "page" && t.webSocketDebuggerUrl)) return;
        }
      } catch {
        /* pas encore */
      }
      await sleep(400);
    }
    throw new Error(`webview ${child.port} — ${child.logTail()}`);
  }

  async function connectCdp(port, { diagnostic = false } = {}) {
    const list = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json());
    const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!page) throw new Error("webview absente");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve);
      ws.addEventListener("error", () => reject(new Error("websocket")));
    });
    let seq = 0;
    const pending = new Map();
    sockets.push(ws);
    // Le collecteur existe toujours : la console de la WebView est jointe à tout échec (D12). Sans `diagnostic`, seuls la
    // console et le journal du navigateur sont activés (pas le réseau).
    const collecteur = creerCollecteur();
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      const done = pending.get(msg.id);
      if (done) {
        pending.delete(msg.id);
        done(msg);
      } else if (collecteur) {
        collecteur.traiter(msg);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++seq;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    send.collecteur = collecteur;
    await activerDiagnostic(send, { complet: diagnostic });
    pageCourante = { send, collecteur };
    return { ws, send };
  }

  async function evaluate(send, expression, delaiMs = 30_000) {
    // Minuterie levée dès la réponse : sinon elle retient le processus jusqu'à deux minutes après la fin de la recette.
    let minuterie;
    const delai = new Promise((_, rejeter) => {
      minuterie = setTimeout(() => rejeter(new Error("cdp sans réponse")), delaiMs);
    });
    const msg = await Promise.race([
      send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }),
      delai,
    ]).finally(() => clearTimeout(minuterie));
    if (msg.result?.exceptionDetails) {
      throw new Error(String(msg.result.exceptionDetails.text ?? "évaluation").slice(0, 240));
    }
    return msg.result?.result?.value;
  }

  async function setField(send, id, value) {
    const okField = await evaluate(
      send,
      `(() => {
        const el = document.getElementById(${JSON.stringify(id)});
        if (!el) return false;
        const proto = el.tagName === "SELECT"
          ? Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")
          : Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
        if (el._valueTracker) el._valueTracker.setValue("");
        proto.set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return el.value === ${JSON.stringify(value)};
      })()`,
    );
    if (!okField) throw new Error(`champ ${id} absent`);
  }

  /** Écran affiché : `verrou`, `totp`, `creds`, `login`, `local` (la coque), ou vide pendant une transition. */
  async function ecranAuth(send) {
    return evaluate(
      send,
      `(() => {
        if (document.querySelector("[data-testid=ecran-connexion][data-etat=verrou]")) return "verrou";
        if (document.getElementById("code-totp")?.offsetParent) return "totp";
        if (document.getElementById("email")?.offsetParent) return "creds";
        if (document.getElementById("instance-url")?.offsetParent) return "login";
        if (document.querySelector("[data-testid=barre-haut]")) return "local";
        return "";
      })()`,
    );
  }

  async function attendreEcran(send, ecrans, delaiMs, description) {
    const debut = Date.now();
    let ecran = "";
    while (Date.now() - debut < delaiMs) {
      ecran = (await evaluate(send, "0")) === 0 ? await ecranAuth(send) : "";
      if (ecrans.includes(ecran)) return ecran;
      await sleep(250);
    }
    throw new Error(`${description} (écran vu : ${ecran === "" ? "aucun" : ecran})`);
  }

  /** Coque affichée et cabinet lisible dans la base. La coque d'abord : hors d'elle, la base est fermée et la lire échoue. */
  async function coquePrete(send) {
    return evaluate(
      send,
      `(async () => {
        if (!document.querySelector("[data-testid=barre-haut]")) return false;
        if (typeof window.__legalosRecette?.lireSqlite !== "function") return false;
        const rows = await window.__legalosRecette.lireSqlite("SELECT id FROM cabinets LIMIT 1").catch(() => []);
        return rows.length > 0;
      })()`,
      // La lecture locale attend la fin de l'écriture de la synchronisation initiale. Juste après un redémarrage de
      // PowerSync (j11-redaction), cette première synchronisation dépasse 30 s sur la base de développement
      // (188 seaux) ; la boucle de l'appelant borne l'attente, les autres appels gardent leur garde-fou de 30 s.
      120_000,
    );
  }

  /** Ferme la session par le menu du compte, confirmation comprise. */
  async function deconnecter(send) {
    await cliquer(send, "[data-testid=menu-compte]");
    await cliquer(send, "[data-testid=menu-compte-deconnexion]");
    // Inactif tant que le nombre de modifications non envoyées n'est pas lu.
    await cliquer(send, "[data-testid=dialogue-confirmer]", { delaiMs: 30_000 });
    await attendreEcran(send, ["login", "creds"], 30_000, "pas d'écran de connexion après la déconnexion");
  }

  /**
   * Remplit la connexion affichée. Rend `null` quand la coque est ouverte, ou la phrase du refus. `secret` absent : compte
   * dont le cabinet n'exige pas de second facteur.
   */
  async function saisirConnexion(send, { email, password, secret, nomAppareil, instance = instanceUrl }) {
    let ecran = await attendreEcran(send, ["login", "creds", "totp"], 90_000, "écran auth absent");
    if (ecran === "login") {
      await taperDans(send, "#instance-url", instance);
      await cliquer(send, "form button[type=submit]");
      ecran = await attendreEcran(send, ["creds"], 45_000, "identifiants non demandés");
    }
    if (ecran === "creds") {
      await taperDans(send, "#email", email);
      await taperDans(send, "#password", password);
      await taperDans(send, "#nom-appareil", nomAppareil);
      await cliquer(send, "form button[type=submit]");
    }
    let codeSaisi = false;
    let refus = null;
    const debut = Date.now();
    while (Date.now() - debut < 180_000) {
      if (await coquePrete(send)) return null;
      const vu = await ecranAuth(send);
      if (vu === "totp" && !codeSaisi) {
        if (!secret) throw new Error("un code est demandé à un compte sans second facteur");
        await taperDans(send, "[data-testid=otp-0]", totpNow(secret));
        await cliquer(send, "form button[type=submit]");
        codeSaisi = true;
      }
      const phrase = await evaluate(send, `document.querySelector("form [role=alert]")?.textContent ?? ""`);
      // Lue deux fois : la page peut se recharger juste après.
      if (vu !== "" && vu !== "local" && phrase && phrase === refus) return phrase;
      refus = phrase || null;
      await sleep(250);
    }
    throw new Error("coque absente après auth");
  }

  /**
   * Amène le poste à une coque ouverte. Une session gardée s'ouvre seule, et sa synchro repart seule : rien n'est ressaisi.
   * Verrouillée, le mot de passe est saisi. `forcer` : se déconnecter puis se reconnecter vraiment.
   */
  async function login(send, email, password, secret, nomAppareil, { forcer = false, instance = instanceUrl } = {}) {
    const ecran = await attendreEcran(send, ["login", "creds", "totp", "verrou", "local"], 90_000, "écran auth absent");
    if (ecran === "verrou") {
      await taperDans(send, "#connexion-deverrouiller", password);
      await cliquer(send, "[data-testid=connexion-continuer]");
      await attendreEcran(send, ["local"], 60_000, "coque absente après le déverrouillage");
    }
    if (ecran === "verrou" || ecran === "local") {
      const debut = Date.now();
      while (!(await coquePrete(send))) {
        if (Date.now() - debut > 60_000) throw new Error("coque ouverte sans données locales");
        await sleep(250);
      }
      if (!forcer) return;
      await deconnecter(send);
    }
    const refus = await saisirConnexion(send, { email, password, secret, nomAppareil, instance });
    if (refus !== null) throw new Error(`connexion refusée : ${refus}`);
  }

  /**
   * Relance unique d'un lancement (dette conflits-poste-tauri, décision du 10/10/2026) : un échec de
   * lancement portant la signature « #root vide, sans erreur JavaScript, Vite répond » est relancé UNE
   * fois ; la relance est journalisée et comptée, la deuxième de l'exécution fait échouer la recette ;
   * tout autre échec n'est jamais relancé. Sans serveur Vite (mode « copie »), aucune relance.
   */
  const relance = creerRelanceUnique({ etiquette });
  process.on("exit", () => {
    console.log(`${etiquette}: relances de lancement : ${relance.relances}`);
  });

  /**
   * Lance le poste, attend la webview, connecte CDP et authentifie. Retourne { child, page } ;
   * l'appelant arrête l'app (stopApp) et ferme la page. Une application d'un essai raté est arrêtée.
   */
  function ouvrirPoste(id, port, { email, password, secret, nomAppareil, mode, forcer = false, instance = instanceUrl } = {}) {
    return relance.lancer(`poste ${id}`, async () => {
      const child = startApp(id, port, mode);
      let page;
      try {
        await waitCdp(child);
        page = await connectCdp(child.port, { diagnostic: true });
        await login(page.send, email, password, secret, nomAppareil, { forcer, instance });
        return { child, page };
      } catch (err) {
        let echec = err;
        if (page && /écran auth absent/.test(String(err.message))) {
          const diag = await diagnosticLancement({
            send: page.send,
            evaluer: evaluate,
            child,
            collecteur: page.send.collecteur,
            dossierCaptures: tmpdir(),
            marque,
            modeBuild: mode === "copie",
          });
          echec = new EchecLancement(`${err.message} — ${diag.texte}`, { signatureRootVide: diag.signature });
        }
        // Un lancement qui échoue avant tout `fail` (page muette à la connexion, application absente) laisse son état
        // au poste : mort (code de sortie), figé ou vivant. À relever avant de l'arrêter.
        console.error(`${etiquette}: échec du lancement du poste : ${String(err instanceof Error ? err.message : err).slice(0, 200)}`);
        joindreEtatPage();
        releverEtatPoste();
        try {
          page?.ws.close();
        } catch {
          /* déjà fermé */
        }
        await stopApp(child);
        throw echec;
      }
    });
  }

  /** Palette de commandes, par le bouton « Rechercher » de la barre du haut. */
  async function ouvrirPalette(send) {
    await cliquer(send, '.barre-haut__pilule[aria-label="Palette de commandes"]', { delaiMs: 15_000 });
    const debut = Date.now();
    while (!(await evaluate(send, `document.getElementById("palette-recherche") !== null`))) {
      if (Date.now() - debut > 10_000) throw new Error("palette absente");
      await sleep(100);
    }
  }

  /** Ferme le panneau ouvert (palette, saisie de temps, délai) par son bouton « Fermer ». */
  async function fermerPanneau(send) {
    await cliquer(send, ".panneau-modal__carte > button", { texte: "Fermer" });
    const debut = Date.now();
    while (await evaluate(send, `document.querySelector(".panneau-modal") !== null`)) {
      if (Date.now() - debut > 5_000) throw new Error("panneau resté ouvert");
      await sleep(100);
    }
  }

  async function ouvrirReglages(send) {
    if (await evaluate(send, `document.querySelector("[data-testid=ecran-reglages]") !== null`)) return;
    await cliquer(send, "[data-testid=menu-compte]");
    await cliquer(send, "[data-testid=menu-reglages]");
    const debut = Date.now();
    while (!(await evaluate(send, `document.querySelector("[data-testid=ecran-reglages]") !== null`))) {
      if (Date.now() - debut > 15_000) throw new Error("écran Réglages absent");
      await sleep(200);
    }
  }

  /**
   * « Se reconnecter » des Réglages : relance la synchro sans fermer la session. À employer
   * quand l'essai a besoin d'un flux neuf ; après un lancement, la synchro et la file partent sans ce geste.
   */
  async function seReconnecter(send) {
    await ouvrirReglages(send);
    await cliquer(send, "[data-testid=se-reconnecter]", { delaiMs: 15_000 });
    const debut = Date.now();
    for (;;) {
      const message = await evaluate(send, `document.querySelector("[data-testid=synchro-relancee]")?.textContent ?? ""`);
      if (message.startsWith("Synchronisation relancée")) return;
      if (message !== "") throw new Error("« Se reconnecter » : la synchro n'est pas relancée");
      if (Date.now() - debut > 30_000) throw new Error("« Se reconnecter » : aucun résultat affiché");
      await sleep(200);
    }
  }

  /**
   * Coupe la synchro du poste, une fois sûr qu'elle a démarré : elle démarre seule à l'ouverture de la coque, et une
   * coupure demandée avant ce démarrage serait suivie d'une connexion.
   */
  async function couperSynchro(send) {
    const debut = Date.now();
    while ((await evaluate(send, `window.__legalosRecette.compteursSynchro().then((c) => c.clients_actifs)`)) !== 1) {
      if (Date.now() - debut > 60_000) throw new Error("synchro jamais démarrée");
      await sleep(200);
    }
    await evaluate(send, `window.__legalosRecette.disconnectSync()`);
    const apres = await evaluate(send, `window.__legalosRecette.compteursSynchro().then((c) => c.clients_actifs)`);
    if (apres !== 0) throw new Error(`synchro encore active après la coupure (${apres})`);
  }

  async function ouvrirFormulaire(send) {
    if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
    await evaluate(
      send,
      `([...document.querySelectorAll("button")].find((b) => /^Dossiers$/u.test((b.textContent || "").trim())) || null)?.click()`,
    );
    await sleep(400);
    if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
    await evaluate(
      send,
      `([...document.querySelectorAll("button")].find((b) => /nouveau dossier/i.test(b.textContent || "")) || null)?.click()`,
    );
    const debut = Date.now();
    while (Date.now() - debut < 15_000) {
      if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
      await sleep(200);
    }
    throw new Error("formulaire dossier absent");
  }

  async function creerDossier(send, { nom, juridiction, rg, partie, typeDossier, etape, precedent = "" }) {
    await ouvrirFormulaire(send);
    await setField(send, "dossier-nom", nom);
    await setField(send, "dossier-juridiction", juridiction);
    await setField(send, "dossier-rg", rg);
    await setField(send, "dossier-partie", partie);
    await setField(send, "dossier-type", typeDossier);
    await setField(send, "dossier-etape", etape);
    const attente = Date.now();
    while (Date.now() - attente < 25_000) {
      const pret = await evaluate(
        send,
        `(() => {
          const sel = document.getElementById("dossier-responsable");
          if (sel && sel.value) return true;
          const hid = document.querySelector("input[name=responsable_id]");
          return Boolean(hid && hid.value);
        })()`,
      );
      if (pret) break;
      await sleep(300);
    }
    await evaluate(
      send,
      `(() => { const n = document.querySelector("[data-testid=dossier-cree]"); if (n) n.textContent = ""; })()`,
    );
    await evaluate(send, `document.getElementById("dossier-nom")?.closest("form")?.requestSubmit()`);
    const debut = Date.now();
    while (Date.now() - debut < 45_000) {
      const cree = await evaluate(
        send,
        `document.querySelector("[data-testid=dossier-cree]")?.textContent ?? ""`,
      );
      const texte = String(cree).trim();
      if (/[0-9a-f-]{36}/i.test(texte) && texte !== precedent) return texte.match(/[0-9a-f-]{36}/i)[0];
      const ouvert = String(
        (await evaluate(
          send,
          `document.querySelector("[data-testid=ecran-dossier]")?.getAttribute("data-dossier-id") ?? ""`,
        )) ?? "",
      ).trim();
      if (/^[0-9a-f-]{36}$/i.test(ouvert) && ouvert !== precedent) return ouvert;
      await sleep(200);
    }
    throw new Error(`dossier ${rg} non créé`);
  }

  async function ouvrirDossier(send, id) {
    const deja = await evaluate(
      send,
      `document.querySelector("[data-testid=ecran-dossier]")?.getAttribute("data-dossier-id") === ${JSON.stringify(id)}`,
    );
    if (deja) return;
    await evaluate(
      send,
      `([...document.querySelectorAll("button")].find((b) => /^Dossiers$/u.test((b.textContent || "").trim())) || null)?.click()`,
    );
    const debut = Date.now();
    while (Date.now() - debut < 20_000) {
      const clicked = await evaluate(
        send,
        `(() => {
          const b = document.querySelector(${JSON.stringify(`[data-testid=liste-dossier][data-dossier-id="${id}"]`)});
          if (!b) return false;
          b.click();
          return true;
        })()`,
      );
      if (clicked) break;
      await sleep(300);
    }
    const fin = Date.now();
    while (Date.now() - fin < 15_000) {
      const ouvert = await evaluate(
        send,
        `document.querySelector("[data-testid=ecran-dossier]")?.getAttribute("data-dossier-id") === ${JSON.stringify(id)}`,
      );
      if (ouvert) return;
      await sleep(200);
    }
    throw new Error(`dossier ${id} non ouvert`);
  }

  async function texte(send, testid) {
    return String(
      (await evaluate(
        send,
        `document.querySelector(${JSON.stringify(`[data-testid=${testid}]`)})?.textContent ?? ""`,
      )) ?? "",
    );
  }

  async function apiJson(jeton, methode, chemin, corps) {
    const reponse = await fetch(`${api}${chemin}`, {
      method: methode,
      headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
      body: methode === "GET" || corps === undefined ? undefined : JSON.stringify(corps),
    });
    const texteReponse = await reponse.text();
    let json = null;
    try {
      json = texteReponse ? JSON.parse(texteReponse) : null;
    } catch {
      json = null;
    }
    return { status: reponse.status, json, texte: texteReponse };
  }

  async function assurerInstance() {
    const sante = await fetch(`${instanceUrl}/health`).catch(() => null);
    if (!sante?.ok) {
      const r = spawnSync(
        "docker",
        ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", "up", "-d", "--wait"],
        { cwd: racineInstance(), stdio: "inherit" },
      );
      if (r.status !== 0) fail(`docker compose up exit ${r.status ?? 1}`);
    }
  }

  return {
    root,
    poste,
    instanceUrl,
    api,
    marque,
    fail,
    ok,
    resetPostes,
    startApp,
    stopApp,
    adopterRelance,
    waitCdp,
    connectCdp,
    ouvrirPoste,
    evaluate,
    setField,
    ecranAuth,
    attendreEcran,
    coquePrete,
    deconnecter,
    ouvrirPalette,
    fermerPanneau,
    ouvrirReglages,
    seReconnecter,
    couperSynchro,
    saisirConnexion,
    login,
    creerDossier,
    ouvrirDossier,
    texte,
    apiJson,
    assurerInstance,
    fermer,
  };
}
