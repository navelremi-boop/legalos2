#!/usr/bin/env node
/**
 * Stabilisation du poste — acceptation (contrôleur) : « réinitialisation de session ».
 *
 * Complète `poste-synchro-unique.mjs`, qui ne joue la déconnexion que sur un poste redémarré et sans file :
 * - poste fraîchement connecté (non redémarré), « Se déconnecter » du menu puis bouton des Réglages ;
 * - après chaque déconnexion, plus aucun accès au fichier de la base, et il n'est pas rouvert ensuite ;
 * - une modification restée dans la file avant la déconnexion n'est ni perdue ni envoyée deux fois : elle part
 *   une seule fois après la reconnexion (invariant 2) ;
 * - « 401 est une erreur transitoire : la file reste intacte » : un faux serveur d'instance répond 401 à chaque
 *   écriture (et 200 au renouvellement), la file reste entière, aucun refus n'est consigné, puis la modification
 *   part vers la vraie instance.
 *
 * Usage : node tests/recette/stabilisation-deconnexion.mjs   (après un `--build` d'une recette du poste)
 * Ne journalise aucun secret.
 */
import { randomUUID } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sleep, sqlServeur } from "./lib/poste-session.mjs";

const racine = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cible = join(racine, "target-recette");
const exe = join(cible, "debug", "legal-os-poste.exe");
const session = creerSession("stab-deconnexion");
const { fail, ok, ouvrirPoste, stopApp, evaluate, ecranAuth, login, apiJson, assurerInstance, fermer, marque } = session;
const posteId = `ctldeco${marque}`;

async function attendre(description, delaiMs, condition) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (await condition()) return Date.now() - debut;
    await sleep(300);
  }
  fail(description);
}

function renommageAccepte(fichier) {
  const essai = `${fichier}.essai`;
  try {
    renameSync(fichier, essai);
  } catch (err) {
    if (["EPERM", "EBUSY", "EACCES"].includes(err.code)) return false;
    throw err;
  }
  renameSync(essai, fichier);
  return true;
}

async function cliquer(send, selecteur) {
  const fait = await evaluate(
    send,
    `(() => { const e = document.querySelector(${JSON.stringify(selecteur)}); e?.click(); return Boolean(e); })()`,
  );
  if (!fait) fail(`commande absente : ${selecteur}`);
  await sleep(500);
}

async function deconnecter(send, voie) {
  if (voie === "menu") {
    await cliquer(send, "[data-testid=menu-compte]");
    await cliquer(send, "[data-testid=menu-compte-deconnexion]");
    return;
  }
  await cliquer(send, "[data-testid=menu-compte]");
  await cliquer(send, "[data-testid=menu-reglages]");
  await attendre("bouton « Se déconnecter (test) » absent des Réglages", 15_000, () =>
    evaluate(
      send,
      `(() => { const b = [...document.querySelectorAll("button")].find((e) => e.textContent.trim().startsWith("Se déconnecter (test)")); b?.click(); return Boolean(b); })()`,
    ),
  );
}

async function verifierBaseLiberee(send, fichierBase, voie) {
  await attendre(`${voie} : pas d'écran de connexion`, 30_000, async () =>
    ["login", "creds"].includes(await ecranAuth(send)),
  );
  const ms = await attendre(`${voie} : un accès reste ouvert sur la base`, 10_000, async () =>
    renommageAccepte(fichierBase),
  );
  // La coque démontée ne doit rien rouvrir ensuite.
  for (let i = 0; i < 10; i += 1) {
    await sleep(500);
    if (!renommageAccepte(fichierBase)) fail(`${voie} : la base a été rouverte après la déconnexion`);
  }
  ok(`${voie} : base libérée (${ms} ms), non rouverte pendant 5 s`);
}

/** Jeton de forme JWT, non expiré et sans valeur : le connecteur l'envoie sans le renouveler d'avance. */
function faussetJeton() {
  const charge = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
  return `e30.${charge}.sig`;
}

/** Faux serveur d'instance : 401 à toute écriture, 200 au renouvellement. Ne conserve aucun corps ni jeton. */
async function faussetInstance() {
  const vus = { ecritures401: 0, renouvellements: 0, renouvellementAvecJeton: false };
  const serveur = createServer((requete, reponse) => {
    let corps = "";
    requete.on("data", (bloc) => {
      corps += bloc;
    });
    requete.on("end", () => {
      if (requete.url === "/api/auth/rafraichir") {
        vus.renouvellements += 1;
        try {
          const lu = JSON.parse(corps);
          vus.renouvellementAvecJeton ||= typeof lu.refresh_token === "string" && lu.refresh_token.length > 0;
        } catch {
          /* corps non JSON */
        }
        reponse.writeHead(200, { "content-type": "application/json" });
        reponse.end(JSON.stringify({ access_token: faussetJeton() }));
        return;
      }
      if (requete.method !== "GET" && requete.url.startsWith("/api/")) vus.ecritures401 += 1;
      reponse.writeHead(401);
      reponse.end();
    });
  });
  await new Promise((resolve) => serveur.listen(0, "127.0.0.1", resolve));
  return { vus, url: `http://127.0.0.1:${serveur.address().port}`, fermer: () => serveur.close() };
}

/** Identifiant de base côté Rust, lu dans l'appel IPC réel de `connect_powersync`. */
async function lireHandle(page) {
  let handle = null;
  const ecoute = (evenement) => {
    const message = JSON.parse(String(evenement.data));
    if (message.method !== "Network.requestWillBeSent") return;
    const { url, postData } = message.params.request;
    if (url.endsWith("/connect_powersync") && postData) handle = JSON.parse(postData).handle;
  };
  page.ws.addEventListener("message", ecoute);
  await page.send("Network.enable", {});
  await evaluate(page.send, `window.__legalosRecette.reconnectSync()`);
  await attendre("appel connect_powersync non observé", 10_000, async () => handle !== null);
  page.ws.removeEventListener("message", ecoute);
  await page.send("Network.disable", {});
  return handle;
}

async function fileEtRefus(send, id) {
  const file = await evaluate(send, `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud")`);
  const refus = await evaluate(
    send,
    `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM refus_sync WHERE enregistrement_id = '${id}'")`,
  );
  return { file: Number(file?.[0]?.n ?? -1), refus: Number(refus?.[0]?.n ?? -1) };
}

async function main() {
  if (!existsSync(exe)) fail(`binaire de recette absent (${exe}) : lancer d'abord une recette avec --build`);
  process.env.CARGO_TARGET_DIR = cible;
  process.env.LEGALOS_RECETTE = "1";
  await assurerInstance();

  const jeton = await demoAccessToken(`${session.instanceUrl}/api`, `ctl-deco-${marque}`);
  const dossierId = randomUUID();
  const nomInitial = `Controle deconnexion ${marque}`;
  const creation = await apiJson(jeton, "POST", "/dossiers", {
    id: dossierId,
    idempotence_cle: `ctl-deco-creer-${dossierId}`,
    nom: nomInitial,
    chemise: "kraft",
    juridiction: "Tribunal judiciaire de Paris",
    numero_rg: `26/${marque}`,
    restreint: false,
    type_dossier: "conseil",
    etape: "ouverture",
  });
  if (creation.status !== 200 && creation.status !== 201) fail(`création dossier → ${creation.status}`);

  const appareil = `Controle deconnexion ${marque}`;
  const { child, page } = await ouvrirPoste(posteId, 9385, {
    email: demoEmail,
    password: demoPassword,
    secret: totpSecretB32,
    nomAppareil: appareil,
    mode: "copie",
  });
  try {
    const { send } = page;
    const roaming = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    const fichierBase = join(roaming, "fr.legalos.poste", `legalos-powersync-${posteId}.db`);
    const dossierLocal = async () => {
      const rows = await evaluate(
        send,
        `window.__legalosRecette.lireSqlite("SELECT id FROM dossiers WHERE id = '${dossierId}'")`,
      );
      return Array.isArray(rows) && rows.length > 0;
    };
    await attendre("dossier absent de la base locale", 60_000, dossierLocal);
    if (renommageAccepte(fichierBase)) fail("mesure sans valeur : la base se renomme alors que l'app la tient");

    const handle = await lireHandle(page);
    await evaluate(send, `window.__legalosRecette.disconnectSync()`);
    const nom401 = `Refus 401 ${marque}`;
    await evaluate(
      send,
      `window.__legalosRecette.patchChamp("dossiers", ${JSON.stringify(dossierId)}, "nom", ${JSON.stringify(nom401)})`,
    );
    const faux = await faussetInstance();
    try {
      await evaluate(
        send,
        `window.__TAURI_INTERNALS__.invoke("connect_powersync", ${JSON.stringify({
          handle,
          instanceUrl: faux.url,
          accessToken: faussetJeton(),
        })}).then(() => true)`,
      );
      await attendre("le faux serveur n'a reçu aucune écriture", 60_000, async () => faux.vus.ecritures401 >= 2);
      await sleep(8_000);
      const etat = await fileEtRefus(send, dossierId);
      if (etat.file < 1) fail("401 : la file a été vidée");
      if (etat.refus !== 0) fail("401 : refus consigné");
      if (faux.vus.renouvellements < 1) fail("401 : aucun renouvellement tenté");
      ok(
        `401 transitoire : ${faux.vus.ecritures401} envois refusés, file conservée (${etat.file}), aucun refus consigné`,
      );
      // Constat, sans valeur journalisée : le renouvellement part vers l'adresse donnée par l'interface.
      ok(
        `constat : jeton de rafraîchissement reçu par une adresse choisie par l'interface = ${faux.vus.renouvellementAvecJeton}`,
      );
    } finally {
      await evaluate(send, `window.__legalosRecette.disconnectSync()`);
      faux.fermer();
    }
    await evaluate(send, `window.__legalosRecette.reconnectSync()`);
    await attendre("modification refusée en 401 jamais arrivée", 90_000, async () =>
      String(await sqlServeur(`SELECT nom FROM dossiers WHERE id = '${dossierId}'`)).includes(nom401),
    );
    ok("après le 401, la modification conservée arrive à la vraie instance");
    await attendre("file non vidée", 30_000, async () => (await fileEtRefus(send, dossierId)).file === 0);

    await evaluate(send, `window.__legalosRecette.disconnectSync()`);
    const nomFile = `En file ${marque}`;
    await evaluate(
      send,
      `window.__legalosRecette.patchChamp("dossiers", ${JSON.stringify(dossierId)}, "nom", ${JSON.stringify(nomFile)})`,
    );

    await deconnecter(send, "menu");
    await verifierBaseLiberee(send, fichierBase, "menu, poste non redémarré");
    if (String(await sqlServeur(`SELECT nom FROM dossiers WHERE id = '${dossierId}'`)).includes(nomFile)) {
      fail("la modification est partie avant la reconnexion : l'essai ne prouve rien sur la file");
    }

    await login(send, demoEmail, demoPassword, totpSecretB32, appareil, { forcer: true });
    await attendre("modification en file absente du serveur après reconnexion", 90_000, async () =>
      String(await sqlServeur(`SELECT nom FROM dossiers WHERE id = '${dossierId}'`)).includes(nomFile),
    );
    await sleep(3_000);
    const compteurs = await apiJson(jeton, "GET", `/recette/ecritures-prefixe/${dossierId}`);
    if (compteurs.status !== 200 || !Array.isArray(compteurs.json)) fail(`lecture compteurs → ${compteurs.status}`);
    const patches = compteurs.json.filter((c) => String(c.cle).startsWith(`${dossierId}:`));
    // Deux modifications distinctes (401, puis déconnexion), chacune reçue une seule fois par la vraie instance.
    if (patches.length !== 2 || patches.some((c) => c.n !== 1)) {
      fail(`écritures reçues : ${JSON.stringify(patches.map((c) => c.n))}`);
    }
    ok("file conservée à travers la déconnexion, envoyée une seule fois après reconnexion");

    await attendre("coque absente après reconnexion", 60_000, () =>
      evaluate(send, `Boolean(document.querySelector("[data-testid=menu-compte]"))`),
    );
    await deconnecter(send, "reglages");
    await verifierBaseLiberee(send, fichierBase, "bouton des Réglages, deuxième déconnexion");

    await login(send, demoEmail, demoPassword, totpSecretB32, appareil, { forcer: true });
    await attendre("dossier absent après la seconde reconnexion", 60_000, dossierLocal);
    ok("seconde reconnexion : base rouverte, données présentes");
  } finally {
    page.ws.close();
    await stopApp(child);
    fermer();
  }
  console.log("stab-deconnexion: OK");
}

main().catch((err) => {
  console.error(`stab-deconnexion: FAIL — ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
