#!/usr/bin/env node
/**
 * Stabilisation du poste — acceptation (contrôleur) : « réinitialisation de session ».
 *
 * Complète `poste-synchro-unique.mjs`, qui ne joue la déconnexion que sur un poste redémarré et sans file :
 * - poste fraîchement connecté (non redémarré), « Se déconnecter » du menu, confirmation comprise, deux fois ; la
 *   seconde après « Se reconnecter » des Réglages, qui relance la synchro sans fermer la session ;
 * - après chaque déconnexion, plus aucun accès au fichier de la base, et il n'est pas rouvert ensuite ;
 * - une modification restée dans la file avant la déconnexion n'est ni perdue ni envoyée deux fois : elle part
 *   une seule fois après la reconnexion (invariant 2) ;
 * - « 401 est une erreur transitoire : la file reste intacte » : un relais devant l'instance répond 401 à chaque
 *   écriture et transmet le reste ; la file reste entière, aucun refus n'est consigné, puis la modification part vers
 *   la vraie instance ;
 * - une adresse donnée par l'interface à `connect_powersync` ne reçoit rien : le jeton ne part que vers l'adresse
 *   rangée avec lui.
 *
 * Usage : node tests/recette/stabilisation-deconnexion.mjs   (après un `--build` d'une recette du poste)
 * Ne journalise aucun secret.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliquer } from "./lib/cliquer.mjs";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { effacerPosteLocal, entreePresente, lieuxPoste } from "./lib/effacer-poste.mjs";
import { renommageAccepte } from "./lib/poste-essai.mjs";
import { creerSession, sleep, sqlServeur } from "./lib/poste-session.mjs";
import { creerFauxServeur, creerRelais, estEnvoi, estRenouvellement } from "./lib/relais-instance.mjs";

const racine = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cible = join(racine, "target-recette");
const exe = join(cible, "debug", "legal-os-poste.exe");
const session = creerSession("stab-deconnexion");
const { fail, ok, ouvrirPoste, stopApp, evaluate, ecranAuth, deconnecter, login, apiJson, assurerInstance, fermer, marque } = session;
const posteId = `ctldeco${marque}`;

async function attendre(description, delaiMs, condition) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (await condition()) return Date.now() - debut;
    await sleep(300);
  }
  fail(description);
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
  const relais = await creerRelais(session.instanceUrl);
  const faux = await creerFauxServeur();
  effacerPosteLocal(posteId);
  let child = null;
  let page = null;
  try {
    ({ child, page } = await ouvrirPoste(posteId, 9385, {
      email: demoEmail,
      password: demoPassword,
      secret: totpSecretB32,
      nomAppareil: appareil,
      mode: "copie",
      instance: relais.url,
    }));
    const { send } = page;
    const fichierBase = lieuxPoste(posteId).base;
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
    // L'adresse et le jeton donnés par l'interface ne comptent pas : la synchro part vers l'adresse du trousseau.
    const repere = relais.repere();
    relais.passer("ecritures401");
    await evaluate(
      send,
      `window.__TAURI_INTERNALS__.invoke("connect_powersync", ${JSON.stringify({ handle, instanceUrl: faux.url, accessToken: "e30.e30.sig" })}).then(() => true)`,
    );
    const refusees = () => relais.depuis(repere, (t) => estEnvoi(t) && t.statut === 401).length;
    await attendre("le relais n'a reçu aucune écriture", 60_000, async () => refusees() >= 2);
    await sleep(8_000);
    const etat = await fileEtRefus(send, dossierId);
    if (etat.file < 1) fail("401 : la file a été vidée");
    if (etat.refus !== 0) fail("401 : refus consigné");
    if (relais.depuis(repere, estRenouvellement).length < 1) fail("401 : aucun renouvellement tenté");
    if ((await ecranAuth(send)) !== "local" || !entreePresente("session", posteId)) fail("401 à l'écriture : la session s'est fermée");
    ok(`401 transitoire : ${refusees()} envois refusés, file conservée (${etat.file}), aucun refus consigné, session ouverte`);
    if (faux.vu.requetes !== 0) fail(`l'adresse donnée par l'interface a reçu ${faux.vu.requetes} requête(s)`);
    await fetch(`${faux.url}/temoin`);
    if (faux.vu.requetes !== 1) fail("témoin : le serveur étranger ne compte pas les requêtes");
    ok("adresse donnée par l'interface : aucune requête reçue, les envois passent par l'adresse du trousseau");
    await evaluate(send, `window.__legalosRecette.disconnectSync()`);
    relais.passer("normal");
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

    await deconnecter(send);
    await verifierBaseLiberee(send, fichierBase, "menu, poste non redémarré");
    if (String(await sqlServeur(`SELECT nom FROM dossiers WHERE id = '${dossierId}'`)).includes(nomFile)) {
      fail("la modification est partie avant la reconnexion : l'essai ne prouve rien sur la file");
    }

    await login(send, demoEmail, demoPassword, totpSecretB32, appareil, { instance: relais.url });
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
    // « Se reconnecter » relance la synchro : ni la session ni la base ne se ferment.
    await cliquer(send, "[data-testid=menu-compte]");
    await cliquer(send, "[data-testid=menu-reglages]");
    await cliquer(send, "[data-testid=se-reconnecter]", { delaiMs: 15_000 });
    await attendre("« Se reconnecter » : aucun résultat affiché", 30_000, () => evaluate(send, `Boolean(document.querySelector("[data-testid=synchro-relancee]"))`));
    if ((await ecranAuth(send)) !== "local" || !entreePresente("session", posteId)) fail("« Se reconnecter » a fermé la session");
    if (renommageAccepte(fichierBase)) fail("« Se reconnecter » a fermé la base");
    if (await evaluate(send, `[...document.querySelectorAll("button")].some((b) => b.textContent.includes("(test)"))`)) fail("un bouton de test reste dans les Réglages");
    ok("« Se reconnecter » : synchro relancée, session et base ouvertes, aucun bouton de test dans les Réglages");
    await deconnecter(send);
    await verifierBaseLiberee(send, fichierBase, "menu, après « Se reconnecter »");

    await login(send, demoEmail, demoPassword, totpSecretB32, appareil, { instance: relais.url });
    await attendre("dossier absent après la seconde reconnexion", 60_000, dossierLocal);
    ok("seconde reconnexion : base rouverte, données présentes");
  } finally {
    page?.ws.close();
    if (child) await stopApp(child);
    fermer();
    relais.fermer();
    faux.fermer();
  }
  effacerPosteLocal(posteId);
  console.log("stab-deconnexion: OK");
}

main().catch((err) => {
  console.error(`stab-deconnexion: FAIL — ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
