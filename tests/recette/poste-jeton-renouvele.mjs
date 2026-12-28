#!/usr/bin/env node
/**
 * Stabilisation du poste — renouvellement du jeton d'accès.
 *
 * Critères (PLAN), instance réglée sur JWT_ACCESS_TTL_SECS=60 :
 * - session de 20 minutes ; modifications à 0, 5 (hors ligne) et 18 minutes présentes sur le serveur, aucune refusée ;
 * - modification serveur à 19 minutes arrivée sur le poste ;
 * - jeton renouvelé par le Rust (trousseau) ; keyring_read_refresh n'est plus une commande exposée ;
 * - 401 transitoire : la file reste intacte. Le poste passe par un relais, qui répond 401 aux écritures à la demande :
 *   un jeton expiré est renouvelé avant l'envoi, et l'instance seule ne produirait donc aucun 401 ;
 * - rafraîchissement révoqué : synchro arrêtée, écran de connexion, file conservée, envoi après reconnexion.
 *
 * Usage : node tests/recette/poste-jeton-renouvele.mjs [--build]
 * Ne journalise aucun secret.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { preparerPosteRecette } from "./lib/construire-poste.mjs";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { effacerPosteLocal, entreesPresentes } from "./lib/effacer-poste.mjs";
import { creerPosteEssai } from "./lib/poste-essai.mjs";
import { creerSession, racineInstance, sqlServeur } from "./lib/poste-session.mjs";
import { creerRelais, estEnvoi, estRenouvellement } from "./lib/relais-instance.mjs";

const racine = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const modeBuild = process.argv.includes("--build");
const session = creerSession("poste-jeton");
const { fail, ok, ouvrirPoste, stopApp, evaluate, apiJson, assurerInstance, fermer, login } = session;
const marque = String(Date.now()).slice(-6);
const posteId = `jeton${marque}`;
const nomAppareil = `Poste jeton ${marque}`;
const DUREE_SESSION_MS = 20 * 60 * 1000;

function recreerApi(ttl) {
  const r = spawnSync(
    "docker",
    ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", "up", "-d", "--force-recreate", "--wait", "api"],
    {
      cwd: racineInstance(),
      env: { ...process.env, JWT_ACCESS_TTL_SECS: String(ttl) },
      stdio: "inherit",
    },
  );
  if (r.status !== 0) fail(`recréation API JWT_ACCESS_TTL_SECS=${ttl} exit ${r.status ?? 1}`);
}

function decoderJwt(jeton) {
  const partie = jeton.split(".")[1];
  if (!partie) fail("jeton d'accès illisible");
  return JSON.parse(Buffer.from(partie, "base64url").toString("utf8"));
}

function controlesSource() {
  const lib = readFileSync(join(racine, "apps/poste/src-tauri/src/lib.rs"), "utf8");
  if (lib.includes("keyring_read_refresh")) fail("keyring_read_refresh est encore une commande exposée");
  if (!lib.includes("session::rafraichir_acces")) fail("rafraichir_acces absent du gestionnaire Tauri");
  if (/keyring_\w+/.test(lib)) fail("une commande keyring_* est encore exposée");
  const trousseau = readFileSync(join(racine, "apps/poste/src-tauri/src/trousseau.rs"), "utf8");
  if (/#\[tauri::command\][\s\S]{0,80}fn keyring_read_refresh/.test(trousseau)) {
    fail("keyring_read_refresh est encore annotée comme commande");
  }
  if (/fn (keyring_\w+|lire_refresh)/.test(trousseau)) fail("l'ancienne entrée du trousseau est encore lue");
  // Le jeton de rafraîchissement ne part que vers l'adresse rangée avec lui : aucune des deux commandes n'en reçoit.
  const session = readFileSync(join(racine, "apps/poste/src-tauri/src/session.rs"), "utf8");
  const parametres = (source, commande) =>
    source.match(new RegExp(`pub async fn ${commande}(?:<[^>]*>)?\\(([\\s\\S]*?)\\) ->`, "u"))?.[1] ?? fail(`${commande} introuvable`);
  if (!/^\s*app: AppHandle\s*$/u.test(parametres(session, "rafraichir_acces"))) {
    fail("rafraichir_acces prend autre chose que l'application");
  }
  const js = readFileSync(join(racine, "apps/poste/src/lib/session/rafraichir.ts"), "utf8");
  if (js.includes("keyring_read_refresh") || js.includes("refresh_token")) {
    fail("l'interface lit encore le jeton de rafraîchissement");
  }
  if (!js.includes("rafraichir_acces")) fail("l'interface n'appelle pas rafraichir_acces");
  const connecteur = readFileSync(join(racine, "apps/poste/src-tauri/src/powersync_connect.rs"), "utf8");
  if (!connecteur.includes("jeton_pour_envoi")) fail("le connecteur ne renouvelle pas le jeton");
  if (/instance|url|token|jeton/iu.test(parametres(connecteur, "connect_powersync"))) {
    fail("connect_powersync prend encore une adresse ou un jeton");
  }
  if (connecteur.split("#[cfg(test)]")[0].includes("reqwest::Client::new(")) {
    fail("un envoi de la file suit encore les redirections");
  }
  const debutRefus = connecteur.indexOf("fn est_refus_definitif");
  const finRefus = connecteur.indexOf("fn message_refus");
  if (debutRefus < 0 || finRefus < 0 || finRefus <= debutRefus) {
    fail("est_refus_definitif introuvable");
  }
  if (connecteur.slice(debutRefus, finRefus).includes("UNAUTHORIZED")) {
    fail("401 est encore classé en refus définitif");
  }
  const bloc401 = connecteur.includes("401 transitoire") || connecteur.includes("upload {table} rejeté (401)");
  if (!bloc401) fail("401 n'est pas traité comme erreur transitoire");
}

async function attendreNomServeur(id, nom, delaiMs) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    const lignes = await sqlServeur(`SELECT nom FROM dossiers WHERE id = '${id}'`);
    if (String(lignes).includes(nom)) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  fail(`le dossier ${id} n'a pas le nom attendu côté serveur`);
}

async function attendreNomLocal(send, id, nom, delaiMs) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    const rows = await evaluate(
      send,
      `window.__legalosRecette.lireSqlite("SELECT nom FROM dossiers WHERE id = '${id}'")`,
    );
    if (Array.isArray(rows) && rows.some((l) => String(l.nom ?? l[0] ?? "") === nom)) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  fail(`le dossier ${id} n'a pas le nom attendu en local`);
}

async function attendreDossierLocal(send, id, delaiMs) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    const rows = await evaluate(
      send,
      `window.__legalosRecette.lireSqlite("SELECT id FROM dossiers WHERE id = '${id}'")`,
    );
    if (Array.isArray(rows) && rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  fail(`dossier ${id} absent de la base locale`);
}

async function aucunRefus(send, ids) {
  const liste = ids.map((id) => `'${id}'`).join(",");
  const rows = await evaluate(
    send,
    `window.__legalosRecette.lireSqlite("SELECT enregistrement_id, statut, message FROM refus_sync WHERE enregistrement_id IN (${liste})")`,
  );
  if (Array.isArray(rows) && rows.length > 0) {
    fail(`modification consignée comme refusée (${rows.length})`);
  }
}

async function creerDossier(jeton, id, nom, rg) {
  const creation = await apiJson(jeton, "POST", "/dossiers", {
    id,
    idempotence_cle: `jeton-creer-${id}`,
    nom,
    chemise: "kraft",
    juridiction: "Tribunal judiciaire de Paris",
    numero_rg: rg,
    restreint: false,
    type_dossier: "conseil",
    etape: "ouverture",
  });
  if (creation.status !== 200 && creation.status !== 201) {
    fail(`création dossier → ${creation.status} ${creation.texte.slice(0, 200)}`);
  }
}

/** Application et relais en cours, arrêtés même quand la recette échoue. */
let child = null;
let page = null;
let relais = null;

async function main() {
  controlesSource();
  preparerPosteRecette({ construire: modeBuild, etiquette: "poste-jeton" });
  await assurerInstance();
  relais = await creerRelais(session.instanceUrl);

  try {
    recreerApi(60);
    const jetonTtl = await demoAccessToken(`${session.instanceUrl}/api`, `jeton-ttl-${marque}`);
    const claims = decoderJwt(jetonTtl);
    const ttl = Number(claims.exp) - Number(claims.iat);
    if (ttl !== 60) fail(`TTL d'accès ${ttl}s (attendu 60)`);
    ok("instance réglée sur JWT_ACCESS_TTL_SECS=60");

    const ids = {
      m0: randomUUID(),
      m5: randomUUID(),
      m18: randomUUID(),
      rev: randomUUID(),
    };
    await creerDossier(jetonTtl, ids.m0, `Jeton 0 ${marque}`, `24/${marque}0`);
    await creerDossier(jetonTtl, ids.m5, `Jeton 5 ${marque}`, `24/${marque}5`);
    await creerDossier(jetonTtl, ids.m18, `Jeton 18 ${marque}`, `24/${marque}18`);
    await creerDossier(jetonTtl, ids.rev, `Jeton rev ${marque}`, `24/${marque}r`);

    process.env.LEGALOS_RECETTE = "1";
    ({ child, page } = await ouvrirPoste(posteId, 9381, {
      email: demoEmail,
      password: demoPassword,
      secret: totpSecretB32,
      nomAppareil,
      mode: "copie",
      instance: relais.url,
    }));

    for (const id of Object.values(ids)) {
      await attendreDossierLocal(page.send, id, 60_000);
    }

    const commandeRefresh = await evaluate(
      page.send,
      `(async () => {
        try {
          await window.__TAURI_INTERNALS__.invoke("keyring_read_refresh");
          return "exposee";
        } catch (err) {
          return String(err && err.message ? err.message : err);
        }
      })()`,
    );
    if (commandeRefresh === "exposee") fail("keyring_read_refresh est encore invocable");
    ok("keyring_read_refresh n'est plus une commande exposée");

    const debut = Date.now();
    const nom0 = `Jeton t0 ${marque}`;
    await evaluate(
      page.send,
      `window.__legalosRecette.patchChamp("dossiers", ${JSON.stringify(ids.m0)}, "nom", ${JSON.stringify(nom0)})`,
    );
    await attendreNomServeur(ids.m0, nom0, 45_000);
    await aucunRefus(page.send, [ids.m0]);
    ok("modification à 0 minute présente sur le serveur");

    while (Date.now() - debut < 5 * 60 * 1000) {
      await new Promise((r) => setTimeout(r, 1000));
    }

    await evaluate(page.send, `window.__legalosRecette.disconnectSync()`);
    const nom5 = `Jeton t5 ${marque}`;
    await evaluate(
      page.send,
      `window.__legalosRecette.patchChamp("dossiers", ${JSON.stringify(ids.m5)}, "nom", ${JSON.stringify(nom5)})`,
    );
    const fileAvant = await evaluate(
      page.send,
      `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud")`,
    );
    const nFileAvant = Number(fileAvant?.[0]?.n ?? fileAvant?.[0]?.[0] ?? 0);
    if (nFileAvant < 1) fail("file locale vide après modification hors ligne");
    await new Promise((r) => setTimeout(r, 75_000));
    const serveurAvant = await sqlServeur(`SELECT nom FROM dossiers WHERE id = '${ids.m5}'`);
    if (String(serveurAvant).includes(nom5)) fail("la modification hors ligne est partie avant reconnexion");
    const repere = relais.repere();
    relais.passer("ecritures401");
    await evaluate(page.send, `window.__legalosRecette.reconnectSync()`);
    const refusees = () => relais.depuis(repere, (t) => estEnvoi(t) && t.statut === 401).length;
    const debut401 = Date.now();
    while (refusees() < 2) {
      if (Date.now() - debut401 > 60_000) fail("aucune écriture refusée en 401 : l'essai ne prouve rien");
      await new Promise((r) => setTimeout(r, 400));
    }
    if (relais.depuis(repere, (t) => estRenouvellement(t) && t.statut === 200).length < 1) fail("jeton expiré : aucun renouvellement");
    const file401 = await evaluate(page.send, `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud")`);
    if (Number(file401?.[0]?.n ?? 0) !== nFileAvant) fail("401 : la file a changé");
    await aucunRefus(page.send, [ids.m5]);
    relais.passer("normal");
    await attendreNomServeur(ids.m5, nom5, 90_000);
    await aucunRefus(page.send, [ids.m5]);
    ok(`jeton expiré renouvelé, puis ${refusees()} écritures refusées en 401 : file conservée, modification à 5 minutes sur le serveur`);

    while (Date.now() - debut < 18 * 60 * 1000) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    const nom18 = `Jeton t18 ${marque}`;
    await evaluate(
      page.send,
      `window.__legalosRecette.patchChamp("dossiers", ${JSON.stringify(ids.m18)}, "nom", ${JSON.stringify(nom18)})`,
    );
    await attendreNomServeur(ids.m18, nom18, 45_000);
    await aucunRefus(page.send, [ids.m18]);
    ok("modification à 18 minutes présente sur le serveur");

    while (Date.now() - debut < 19 * 60 * 1000) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    const nom19 = `Jeton t19 ${marque}`;
    const actuel = await apiJson(jetonTtl, "GET", `/dossiers/${ids.m0}`);
    let revision = 1;
    if (actuel.status === 200 && actuel.json && typeof actuel.json.revision === "number") {
      revision = actuel.json.revision;
    } else {
      const revSql = await sqlServeur(`SELECT revision FROM dossiers WHERE id = '${ids.m0}'`);
      revision = Number(String(revSql).trim()) || 1;
    }
    const patchServeur = await apiJson(jetonTtl, "PATCH", `/dossiers/${ids.m0}`, {
      nom: nom19,
      base_revision: revision,
      idempotence_cle: `jeton-serveur-${ids.m0}`,
    });
    if (patchServeur.status === 401) {
      const jetonNeuf = await demoAccessToken(`${session.instanceUrl}/api`, `jeton-ttl2-${marque}`);
      const rev2 = await sqlServeur(`SELECT revision FROM dossiers WHERE id = '${ids.m0}'`);
      const patch2 = await apiJson(jetonNeuf, "PATCH", `/dossiers/${ids.m0}`, {
        nom: nom19,
        base_revision: Number(String(rev2).trim()) || revision,
        idempotence_cle: `jeton-serveur2-${ids.m0}`,
      });
      if (patch2.status !== 200) fail(`PATCH serveur t19 → ${patch2.status} ${patch2.texte.slice(0, 200)}`);
    } else if (patchServeur.status !== 200) {
      fail(`PATCH serveur t19 → ${patchServeur.status} ${patchServeur.texte.slice(0, 200)}`);
    }
    await attendreNomLocal(page.send, ids.m0, nom19, 60_000);
    ok("modification serveur à 19 minutes arrivée sur le poste");

    while (Date.now() - debut < DUREE_SESSION_MS) {
      await new Promise((r) => setTimeout(r, 1000));
    }
    await attendreNomServeur(ids.m0, nom19, 5_000);
    await attendreNomServeur(ids.m5, nom5, 5_000);
    await attendreNomServeur(ids.m18, nom18, 5_000);
    await aucunRefus(page.send, [ids.m0, ids.m5, ids.m18]);
    ok("session de 20 minutes : les trois modifications sont sur le serveur");

    await evaluate(page.send, `window.__legalosRecette.disconnectSync()`);
    const nomRev = `Jeton revoque ${marque}`;
    await evaluate(
      page.send,
      `window.__legalosRecette.patchChamp("dossiers", ${JSON.stringify(ids.rev)}, "nom", ${JSON.stringify(nomRev)})`,
    );
    const fileRev = await evaluate(
      page.send,
      `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud")`,
    );
    if (Number(fileRev?.[0]?.n ?? fileRev?.[0]?.[0] ?? 0) < 1) fail("file locale vide avant révocation");
    await sqlServeur(`UPDATE postes SET revoque_le = NOW() WHERE nom_appareil = '${nomAppareil.replace(/'/g, "''")}'`);
    const revoque = await sqlServeur(
      `SELECT COUNT(*) FROM postes WHERE nom_appareil = '${nomAppareil.replace(/'/g, "''")}' AND revoque_le IS NOT NULL`,
    );
    if (Number(String(revoque).trim()) < 1) fail("révocation du poste non appliquée");
    await new Promise((r) => setTimeout(r, 75_000));
    try {
      await evaluate(page.send, `window.__legalosRecette.reconnectSync()`);
    } catch {
      /* le renouvellement révoqué peut déjà avoir arrêté la synchro */
    }
    await session.attendreEcran(page.send, ["login", "creds"], 90_000, "écran de connexion absent après révocation du rafraîchissement");
    if (await evaluate(page.send, `document.querySelector("[data-testid=barre-haut]") !== null`)) fail("la coque reste derrière la connexion");
    if (entreesPresentes(posteId).length > 0) fail("le jeton refusé reste au trousseau");
    // La base est fermée hors de la coque : elle se lit sur le disque.
    const disque = creerPosteEssai(session, { id: posteId, port: 9381, instance: relais.url });
    await disque.attendreBaseLiberee();
    const nomLocal = String(disque.lireDisque(`SELECT nom FROM dossiers WHERE id = '${ids.rev}'`)[0]?.[0] ?? "");
    if (nomLocal !== nomRev || disque.fileDuDisque() < 1) fail("la file locale n'a pas conservé la modification après révocation");
    const serveurRev = await sqlServeur(`SELECT nom FROM dossiers WHERE id = '${ids.rev}'`);
    if (String(serveurRev).includes(nomRev)) fail("la modification révoquée est partie avant reconnexion");
    ok("rafraîchissement révoqué : synchro arrêtée, connexion affichée, file conservée");

    await login(page.send, demoEmail, demoPassword, totpSecretB32, `Poste jeton ${marque} bis`, { instance: relais.url });
    await attendreNomServeur(ids.rev, nomRev, 90_000);
    ok("après reconnexion, la file conservée est partie");

    console.log("poste-jeton: OK");
  } finally {
    if (child) await stopApp(child);
    fermer();
    relais.fermer();
    recreerApi(900);
  }
  effacerPosteLocal(posteId);
}

main().catch((err) => {
  console.error(`poste-jeton: FAIL — ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
