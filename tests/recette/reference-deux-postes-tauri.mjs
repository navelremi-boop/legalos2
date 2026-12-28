#!/usr/bin/env node
/**
 * Deux postes Tauri créent des dossiers en même temps, dont hors ligne avec retour
 * de réseau simultané ; références distinctes, sans doublon ni trou.
 * S'inspire de j5-poste-tauri.mjs / j3-poste-tauri.mjs.
 * Usage : node tests/recette/reference-deux-postes-tauri.mjs
 */
import { spawn } from "node:child_process";
import { DEMO_CABINET_ID } from "../../apps/poste/src/sync/demoCabinet.ts";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { lieuxPoste } from "./lib/effacer-poste.mjs";
import { creerSession, racineInstance, sleep } from "./lib/poste-session.mjs";

const session = creerSession("reference-deux-postes");
const { fail, instanceUrl, api, stopApp, waitCdp, connectCdp, evaluate, setField } = session;
const marque = String(Date.now()).slice(-6);

async function login(send, nomAppareil) {
  await session.login(send, demoEmail, demoPassword, totpSecretB32, nomAppareil);
  await ouvrirFormulaireDossier(send);
}

async function ouvrirFormulaireDossier(send) {
  if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
  await evaluate(
    send,
    `([...document.querySelectorAll("button")].find((b) => /dossiers/i.test(b.textContent || "")) || null)?.click()`,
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

function compose(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", ...args], {
      cwd: racineInstance(),
      stdio: "ignore",
    });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`compose ${args[0]}`))));
  });
}

function sqliteLocal(id, requete) {
  const fichier = lieuxPoste(id).base;
  return new Promise((resolve, reject) => {
    const child = spawn(
      "python",
      ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute(sys.argv[2]).fetchall())", fichier, requete],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (m) => {
      out += m.toString();
    });
    child.stderr.on("data", (m) => {
      err += m.toString();
    });
    child.on("exit", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.slice(-200)))));
  });
}

async function creerDossier(send, { nom, rg, precedent = "" }) {
  await ouvrirFormulaireDossier(send);
  await setField(send, "dossier-nom", nom);
  await setField(send, "dossier-juridiction", "TJ de Lyon");
  await setField(send, "dossier-rg", rg);
  await setField(send, "dossier-partie", `Partie ${rg}`);
  await evaluate(send, `(() => { const n = document.querySelector("[data-testid=dossier-cree]"); if (n) n.textContent = ""; })()`);
  await evaluate(send, `document.getElementById("dossier-nom")?.closest("form")?.requestSubmit()`);
  const debut = Date.now();
  while (Date.now() - debut < 20_000) {
    const cree = await evaluate(send, `document.querySelector("[data-testid=dossier-cree]")?.textContent ?? ""`);
    const texte = String(cree).trim();
    if (/[0-9a-f-]{36}/i.test(texte) && texte !== precedent) return texte;
    await sleep(200);
  }
  throw new Error(`dossier ${rg} non créé`);
}

function extraireNumero(reference) {
  const chiffres = reference.match(/(\d+)\s*$/) ?? reference.match(/(\d+)/g);
  if (!chiffres) return null;
  const dernier = Array.isArray(chiffres) ? chiffres[chiffres.length - 1] : chiffres[1];
  const n = Number(dernier);
  return Number.isInteger(n) ? n : null;
}

function verifierSuite(references) {
  const uniques = [...new Set(references)];
  if (uniques.length !== references.length) {
    fail(`doublon parmi ${references.join(", ")}`);
  }
  const numeros = references.map((r) => extraireNumero(r)).filter((n) => n !== null);
  if (numeros.length !== references.length) {
    fail(`numéro illisible dans ${references.join(", ")}`);
  }
  const tries = [...numeros].sort((a, b) => a - b);
  for (let i = 1; i < tries.length; i += 1) {
    if (tries[i] !== tries[i - 1] + 1) {
      fail(`trou dans la suite ${tries.join(", ")} (${references.join(", ")})`);
    }
  }
}

const sante = await fetch(`${instanceUrl}/health`).catch(() => null);
if (!sante?.ok) fail("instance injoignable");

let jeton;
try {
  jeton = await demoAccessToken(api, "deux-postes-sonde");
} catch (err) {
  fail(`authentification API (${err instanceof Error ? err.message : err})`);
}
const sonde = await fetch(`${api}/cabinets/${DEMO_CABINET_ID}/reference`, {
  headers: { authorization: `Bearer ${jeton}`, accept: "application/json" },
});
if (sonde.status === 404) {
  fail("API personnalisée absente (GET /cabinets/{id}/reference → 404)");
}

session.resetPostes(["p", "q"]);
/** P via tauri dev ; Q = copie du binaire (un seul cargo, pas de conflit d'exe Windows). */
const posteP = session.startApp("p", "9272", "dev");
let posteQ;
let enPause = false;
try {
  await waitCdp(posteP);
  posteQ = session.startApp("q", "9273", "copie");
  await waitCdp(posteQ);
  const a = await connectCdp(posteP.port);
  const b = await connectCdp(posteQ.port);
  await login(a.send, "Poste P référence");
  await login(b.send, "Poste Q référence");
  console.log("reference-deux-postes: connectés");

  const [idEnLigneP, idEnLigneQ] = await Promise.all([
    creerDossier(a.send, { nom: `En ligne P ${marque}`, rg: `RG${marque}P` }),
    creerDossier(b.send, { nom: `En ligne Q ${marque}`, rg: `RG${marque}Q` }),
  ]);
  console.log(`reference-deux-postes: créations simultanées en ligne ${idEnLigneP} ${idEnLigneQ}`);

  await compose(["pause", "api", "powersync"]);
  enPause = true;
  const [idHorsP, idHorsQ] = await Promise.all([
    creerDossier(a.send, { nom: `Hors ligne P ${marque}`, rg: `RG${marque}HP`, precedent: idEnLigneP }),
    creerDossier(b.send, { nom: `Hors ligne Q ${marque}`, rg: `RG${marque}HQ`, precedent: idEnLigneQ }),
  ]);
  const horsP = await sqliteLocal("p", `SELECT reference FROM dossiers WHERE id = '${idHorsP}'`);
  const horsQ = await sqliteLocal("q", `SELECT reference FROM dossiers WHERE id = '${idHorsQ}'`);
  if (!/None/i.test(horsP) && horsP !== "[(None,)]") fail(`P hors ligne devrait être NULL (${horsP})`);
  if (!/None/i.test(horsQ) && horsQ !== "[(None,)]") fail(`Q hors ligne devrait être NULL (${horsQ})`);
  console.log("reference-deux-postes: dossiers hors ligne, références NULL");

  await compose(["unpause", "api", "powersync"]);
  enPause = false;

  const ids = [idEnLigneP, idEnLigneQ, idHorsP, idHorsQ];
  const debut = Date.now();
  const refs = new Map();
  while (Date.now() - debut < 180_000) {
    for (const [posteId, dossierId] of [
      ["p", idEnLigneP],
      ["q", idEnLigneQ],
      ["p", idHorsP],
      ["q", idHorsQ],
    ]) {
      const local = await sqliteLocal(posteId, `SELECT reference FROM dossiers WHERE id = '${dossierId}'`).catch(
        () => "",
      );
      const m = /'([^']+)'/.exec(local);
      if (m && m[1] && m[1] !== "None") refs.set(dossierId, m[1]);
    }
    if (refs.size === ids.length) break;
    await sleep(1_000);
  }
  if (refs.size !== ids.length) {
    fail(`références manquantes après retour réseau (${[...refs.entries()].join(" ; ")})`);
  }
  const references = ids.map((id) => refs.get(id));
  verifierSuite(references);
  console.log(`reference-deux-postes: OK — ${references.join(", ")}`);
  a.ws.close();
  b.ws.close();
  console.log("reference-deux-postes: OK");
} catch (err) {
  console.error(`reference-deux-postes: FAIL — ${err instanceof Error ? err.message : err}`);
  console.error(posteP.logTail());
  console.error(posteQ?.logTail?.() ?? "");
  process.exitCode = 1;
} finally {
  if (enPause) await compose(["unpause", "api", "powersync"]).catch(() => undefined);
  await stopApp(posteP);
  await stopApp(posteQ);
}
session.fermer();
session.resetPostes(["p", "q"]);
