/**
 * J3 — deux postes Tauri, coupure réelle (services api et powersync arrêtés).
 * Une session gardée s'ouvre seule, services arrêtés compris, et sa file part d'elle-même au retour des services.
 * Ne journalise aucun secret.
 */
import { spawn, spawnSync } from "node:child_process";
import { DEMO_CABINET_ID } from "../../apps/poste/src/sync/demoCabinet.ts";
import { attendrePage, cliquer } from "./lib/cliquer.mjs";
import { demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, racineInstance, sleep, sqlServeur } from "./lib/poste-session.mjs";

const instanceRoot = racineInstance();
const session = creerSession("j3-poste");
const { fail, stopApp, waitCdp, connectCdp, evaluate, setField, ouvrirReglages, instanceUrl } = session;
const marque = String(Date.now()).slice(-6);
const nomHorsLigne = `Hors ligne ${marque}`;
const nomFusion = `Nom fusion ${marque}`;
const slugFusion = `slugf${marque}`;
const nomConflitA = `Conflit A ${marque}`;
const nomConflitB = `Conflit B ${marque}`;
const slugCoupure = `coupure${marque}`;

const lancerPoste = (id) => session.startApp(id, id === "a" ? "9222" : "9232");
const login = (send, nomAppareil) => session.login(send, demoEmail, demoPassword, totpSecretB32, nomAppareil);

/** Un échec ne laisse jamais l'instance arrêtée ou en pause. */
process.on("exit", (code) => {
  if (code === 0) return;
  for (const action of ["unpause", "start"]) {
    spawnSync("docker", ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", action, "api", "powersync"], {
      cwd: instanceRoot,
      stdio: "ignore",
    });
  }
});

/** Le poste n'a plus rien à envoyer et porte le cabinet du serveur : il peut être arrêté. */
async function attendreAligne(send) {
  const debut = Date.now();
  let vu = "";
  while (Date.now() - debut < 90_000) {
    const serveur = await sqlServeur(`SELECT nom || '|' || slug FROM cabinets WHERE id = '${DEMO_CABINET_ID}'`);
    vu = await evaluate(
      send,
      `(async () => {
        const [file] = await window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud");
        const [cabinet] = await window.__legalosRecette.lireSqlite("SELECT nom || '|' || slug AS v FROM cabinets LIMIT 1");
        return String(file?.n) + ' ' + String(cabinet?.v);
      })()`,
    );
    if (vu === `0 ${serveur}`) return;
    await sleep(500);
  }
  throw new Error(`poste non aligné sur le serveur (file et cabinet locaux : ${vu})`);
}

async function attendreCoque(send, ms = 60_000) {
  const debut = Date.now();
  while (Date.now() - debut < ms) {
    const ok = await evaluate(
      send,
      `Boolean(document.querySelector("[data-testid=barre-haut],[data-testid=ecran-journee],[data-testid=ecran-reglages]"))`,
    );
    if (ok) return;
    await sleep(200);
  }
  throw new Error("coque absente");
}

async function nomAffiche(send) {
  await ouvrirReglages(send);
  const debut = Date.now();
  while (Date.now() - debut < 30_000) {
    const vu = String(
      (await evaluate(send, `document.getElementById("cabinet-nom")?.value ?? ""`)) ?? "",
    );
    if (vu) return vu;
    await ouvrirReglages(send);
    await sleep(300);
  }
  return "";
}

async function attendreSql(requete, attendu) {
  const start = Date.now();
  let vu = "";
  while (Date.now() - start < 60_000) {
    vu = await sqlServeur(requete);
    if (vu === attendu) return vu;
    await sleep(500);
  }
  throw new Error(`sql ${vu || "vide"} ≠ ${attendu}`);
}

async function editer(send, id, valeur) {
  await attendreCoque(send);
  await ouvrirReglages(send);
  await cliquer(send, "[data-testid=reglages-section-cabinet]");
  await attendrePage(send, `${id} absent`, `document.getElementById(${JSON.stringify(id)}) !== null`, 20_000);
  await setField(send, id, valeur);
  await cliquer(send, "#reglages-cabinet button[type=submit]", { delaiMs: 15_000 });
  // L'écriture est dans la base locale avant l'arrêt du poste : sinon l'essai ne dirait rien de sa conservation.
  const colonne = id === "cabinet-nom" ? "nom" : "slug";
  const debut = Date.now();
  while ((await evaluate(send, `window.__legalosRecette.lireSqlite("SELECT ${colonne} AS v FROM cabinets LIMIT 1").then((r) => r[0]?.v)`)) !== valeur) {
    if (Date.now() - debut > 10_000) throw new Error(`${id} : saisie absente de la base locale`);
    await sleep(100);
  }
}

function compose(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", ...args],
      { cwd: instanceRoot, stdio: "ignore" },
    );
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`compose ${args[0]}`))));
  });
}

const sante = await fetch(`${instanceUrl}/health`).catch(() => null);
if (!sante?.ok) fail("instance injoignable");
session.resetPostes(["a", "b"]);
console.log("j3-poste: bases locales a/b réinitialisées");

const posteA = lancerPoste("a");
try {
  await waitCdp(posteA);
  const pageA = await connectCdp(posteA.port);
  await login(pageA.send, "Poste recette A");
  const initial = await nomAffiche(pageA.send);
  if (!initial) fail("nom initial absent sur A");
  pageA.ws.close();
  console.log("j3-poste: A synchronisé");

  await compose(["stop", "api", "powersync"]);
  const pageCut = await connectCdp(posteA.port);
  await editer(pageCut.send, "cabinet-nom", nomHorsLigne);
  pageCut.ws.close();
  await stopApp(posteA);

  const posteA2 = lancerPoste("a");
  try {
    await waitCdp(posteA2);
    const pageRestart = await connectCdp(posteA2.port);
    await attendreCoque(pageRestart.send);
    const start = Date.now();
    let vu = "";
    while (Date.now() - start < 30_000) {
      vu = await nomAffiche(pageRestart.send);
      if (vu === nomHorsLigne) break;
      await sleep(300);
    }
    pageRestart.ws.close();
    if (vu !== nomHorsLigne) fail(`nom perdu au redémarrage (${vu || "vide"})`);
    console.log("j3-poste: modification conservée après redémarrage hors ligne");
    await stopApp(posteA2);
  } catch (err) {
    console.error(posteA2.logTail());
    await stopApp(posteA2);
    throw err;
  }
} catch (err) {
  console.error(posteA.logTail());
  await stopApp(posteA);
  await compose(["start", "api", "powersync"]).catch(() => undefined);
  fail(err instanceof Error ? err.message : "parcours");
}
await compose(["start", "api", "powersync"]);
const retour = Date.now();
while (Date.now() - retour < 60_000) {
  const reponse = await fetch(`${instanceUrl}/health`).catch(() => null);
  if (reponse?.ok) break;
  await sleep(500);
}
console.log("j3-poste: services relancés");

const posteA3 = lancerPoste("a");
try {
  await waitCdp(posteA3);
  const pageA = await connectCdp(posteA3.port);
  await login(pageA.send, "Poste recette A");
  pageA.ws.close();
  const ecrit = Date.now();
  let nomServeur = "";
  while (Date.now() - ecrit < 60_000) {
    nomServeur = await sqlServeur(`SELECT nom FROM cabinets WHERE id = '${DEMO_CABINET_ID}'`);
    if (nomServeur === nomHorsLigne) break;
    await sleep(500);
  }
  await stopApp(posteA3);
  if (nomServeur !== nomHorsLigne) {
    console.error(posteA3.logTail());
    fail(`l'API n'a pas enregistré le nom (${nomServeur || "vide"})`);
  }
} catch (err) {
  console.error(posteA3.logTail());
  await stopApp(posteA3);
  fail(err instanceof Error ? err.message : "reprise A");
}

const posteB = lancerPoste("b");
try {
  await waitCdp(posteB);
  const pageB = await connectCdp(posteB.port);
  await login(pageB.send, "Poste recette B");
  const attente = Date.now();
  let vuB = "";
  while (Date.now() - attente < 90_000) {
    vuB = await nomAffiche(pageB.send);
    if (vuB === nomHorsLigne) break;
    await sleep(500);
  }
  pageB.ws.close();
  if (vuB !== nomHorsLigne) fail(`poste B n'a pas reçu le nom (${vuB || "vide"})`);
  console.log("j3-poste: OK — modification hors ligne visible sur B");
  pageB.ws = pageB.ws;
} catch (err) {
  console.error(posteA3.logTail());
  console.error(posteB.logTail());
  await stopApp(posteB);
  fail(err instanceof Error ? err.message : "reprise B");
}
await stopApp(posteB);

await compose(["stop", "api", "powersync"]);
const fusionA = lancerPoste("a");
try {
  await waitCdp(fusionA);
  const page = await connectCdp(fusionA.port);
  await attendreCoque(page.send);
  await editer(page.send, "cabinet-nom", nomFusion);
  page.ws.close();
} finally {
  await stopApp(fusionA);
}
const fusionB = lancerPoste("b");
try {
  await waitCdp(fusionB);
  const page = await connectCdp(fusionB.port);
  await attendreCoque(page.send);
  await editer(page.send, "cabinet-slug", slugFusion);
  page.ws.close();
} finally {
  await stopApp(fusionB);
}
await compose(["start", "api", "powersync"]);
await attendreSql("SELECT 1", "1");
for (const id of ["a", "b"]) {
  const poste = lancerPoste(id);
  try {
    await waitCdp(poste);
    const page = await connectCdp(poste.port);
    await login(page.send, `Poste fusion ${id}`);
    await attendreAligne(page.send);
    page.ws.close();
  } finally {
    await stopApp(poste);
  }
}
await attendreSql(
  `SELECT nom || '|' || slug FROM cabinets WHERE id = '${DEMO_CABINET_ID}'`,
  `${nomFusion}|${slugFusion}`,
);
// § 3.4.2 — fusion par champ : chaque écriture journalisée porte un seul champ modifié.
const journalNomFusion = await sqlServeur(
  `SELECT champ || '|' || COUNT(*)::text FROM journal_modifications
   WHERE valeur_appliquee = '${nomFusion.replace(/'/g, "''")}'
   GROUP BY champ`,
);
const journalSlugFusion = await sqlServeur(
  `SELECT champ || '|' || COUNT(*)::text FROM journal_modifications
   WHERE valeur_appliquee = '${slugFusion.replace(/'/g, "''")}'
   GROUP BY champ`,
);
if (journalNomFusion !== "nom|1") {
  fail(`écriture nom non atomique par champ (${journalNomFusion || "vide"})`);
}
if (journalSlugFusion !== "slug|1") {
  fail(`écriture slug non atomique par champ (${journalSlugFusion || "vide"})`);
}
const croisementFusion = await sqlServeur(
  `SELECT COUNT(*) FROM journal_modifications
   WHERE (valeur_appliquee = '${nomFusion.replace(/'/g, "''")}' AND champ <> 'nom')
      OR (valeur_appliquee = '${slugFusion.replace(/'/g, "''")}' AND champ <> 'slug')`,
);
if (Number(croisementFusion) !== 0) {
  fail(`enregistrement remplacé en entier (croisements journal=${croisementFusion})`);
}
console.log("j3-poste: OK — les deux champs survivent (écritures par champ)");

for (const id of ["a", "b"]) {
  const poste = lancerPoste(id);
  try {
    await waitCdp(poste);
    const page = await connectCdp(poste.port);
    await login(page.send, `Poste aligné ${id}`);
    await attendreAligne(page.send);
    page.ws.close();
  } finally {
    await stopApp(poste);
  }
}

await compose(["stop", "api", "powersync"]);
for (const [id, valeur] of [
  ["a", nomConflitA],
  ["b", nomConflitB],
]) {
  const poste = lancerPoste(id);
  try {
    await waitCdp(poste);
    const page = await connectCdp(poste.port);
    await editer(page.send, "cabinet-nom", valeur);
    page.ws.close();
  } finally {
    await stopApp(poste);
  }
}
await compose(["start", "api", "powersync"]);
const conflitsAvant = Number(
  await sqlServeur("SELECT COUNT(*) FROM journal_modifications WHERE champ = 'nom' AND conflit"),
);
for (const id of ["a", "b"]) {
  const poste = lancerPoste(id);
  try {
    await waitCdp(poste);
    const page = await connectCdp(poste.port);
    await login(page.send, `Poste conflit ${id}`);
    await attendreAligne(page.send);
    page.ws.close();
  } finally {
    await stopApp(poste);
  }
}
const conflitsApres = Number(
  await attendreSql(
    `SELECT CASE WHEN (SELECT COUNT(*) FROM journal_modifications WHERE champ = 'nom' AND conflit) >= ${conflitsAvant + 1} THEN '${conflitsAvant + 1}' ELSE '' END`,
    String(conflitsAvant + 1),
  ),
);
if (conflitsApres < conflitsAvant + 1) fail(`conflit non journalisé (${conflitsAvant} → ${conflitsApres})`);
// B synchronise après A → dernière écriture = nomConflitB ; la valeur remplacée doit être journalisée.
await attendreSql(`SELECT nom FROM cabinets WHERE id = '${DEMO_CABINET_ID}'`, nomConflitB);
const journalConflit = await sqlServeur(
  `SELECT valeur_remplacee || '|' || valeur_appliquee || '|' || revision_base::text
   FROM journal_modifications
   WHERE champ = 'nom' AND conflit
   ORDER BY revision_appliquee DESC
   LIMIT 1`,
);
const attenduJournal = `${nomConflitA}|${nomConflitB}|`;
if (!journalConflit.startsWith(attenduJournal)) {
  fail(`journal conflit inattendu (${journalConflit || "vide"})`);
}
const revisionBase = Number(journalConflit.slice(attenduJournal.length));
if (!Number.isFinite(revisionBase) || revisionBase < 1) {
  fail(`revision_base absente ou invalide (${journalConflit})`);
}
const posteConflit = lancerPoste("a");
try {
  await waitCdp(posteConflit);
  const page = await connectCdp(posteConflit.port);
  await login(page.send, "Poste conflit signal");
  const debut = Date.now();
  let vu = false;
  while (Date.now() - debut < 90_000) {
    await ouvrirReglages(page.send);
    vu = Boolean(await evaluate(page.send, `Boolean(document.querySelector("[data-testid=conflit-sync]"))`));
    if (vu) break;
    await sleep(500);
  }
  page.ws.close();
  if (!vu) fail("conflit non signalé dans l'app");
} finally {
  await stopApp(posteConflit);
}
console.log("j3-poste: OK — conflit signalé");

const avant = await sqlServeur(
  `SELECT COUNT(*) FROM journal_modifications WHERE champ = 'slug' AND valeur_appliquee = '${slugCoupure}'`,
);
await compose(["stop", "api"]);
const coupure = lancerPoste("a");
try {
  await waitCdp(coupure);
  const page = await connectCdp(coupure.port);
  await editer(page.send, "cabinet-slug", slugCoupure);
  page.ws.close();
} finally {
  await stopApp(coupure);
}
await compose(["start", "api"]);
const reprise = lancerPoste("a");
try {
  await waitCdp(reprise);
  const page = await connectCdp(reprise.port);
  await login(page.send, "Poste coupure");
  // Coupure réelle pendant l'envoi : API figée, nouvelle écriture distincte, puis reprise.
  const slugPendant = `${slugCoupure}x`;
  await compose(["pause", "api"]);
  await editer(page.send, "cabinet-slug", slugPendant);
  await sleep(1500);
  await compose(["unpause", "api"]);
  page.ws.close();
  await attendreSql(`SELECT slug FROM cabinets WHERE id = '${DEMO_CABINET_ID}'`, slugPendant);
  const apres = await sqlServeur(
    `SELECT COUNT(*) FROM journal_modifications WHERE champ = 'slug' AND valeur_appliquee IN ('${slugCoupure}', '${slugPendant}')`,
  );
  if (Number(apres) !== Number(avant) + 2) {
    fail(`doublon ou perte à l'envoi (${avant} → ${apres}, attendu ${Number(avant) + 2})`);
  }
} finally {
  await compose(["unpause", "api"]).catch(() => undefined);
  await stopApp(reprise);
}
console.log("j3-poste: OK — coupure pendant l'envoi, une seule écriture");
session.resetPostes(["a", "b"]);
session.fermer();
