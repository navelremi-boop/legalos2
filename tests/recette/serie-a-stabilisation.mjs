#!/usr/bin/env node
/**
 * Stabilisation — séries A1 / A2 (consigne architecte 10/12/2026) et série B (critère du jalon).
 *
 * Usage :
 *   node tests/recette/serie-a-stabilisation.mjs --a1
 *   node tests/recette/serie-a-stabilisation.mjs --a2
 *   node tests/recette/serie-a-stabilisation.mjs --b
 *
 * A1 : 15 passes exploitables, tas pleine page actif (IFEO GlobalFlag 0x02000000).
 * A2 : 15 passes exploitables, tas pleine page désactivé (vérifié).
 * B  : consigne de l'architecte du 22/12/2026 : 45 passes de j11-connexion-boites, sans tas pleine page, filet cdb
 *      attaché (sans LEGALOS_POSTE_IMAGE_IFEO). Au premier crash : analyse du cliché, .mission/BLOQUEE, arrêt.
 *      Le tas se désactive à la main, en administrateur : gflags /p /disable legal-os-poste.exe
 *
 * Règles :
 * - avant chaque passe : IFEO + LocalDumps vérifiés ; sinon la passe n'est pas lancée ;
 * - sortie complète d'une passe dans un fichier dédié ;
 * - crash jugé sur code(s) POSTE_EXIT (unsigned ≥ 0x80000000) et/ou cliché nouveau — jamais sur un texte ;
 * - échec d'environnement rejoué, ne compte pas ; la série vise 15 passes exploitables ;
 * - chaque cliché nouveau : cdb !analyze ; sortie complète + pile résumée.
 *
 * Pendant toute la durée : aucun autre sous-agent, recette ni CI locale (§ 4.7).
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const racine = join(dirname(fileURLToPath(import.meta.url)), "../..");
const args = new Set(process.argv.slice(2));
const modeA1 = args.has("--a1");
const modeA2 = args.has("--a2");
const modeB = args.has("--b");
if ([modeA1, modeA2, modeB].filter(Boolean).length !== 1) {
  console.error("usage: node tests/recette/serie-a-stabilisation.mjs --a1 | --a2 | --b");
  process.exit(2);
}

const serie = modeA1 ? "A1" : modeA2 ? "A2" : "B";
const cibleExploitable = modeB ? 45 : 15;
const scenario = "j11-connexion-boites";
const timeoutPasseMs = 900_000;
const dumpsDir = process.env.LEGALOS_CLICHES_POSTE ?? "C:\\Users\\PC\\CrashDumps\\legal-os-poste";
const cdb =
  process.env.LEGALOS_CDB ?? "C:\\Program Files (x86)\\Windows Kits\\10\\Debuggers\\x64\\cdb.exe";
const gflags =
  process.env.LEGALOS_GFLAGS ??
  "C:\\Program Files (x86)\\Windows Kits\\10\\Debuggers\\x64\\gflags.exe";
const dossierSerie = join(racine, ".mission", `serie-${serie.toLowerCase()}`);
const journalSerie = join(dossierSerie, "journal.txt");
const symboles =
  process.env.LEGALOS_SERIE_SYMBOLES ?? join(racine, "target-recette", "debug");

mkdirSync(dossierSerie, { recursive: true });
writeFileSync(journalSerie, "", "utf8");

function log(ligne) {
  const t = `${new Date().toISOString()} ${ligne}\n`;
  appendFileSync(journalSerie, t, "utf8");
  process.stdout.write(t);
}

function regQuery(chemin, valeur) {
  const r = spawnSync("reg", ["query", chemin, "/v", valeur], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (r.status !== 0) return null;
  const m = String(r.stdout ?? "").match(new RegExp(`${valeur}\\s+REG_\\w+\\s+(\\S+)`, "i"));
  return m ? m[1] : null;
}

function verifierIfeo(attendreActif) {
  const cle =
    "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\legal-os-poste.exe";
  const globalFlag = regQuery(cle, "GlobalFlag");
  const pageHeapFlags = regQuery(cle, "PageHeapFlags");
  const actif =
    globalFlag !== null &&
    (parseInt(globalFlag, 16) & 0x02000000) === 0x02000000 &&
    pageHeapFlags !== null;
  return {
    ok: attendreActif ? actif : !actif,
    globalFlag,
    pageHeapFlags,
    actif,
  };
}

function verifierLocalDumps() {
  const cle =
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\Windows Error Reporting\\LocalDumps\\legal-os-poste.exe";
  const dumpType = regQuery(cle, "DumpType");
  const dumpFolder = regQuery(cle, "DumpFolder");
  const typeOk = dumpType === "0x2" || dumpType === "2";
  const dossier = dumpFolder ? dumpFolder.replace(/%([^%]+)%/g, (_, n) => process.env[n] ?? `%${n}%`) : null;
  const dossierOk = Boolean(dossier && existsSync(dossier));
  return { ok: typeOk && dossierOk, dumpType, dumpFolder: dossier ?? dumpFolder };
}

function listerDumps(dossier) {
  if (!existsSync(dossier)) return [];
  return readdirSync(dossier)
    .filter((n) => n.toLowerCase().endsWith(".dmp"))
    .map((n) => {
      const p = join(dossier, n);
      return { nom: n, chemin: p, mtimeMs: statSync(p).mtimeMs };
    });
}

function dumpsNouveaux(avant, apres) {
  const connus = new Set(avant.map((d) => d.chemin));
  return apres.filter((d) => !connus.has(d.chemin));
}

function instanceOk() {
  const urls = [
    process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8088",
    "http://127.0.0.1:8088",
  ];
  for (const base of [...new Set(urls)]) {
    const r = spawnSync(
      "node",
      ["-e", `fetch('${base}/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`],
      { cwd: racine, encoding: "utf8", windowsHide: true, timeout: 15_000 },
    );
    if (r.status === 0) return { ok: true, base };
  }
  return { ok: false, base: null };
}

function portsImapOk() {
  // j11-connexion-boites : Dovecot imap-test 1143 ; OAuth 18766/18767
  const script = `
$ports=@(1143);
$bad=@();
foreach($p in $ports){
  try {
    $c=New-Object System.Net.Sockets.TcpClient;
    $iar=$c.BeginConnect('127.0.0.1',$p,$null,$null);
    $ok=$iar.AsyncWaitHandle.WaitOne(1500,$false);
    if(-not $ok){ $bad+=$p } else { $c.EndConnect($iar) | Out-Null }
    $c.Close();
  } catch { $bad+=$p }
}
if($bad.Count -gt 0){ 'FAIL '+($bad -join ','); exit 1 } else { 'OK'; exit 0 }
`;
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
  });
  return r.status === 0;
}

function assurerImapTest() {
  const r = spawnSync(
    "docker",
    ["compose", "-f", "instance/imap-test/docker-compose.yml", "up", "-d", "--wait"],
    { cwd: racine, encoding: "utf8", windowsHide: true, timeout: 180_000 },
  );
  return r.status === 0;
}

function parserPosteExits(sortie) {
  const exits = [];
  for (const ligne of sortie.split(/\r?\n/u)) {
    const m = /POSTE_EXIT code=(-?\d+) unsigned=(0x[0-9a-fA-F]+) pid=(\d+) image=(\S+)/u.exec(ligne);
    if (!m) continue;
    const unsigned = Number.parseInt(m[2], 16);
    exits.push({
      code: Number(m[1]),
      unsigned,
      hex: m[2],
      pid: m[3],
      image: m[4],
      anormal: unsigned >= 0x80000000,
    });
  }
  return exits;
}

function analyserDump(cheminDump, fichierAnalyse) {
  if (!existsSync(cdb)) {
    writeFileSync(fichierAnalyse, `cdb introuvable (${cdb})\n`, "utf8");
    return { ok: false, resume: "cdb introuvable" };
  }
  const cmd = `!analyze -v; .ecxr; kb 50; q`;
  const r = spawnSync(
    cdb,
    ["-z", cheminDump, "-y", symboles, "-c", cmd],
    { encoding: "utf8", windowsHide: true, timeout: 300_000, maxBuffer: 20 * 1024 * 1024 },
  );
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  writeFileSync(fichierAnalyse, out, "utf8");
  const lignes = out
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const pile = [];
  for (const l of lignes) {
    if (/^(Child-SP|RetAddr|#\s*\d+|STACK_TEXT|FAILURE_BUCKET_ID|MODULE_NAME|IMAGE_NAME|PROCESS_NAME|EXCEPTION_CODE|Bugcheck)/i.test(l)) {
      pile.push(l.slice(0, 200));
    } else if (/\b(powersync|legal_os_poste|sqlite|ntdll|Rtl)/i.test(l) && pile.length < 40) {
      pile.push(l.slice(0, 200));
    }
    if (pile.length >= 40) break;
  }
  const resume = pile.slice(0, 25).join(" | ") || `analyse exit=${r.status} (voir ${fichierAnalyse})`;
  return { ok: r.status === 0 || pile.length > 0, resume };
}

/** 0xC0000354 : sortie typique du filet cdb (hors corruption) — ignorée sans cliché nouveau. */
const CODE_FILET_CDB = 0xc0000354;

/** Marqueurs du filet (série B) : une passe sans filet attaché ne mesure rien. */
function lireFilet(sortie) {
  const marques = [...sortie.matchAll(/^FILET_CDB pid=\d+ attache=([01]) exception=([01])/gmu)];
  return {
    attache: marques.length > 0 && marques.every((m) => m[1] === "1"),
    exception: marques.some((m) => m[2] === "1"),
  };
}

function classerPasse({ status, signal, timedOut, exits, nouveaux, envAvant }) {
  if (!envAvant.ok) return "environnement";
  if (timedOut || signal === "SIGTERM") return "delai";
  const exitsCrash = exits.filter((e) => e.anormal && e.unsigned !== CODE_FILET_CDB);
  if (nouveaux.length > 0 || exitsCrash.length > 0) return "crash";
  if (status === 0) return "reussie";
  // Échec d'assertion / autre : exploitable pour la mesure de crashs (pas un crash).
  return "echec_recette";
}

/** Environnement d'une passe : la série B se joue au filet cdb, les séries A sur l'image visée par IFEO. */
function envPasse(base) {
  const env = { ...process.env, LEGALOS_INSTANCE_URL: base, CARGO_TARGET_DIR: join(racine, "target-recette") };
  delete env.LEGALOS_SANS_FILET;
  if (modeB) delete env.LEGALOS_POSTE_IMAGE_IFEO;
  else env.LEGALOS_POSTE_IMAGE_IFEO = "1";
  return env;
}

function bloquer(motif) {
  mkdirSync(join(racine, ".mission"), { recursive: true });
  writeFileSync(join(racine, ".mission", "BLOQUEE"), `${new Date().toISOString()} ${motif}\n`, "utf8");
  log(`BLOQUEE : ${motif}`);
}

async function main() {
  log(`série ${serie} démarre — cible ${cibleExploitable} passes exploitables (${scenario})`);
  log(`dumps=${dumpsDir} symboles=${symboles} cdb=${cdb}`);

  if (modeA2) {
    if (!existsSync(gflags)) {
      log(`BLOQUEE : gflags introuvable (${gflags}) — A2 exige désactivation du tas`);
      process.exit(3);
    }
    log("A2 : tentative gflags /p /disable legal-os-poste.exe (élévation éventuelle)");
    const dis = spawnSync(gflags, ["/p", "/disable", "legal-os-poste.exe"], {
      encoding: "utf8",
      windowsHide: true,
    });
    log(`gflags disable exit=${dis.status} out=${String(dis.stdout ?? "").slice(0, 200)} err=${String(dis.stderr ?? "").slice(0, 200)}`);
  }
  if (modeB && !existsSync(cdb)) {
    log(`passe non lancée : cdb introuvable (${cdb}), le filet de la série B est impossible`);
    process.exit(3);
  }

  const ifeoAttendu = modeA1;
  const compteurs = { reussie: 0, crash: 0, delai: 0, environnement: 0, echec_recette: 0 };
  const pilesCrash = [];
  let exploitable = 0;
  let tentative = 0;

  while (exploitable < cibleExploitable) {
    tentative += 1;
    if (tentative > cibleExploitable * 4) {
      log(`arrêt : trop de tentatives (${tentative}) pour ${cibleExploitable} exploitables`);
      break;
    }

    const ifeo = verifierIfeo(ifeoAttendu);
    const dumpsCfg = verifierLocalDumps();
    log(
      `avant passe t${tentative} : IFEO actif=${ifeo.actif} GlobalFlag=${ifeo.globalFlag} PageHeapFlags=${ifeo.pageHeapFlags} ok=${ifeo.ok} ; LocalDumps DumpType=${dumpsCfg.dumpType} dossier=${dumpsCfg.dumpFolder} ok=${dumpsCfg.ok}`,
    );
    if (!ifeo.ok || !dumpsCfg.ok) {
      log(
        `passe non lancée : prérequis manquants (IFEO attendu actif=${ifeoAttendu} obtenu=${ifeo.actif} ; LocalDumps ok=${dumpsCfg.ok})`,
      );
      if (!ifeoAttendu && ifeo.actif) {
        log("tas pleine page actif : en administrateur, gflags /p /disable legal-os-poste.exe");
      }
      process.exit(3);
    }

    const sante = instanceOk();
    if (!sante.ok) {
      log(`environnement : instance injoignable — attente / remonte`);
      compteurs.environnement += 1;
      spawnSync(
        "docker",
        ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", "up", "-d", "--wait", "api"],
        { cwd: racine, encoding: "utf8", windowsHide: true, timeout: 180_000 },
      );
      continue;
    }
    if (!portsImapOk()) {
      log(`environnement : IMAP 1143 indisponible — remonte imap-test`);
      compteurs.environnement += 1;
      assurerImapTest();
      continue;
    }

    const nExploitable = exploitable + 1;
    const fichierPasse = join(dossierSerie, `passe-${String(nExploitable).padStart(2, "0")}-t${tentative}.log`);
    const dumpsAvant = listerDumps(dumpsCfg.dumpFolder ?? dumpsDir);
    const t0 = Date.now();
    log(`lance passe exploitable ${nExploitable}/${cibleExploitable} (tentative ${tentative}) → ${fichierPasse}`);

    const r = spawnSync("node", [`tests/recette/${scenario}.mjs`, "--build"], {
      cwd: racine,
      encoding: "utf8",
      windowsHide: true,
      timeout: timeoutPasseMs,
      maxBuffer: 32 * 1024 * 1024,
      env: envPasse(sante.base ?? "http://127.0.0.1:8088"),
    });
    const duree = Math.round((Date.now() - t0) / 1000);
    const timedOut = r.error && r.error.code === "ETIMEDOUT";
    const sortie = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    writeFileSync(fichierPasse, sortie, "utf8");

    const exits = parserPosteExits(sortie);
    const dumpsApres = listerDumps(dumpsCfg.dumpFolder ?? dumpsDir);
    const nouveaux = dumpsNouveaux(dumpsAvant, dumpsApres);
    const filet = lireFilet(sortie);

    // Si la recette a planté faute d'environnement en cours de passe
    const envEnCours =
      /instance injoignable|ECONNREFUSED|EADDRINUSE|docker|port .* (occup|indispon)/i.test(sortie) &&
      r.status !== 0 &&
      exits.every((e) => !e.anormal) &&
      nouveaux.length === 0;

    let classe = classerPasse({
      status: r.status,
      signal: r.signal,
      timedOut,
      exits,
      nouveaux,
      envAvant: { ok: true },
    });
    if (envEnCours) classe = "environnement";
    if (modeB && !filet.attache) classe = "environnement";
    // Un crash constaté reste un crash, quel que soit le reste de la passe.
    if (nouveaux.length > 0 || (modeB && filet.exception)) classe = "crash";

    if (classe === "environnement") {
      compteurs.environnement += 1;
      log(
        `passe t${tentative} ENVIRONNEMENT (ne compte pas) exit=${r.status} duree=${duree}s filet=${filet.attache ? 1 : 0} exits=${JSON.stringify(exits)} dumps_nouveaux=${nouveaux.length}`,
      );
      continue;
    }

    exploitable += 1;
    compteurs[classe] = (compteurs[classe] ?? 0) + 1;
    log(
      `passe ${exploitable}/${cibleExploitable} classe=${classe} exit=${r.status} duree=${duree}s filet=${filet.attache ? 1 : 0} exits=${JSON.stringify(exits)} dumps_nouveaux=${nouveaux.map((d) => d.nom).join(",") || 0}`,
    );

    for (const dump of nouveaux) {
      const analysePath = join(dossierSerie, `analyse-${dump.nom}.txt`);
      const { resume } = analyserDump(dump.chemin, analysePath);
      pilesCrash.push({ passe: exploitable, dump: dump.nom, resume });
      log(`cdb ${dump.nom} : ${resume.slice(0, 800)}`);
      writeFileSync(join(dossierSerie, `pile-passe-${exploitable}.txt`), resume, "utf8");
    }

    if (modeB && classe === "crash") {
      bloquer(
        `série B, passe ${exploitable} : crash du poste (cliché ${nouveaux.map((d) => d.nom).join(",") || "aucun"}), sortie ${fichierPasse}`,
      );
      break;
    }
  }

  log(
    `série ${serie} fin — exploitables=${exploitable} reussie=${compteurs.reussie} crash=${compteurs.crash} delai=${compteurs.delai} echec_recette=${compteurs.echec_recette} environnement_rejoues=${compteurs.environnement}`,
  );
  for (const p of pilesCrash) {
    log(`pile crash passe ${p.passe} (${p.dump}) : ${p.resume.slice(0, 500)}`);
  }

  const resumeJson = {
    serie,
    exploitables: exploitable,
    compteurs,
    pilesCrash,
  };
  writeFileSync(join(dossierSerie, "resume.json"), JSON.stringify(resumeJson, null, 2), "utf8");
  process.exit(exploitable < cibleExploitable || (modeB && compteurs.crash > 0) ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
