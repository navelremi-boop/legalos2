#!/usr/bin/env node
/**
 * Acceptation contrôleur — Référence de dossier (cahier § 3.4 et § 7.4), à l'écran de l'app Tauri :
 * « Un dossier créé hors ligne affiche « référence en attente » jusqu'à la synchronisation. »
 * Étiquette « Dossier 2026-042 » (§ 7.4) ; couleur de chemise jamais sans nom ni référence (§ 7.5).
 *
 * Coupure réelle (api + powersync en pause) : dossier créé sur le poste, ouvert depuis la liste →
 * étiquette, onglet et ligne de liste « Référence en attente » ; retour du réseau → référence serveur
 * dans l'étiquette (« Dossier AAAA-NNN ») et l'onglet. Captures dans target/controle-reference/.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { lieuxPoste } from "./lib/effacer-poste.mjs";
import { creerSession, racineInstance, sleep } from "./lib/poste-session.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const session = creerSession("reference-dossier-ecran");
const { fail, instanceUrl, stopApp, waitCdp, connectCdp, evaluate, setField } = session;
const marque = String(Date.now()).slice(-6);
const posteId = "r";
const port = "9242";
const captures = join(root, "target", "controle-reference");
const EN_ATTENTE = "Référence en attente";
/** Année-numéro historique, ou forme cabinet actuelle (un « / », ex. RN/26/20260983). */
const MOTIF = /^(?:\d{4}-\d{3,}|[^/\s]+\/\d{2}\/\d+)$/;

function normaliser(texte) {
  return String(texte ?? "")
    .replace(/[\u00a0\u202f]/g, " ")
    .trim();
}

async function attendre(send, expression, delai, libelle) {
  const debut = Date.now();
  while (Date.now() - debut < delai) {
    if (await evaluate(send, expression)) return;
    await sleep(250);
  }
  throw new Error(`délai dépassé : ${libelle}`);
}

async function ecranDossiers(send) {
  if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
  await evaluate(
    send,
    `([...document.querySelectorAll("button")].find((b) => /dossiers/i.test(b.textContent || "")) || null)?.click()`,
  );
  await sleep(400);
  if (!(await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`))) {
    await evaluate(
      send,
      `([...document.querySelectorAll("button")].find((b) => /nouveau dossier/i.test(b.textContent || "")) || null)?.click()`,
    );
  }
  await attendre(send, `Boolean(document.getElementById("dossier-nom"))`, 15_000, "écran Dossiers");
}

function compose(args) {
  return new Promise((resolve, reject) => {
    const enfant = spawn("docker", ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", ...args], {
      cwd: racineInstance(),
      stdio: "ignore",
    });
    enfant.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`compose ${args[0]}`))));
  });
}

function sqliteLocal(requete) {
  return new Promise((resolve, reject) => {
    const enfant = spawn(
      "python",
      ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute(sys.argv[2]).fetchall())", lieuxPoste(posteId).base, requete],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    enfant.stdout.on("data", (m) => {
      out += m.toString();
    });
    enfant.stderr.on("data", (m) => {
      err += m.toString();
    });
    enfant.on("exit", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.slice(-200)))));
  });
}

async function capture(send, nom) {
  const msg = await send("Page.captureScreenshot", { format: "png" });
  const donnees = msg.result?.data;
  if (!donnees) throw new Error(`capture ${nom}`);
  mkdirSync(captures, { recursive: true });
  const chemin = join(captures, `${nom}.png`);
  writeFileSync(chemin, Buffer.from(donnees, "base64"));
  console.log(`reference-dossier-ecran: capture ${chemin}`);
}

/** Onglet du dossier : dans la piste, sinon dans le menu « Dossiers ouverts supplémentaires ». */
async function lireEcran(send, nom) {
  const lirePiste = `JSON.stringify((() => {
    const o = [...document.querySelectorAll(".onglet-dossier")].find((n) => (n.querySelector(".onglet-dossier__nom")?.textContent || "").includes(${JSON.stringify(nom)}));
    return {
      etiquette: document.querySelector("[data-testid=etiquette-dossier] .etiquette-dossier__ref")?.textContent ?? null,
      largeur: window.innerWidth,
      piste: document.querySelectorAll(".onglet-dossier").length,
      onglet: o ? { classe: o.className, data: o.getAttribute("data-reference"), texte: o.querySelector(".onglet-dossier__ref")?.textContent ?? "" } : null,
    };
  })())`;
  const brut = JSON.parse(String(await evaluate(send, lirePiste)));
  let onglet = brut.onglet ? { ou: "piste", ...brut.onglet } : null;
  if (!onglet) {
    await evaluate(
      send,
      `(() => { const b = document.querySelector("[data-testid=onglets-overflow]"); if (b && b.getAttribute("aria-expanded") !== "true") b.click(); })()`,
    );
    await sleep(300);
    const item = JSON.parse(
      String(
        await evaluate(
          send,
          `JSON.stringify((() => { const b = [...document.querySelectorAll(".onglets-overflow__item")].find((n) => (n.textContent || "").includes(${JSON.stringify(nom)})); return b ? { data: b.getAttribute("data-reference"), texte: b.textContent } : null; })())`,
        ),
      ),
    );
    if (item) onglet = { ou: "menu", classe: "", ...item };
  }
  return {
    etiquette: normaliser(brut.etiquette),
    largeur: brut.largeur,
    piste: brut.piste,
    onglet: onglet ? { ...onglet, data: normaliser(onglet.data), texte: normaliser(onglet.texte) } : null,
  };
}

function ongletAffiche(ecran, libelle) {
  if (!ecran.onglet || ecran.onglet.data !== libelle) return false;
  return ecran.onglet.ou === "piste" ? ecran.onglet.texte === libelle : ecran.onglet.texte.startsWith(libelle);
}

const sante = await fetch(`${instanceUrl}/health`).catch(() => null);
if (!sante?.ok) {
  console.error("reference-dossier-ecran: FAIL — instance injoignable");
  process.exit(1);
}

session.resetPostes([posteId]);
const app = session.startApp(posteId, port, "dev");
let enPause = false;
try {
  await waitCdp(app);
  const { send, ws } = await connectCdp(port);
  await session.login(send, demoEmail, demoPassword, totpSecretB32, "Poste contrôle référence");
  await ecranDossiers(send);
  console.log("reference-dossier-ecran: connecté, écran Dossiers");

  // La liste Dossiers n'affiche que les 50 premiers noms (tri binaire SQLite) : le nom doit passer en tête.
  const nom = `A contrôle écran ${marque}`;
  await compose(["pause", "api", "powersync"]);
  enPause = true;
  await setField(send, "dossier-nom", nom);
  await setField(send, "dossier-juridiction", "TJ de Lyon");
  await setField(send, "dossier-rg", `RG${marque}E`);
  await setField(send, "dossier-partie", `Partie ${marque}`);
  await evaluate(send, `(() => { const n = document.querySelector("[data-testid=dossier-cree]"); if (n) n.textContent = ""; })()`);
  await evaluate(send, `document.getElementById("dossier-nom")?.closest("form")?.requestSubmit()`);
  await attendre(
    send,
    `/[0-9a-f-]{36}/i.test(document.querySelector("[data-testid=dossier-cree]")?.textContent ?? "")`,
    20_000,
    "création du dossier hors ligne",
  );
  const idDossier = String(
    await evaluate(send, `(document.querySelector("[data-testid=dossier-cree]")?.textContent ?? "").match(/[0-9a-f-]{36}/i)?.[0] ?? ""`),
  );
  const refLocale = await sqliteLocal(`SELECT reference FROM dossiers WHERE id = '${idDossier}'`);
  if (refLocale !== "[(None,)]") fail(`SQLite : référence NULL attendue hors ligne (${refLocale})`);
  console.log(`reference-dossier-ecran: dossier ${idDossier} créé hors ligne, SQLite NULL`);

  const trouverLigne = `[...document.querySelectorAll("[data-testid=liste-dossier]")].find((b) => (b.textContent || "").includes(${JSON.stringify(nom)}))`;
  await attendre(send, `Boolean(${trouverLigne})`, 15_000, "ligne du dossier dans la liste");
  const ligne = normaliser(await evaluate(send, `${trouverLigne}?.textContent ?? ""`));
  const ligneData = normaliser(await evaluate(send, `${trouverLigne}?.getAttribute("data-reference") ?? ""`));
  if (!ligne.startsWith(EN_ATTENTE) || ligneData !== EN_ATTENTE) {
    fail(`liste hors ligne : « ${EN_ATTENTE} » attendu (${ligne} | ${ligneData})`);
  }
  console.log(`reference-dossier-ecran: OK — liste : « ${ligne} »`);

  await evaluate(send, `${trouverLigne}?.click()`);
  await attendre(send, `Boolean(document.querySelector("[data-testid=etiquette-dossier]"))`, 10_000, "étiquette du dossier");
  await sleep(500);
  const horsLigne = await lireEcran(send, nom);
  console.log(
    `reference-dossier-ecran: fenêtre ${horsLigne.largeur} px, ${horsLigne.piste} onglet(s) dans la piste, onglet du dossier : ${horsLigne.onglet?.ou ?? "absent"}`,
  );
  await capture(send, "1-hors-ligne-reference-en-attente");
  if (horsLigne.etiquette !== EN_ATTENTE) fail(`étiquette hors ligne : « ${EN_ATTENTE} » attendu (${horsLigne.etiquette})`);
  if (!ongletAffiche(horsLigne, EN_ATTENTE)) {
    fail(`onglet hors ligne : « ${EN_ATTENTE} » attendu (${JSON.stringify(horsLigne.onglet)})`);
  }
  await sleep(3_000);
  const toujours = await lireEcran(send, nom);
  if (toujours.etiquette !== EN_ATTENTE || !ongletAffiche(toujours, EN_ATTENTE)) {
    fail(`référence apparue sans serveur (${JSON.stringify(toujours)})`);
  }
  console.log(`reference-dossier-ecran: OK — étiquette et onglet « ${EN_ATTENTE} » hors ligne (3 s plus tard aussi)`);

  await compose(["unpause", "api", "powersync"]);
  enPause = false;
  const debut = Date.now();
  let refServeur = "";
  let ecran = toujours;
  while (Date.now() - debut < 120_000) {
    const local = await sqliteLocal(`SELECT reference FROM dossiers WHERE id = '${idDossier}'`).catch(() => "");
    refServeur = /\('([^']+)',\)/.exec(local)?.[1] ?? "";
    if (refServeur === EN_ATTENTE) refServeur = "";
    if (refServeur) {
      ecran = await lireEcran(send, nom);
      if (ecran.etiquette === `Dossier ${refServeur}` && ongletAffiche(ecran, refServeur)) break;
    }
    await sleep(1_000);
  }
  await capture(send, "2-apres-synchronisation-reference-serveur");
  if (!MOTIF.test(refServeur)) fail(`référence serveur absente du SQLite après retour du réseau (${refServeur || "vide"})`);
  if (ecran.etiquette !== `Dossier ${refServeur}`) fail(`étiquette : « Dossier ${refServeur} » attendu (${ecran.etiquette})`);
  if (!ongletAffiche(ecran, refServeur)) fail(`onglet : « ${refServeur} » attendu (${JSON.stringify(ecran.onglet)})`);
  console.log(`reference-dossier-ecran: OK — étiquette « Dossier ${refServeur} » et onglet « ${refServeur} » après synchronisation`);
  ws.close();
  console.log("reference-dossier-ecran: OK");
} catch (err) {
  console.error(`reference-dossier-ecran: FAIL — ${err instanceof Error ? err.message : err}`);
  console.error(app.logTail());
  process.exitCode = 1;
} finally {
  if (enPause) await compose(["unpause", "api", "powersync"]).catch(() => undefined);
  await stopApp(app);
  session.fermer();
}
session.resetPostes([posteId]);
