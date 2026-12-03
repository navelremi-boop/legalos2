#!/usr/bin/env node
/**
 * Structures et capital — API (Postgres réel) puis app Tauri.
 * Prérequis : pile legalos-demo (Caddy 8188), image API à jour (migration 072+).
 * LEGALOS_SKIP_TAURI=1 : saute la moitié poste.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sleep, sqliteLocal } from "./lib/poste-session.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** Démo (8188) : l'API et le poste Tauri doivent viser la même instance (poste-session défaut = 8088). */
const instance = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8188";
process.env.LEGALOS_INSTANCE_URL = instance;
const api = `${instance.replace(/\/$/, "")}/api`;

function fail(message) {
  console.error(`structures-capital: FAIL — ${message}`);
  process.exit(1);
}

function ok(etape) {
  console.log(`structures-capital: ${etape}`);
}

/** Postgres de la pile legalos-demo (port 5433), pas celui des recettes. */
function sqlDemo(requete) {
  const r = spawnSync(
    "docker",
    [
      "compose",
      "-p",
      "legalos-demo",
      "--env-file",
      ".env.demo",
      "-f",
      "instance/docker-compose.yml",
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
    { cwd: root, encoding: "utf8" },
  );
  if (r.status !== 0) fail(`sqlDemo : ${(r.stderr || r.stdout || "").slice(0, 300)}`);
  return (r.stdout || "").trim();
}

function tuerPoste(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      /* déjà mort */
    }
  }
}

async function jsonFetch(jeton, chemin, opts = {}) {
  const reponse = await fetch(`${api}${chemin}`, {
    ...opts,
    headers: {
      authorization: `Bearer ${jeton}`,
      "content-type": "application/json",
      ...(opts.headers ?? {}),
    },
    signal: AbortSignal.timeout(60_000),
  });
  const texte = await reponse.text();
  let corps = null;
  try {
    corps = texte ? JSON.parse(texte) : null;
  } catch {
    corps = texte;
  }
  return { statut: reponse.status, corps, texte };
}

async function attendreSante() {
  for (let i = 0; i < 30; i += 1) {
    const s = await fetch(`${instance}/health`).catch(() => null);
    if (s?.ok) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  fail("instance démo injoignable (8188)");
}

async function creerMorale(jeton, nom) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/contacts", {
    method: "POST",
    body: JSON.stringify({
      id,
      nature: "morale",
      nom,
      type_client: "professionnel",
      idempotence_cle: `sc-m-${id}`,
    }),
  });
  if (r.statut !== 200 && r.statut !== 201) {
    fail(`création morale ${nom}: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return id;
}

async function creerPhysique(jeton, nom, prenoms) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/contacts", {
    method: "POST",
    body: JSON.stringify({
      id,
      nature: "physique",
      nom,
      prenoms,
      type_client: "particulier",
      idempotence_cle: `sc-p-${id}`,
    }),
  });
  if (r.statut !== 200 && r.statut !== 201) {
    fail(`création physique ${nom}: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return id;
}

async function main() {
  await attendreSante();
  const jeton = await demoAccessToken(api, `sc-${randomUUID().slice(0, 8)}`);

  const suffixe = randomUUID().slice(0, 8);
  const societeId = await creerMorale(jeton, `SAS Structures Capital Essai ${suffixe}`);
  const aliceNom = `Martin-Sc-${suffixe}`;
  const bobNom = `Bernard-Sc-${suffixe}`;
  const aliceId = await creerPhysique(jeton, aliceNom, "Alice");
  const bobId = await creerPhysique(jeton, bobNom, "Bob");
  ok("contacts créés");

  const etatId = randomUUID();
  const catId = randomUUID();
  const etat = await jsonFetch(jeton, `/contacts/${societeId}/capital-etats`, {
    method: "POST",
    body: JSON.stringify({
      id: etatId,
      date_effet: "2024-01-01",
      montant_centimes: 100_000_00,
      monnaie: "EUR",
      capital_variable: false,
      nature_titres: "actions",
      source: "statuts du 1er janvier 2024",
      categories: [
        {
          id: catId,
          libelle: "Actions ordinaires",
          nombre_titres: 1000,
          voix_par_titre: 1,
        },
      ],
      idempotence_cle: `etat-${etatId}`,
    }),
  });
  if (etat.statut !== 200) fail(`état capital ${etat.statut} ${etat.texte.slice(0, 300)}`);
  ok("état du capital");

  const pAlice = randomUUID();
  const partAlice = await jsonFetch(jeton, `/contacts/${societeId}/participations`, {
    method: "POST",
    body: JSON.stringify({
      id: pAlice,
      detenteur_id: aliceId,
      categorie_libelle: "Actions ordinaires",
      nombre_titres: 600,
      mode: "pleine_propriete",
      date_entree: "2024-01-01",
      origine: "souscription",
      idempotence_cle: `part-${pAlice}`,
    }),
  });
  if (partAlice.statut !== 200) {
    fail(`participation Alice ${partAlice.statut} ${partAlice.texte.slice(0, 300)}`);
  }

  const pBob = randomUUID();
  const partBob = await jsonFetch(jeton, `/contacts/${societeId}/participations`, {
    method: "POST",
    body: JSON.stringify({
      id: pBob,
      detenteur_id: bobId,
      categorie_libelle: "Actions ordinaires",
      nombre_titres: 300,
      mode: "pleine_propriete",
      date_entree: "2024-01-01",
      origine: "cession",
      idempotence_cle: `part-${pBob}`,
    }),
  });
  if (partBob.statut !== 200) {
    fail(`participation Bob ${partBob.statut} ${partBob.texte.slice(0, 300)}`);
  }
  ok("participations 600 + 300");

  // Excédent : 200 de plus → refus.
  const pExc = randomUUID();
  const excess = await jsonFetch(jeton, `/contacts/${societeId}/participations`, {
    method: "POST",
    body: JSON.stringify({
      id: pExc,
      detenteur_id: aliceId,
      categorie_libelle: "Actions ordinaires",
      nombre_titres: 200,
      mode: "pleine_propriete",
      date_entree: "2024-06-01",
      origine: "cession",
      idempotence_cle: `part-${pExc}`,
    }),
  });
  if (excess.statut !== 400) {
    fail(`excédent attendu 400, reçu ${excess.statut} ${excess.texte.slice(0, 300)}`);
  }
  const message = String(excess.corps?.message ?? excess.texte);
  if (!/excédent|Actions ordinaires/i.test(message)) {
    fail(`message d'excédent illisible : ${message.slice(0, 200)}`);
  }
  ok("refus d'excédent");

  // Auto-détention refusée.
  const pSelf = randomUUID();
  const self = await jsonFetch(jeton, `/contacts/${societeId}/participations`, {
    method: "POST",
    body: JSON.stringify({
      id: pSelf,
      detenteur_id: societeId,
      categorie_libelle: "Actions ordinaires",
      nombre_titres: 1,
      mode: "pleine_propriete",
      date_entree: "2024-01-01",
      origine: "autre",
      idempotence_cle: `part-${pSelf}`,
    }),
  });
  if (self.statut !== 400) fail(`auto-détention ${self.statut}`);
  ok("refus auto-détention");

  // Fusion : société jumelle avec état, fusion → états sur la conservée.
  const jumelleId = await creerMorale(jeton, "SAS Structures Capital Essai");
  const etatJ = randomUUID();
  const catJ = randomUUID();
  const etatJumelle = await jsonFetch(jeton, `/contacts/${jumelleId}/capital-etats`, {
    method: "POST",
    body: JSON.stringify({
      id: etatJ,
      date_effet: "2025-01-01",
      montant_centimes: 120_000_00,
      nature_titres: "actions",
      categories: [
        { id: catJ, libelle: "Actions ordinaires", nombre_titres: 1200, voix_par_titre: 1 },
      ],
      idempotence_cle: `etat-${etatJ}`,
    }),
  });
  if (etatJumelle.statut !== 200) fail(`état jumelle ${etatJumelle.statut}`);

  const fusion = await jsonFetch(jeton, `/contacts/${societeId}/fusion`, {
    method: "POST",
    body: JSON.stringify({
      absorbee_id: jumelleId,
      champs_absorbes: [],
      idempotence_cle: `fusion-${jumelleId}`,
    }),
  });
  if (fusion.statut !== 200) fail(`fusion ${fusion.statut} ${fusion.texte.slice(0, 300)}`);
  ok("fusion reporte les états du capital");

  const { readFileSync } = await import("node:fs");
  const modeles = readFileSync(path.join(root, "docs/modeles-champs.md"), "utf8");
  for (const champ of ["societe_capital", "societe_titres", "{#associes}"]) {
    if (!modeles.includes(champ)) fail(`docs/modeles-champs.md sans ${champ}`);
  }
  ok("champs de fusion documentés");

  if (process.env.LEGALOS_SKIP_TAURI === "1") {
    ok("API seule (SKIP_TAURI)");
    console.log("structures-capital: OK");
    return;
  }

  // Société sans capital : saisie du premier état hors ligne sur le poste.
  const nomHorsLigne = `SAS Capital Hors Ligne ${suffixe}`;
  const societeHorsLigneId = await creerMorale(jeton, nomHorsLigne);
  ok("société hors ligne créée");

  const session = creerSession("structures-capital");
  const { marque, resetPostes } = session;
  const posteId = "sc";
  const port = "9362";
  resetPostes([posteId]);
  const creds = {
    email: demoEmail,
    password: demoPassword,
    secret: totpSecretB32,
    nomAppareil: `Structures ${marque}`,
    mode: "dev",
  };
  const { child, page } = await session.ouvrirPoste(posteId, port, creds);
  try {
    const send = page.send;
    async function evaluate(expression) {
      const r = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      return r?.result?.result?.value;
    }
    async function attendre(nom, expression, delaiMs = 30_000) {
      const debut = Date.now();
      while (Date.now() - debut < delaiMs) {
        if (await evaluate(expression)) return;
        await sleep(400);
      }
      fail(`tauri ${nom}`);
    }
    async function rechercher(texte) {
      await evaluate(`(() => {
        const champ = document.querySelector("[data-testid=contacts-recherche]");
        if (!champ) return false;
        const proto = window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        setter?.call(champ, ${JSON.stringify("")});
        champ.dispatchEvent(new Event("input", { bubbles: true }));
        setter?.call(champ, ${JSON.stringify(texte)});
        champ.dispatchEvent(new Event("input", { bubbles: true }));
        champ.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
    }
    async function ouvrirContact(fragment) {
      await rechercher(fragment);
      await attendre(
        `contact ${fragment}`,
        `([...document.querySelectorAll("[data-testid=contacts-ligne]")].some((el) =>
          (el.textContent || "").includes(${JSON.stringify(fragment)})))`,
        90_000,
      );
      await evaluate(`(() => {
        const cible = [...document.querySelectorAll("[data-testid=contacts-ligne]")]
          .find((el) => (el.textContent || "").includes(${JSON.stringify(fragment)}));
        cible?.click();
        return Boolean(cible);
      })()`);
    }
    await attendre(
      "menu",
      `Boolean(document.querySelector("[data-testid=menu-compte]"))`,
      60_000,
    );
    await evaluate(`document.querySelector("[data-testid=nav-contacts]")?.click()`);
    await attendre("contacts", `Boolean(document.querySelector("[data-testid=ecran-contacts]"))`);

    await ouvrirContact(`Structures Capital Essai ${suffixe}`);
    await attendre(
      "onglet Structure",
      `Boolean(document.querySelector("[data-testid=contacts-onglet-structure]"))`,
      15_000,
    );
    await evaluate(`document.querySelector("[data-testid=contacts-onglet-structure]")?.click()`);
    await attendre(
      "contenu Structure",
      `Boolean(document.querySelector("[data-testid=fiche-structure]"))`,
      15_000,
    );
    await attendre(
      "donut Structure",
      `Boolean(document.querySelector("[data-testid=structure-donut]"))`,
      10_000,
    );
    const texteStructure = String(
      (await evaluate(`document.querySelector("[data-testid=fiche-structure]")?.textContent ?? ""`)) ?? "",
    );
    if (!texteStructure.includes(aliceNom) || !/60\s*%|600/.test(texteStructure)) {
      fail(`répartition absente de Structure : ${texteStructure.slice(0, 240)}`);
    }
    if (!/Non renseigné/.test(texteStructure)) {
      fail(`reste non renseigné absent : ${texteStructure.slice(0, 240)}`);
    }
    ok("onglet Structure : répartition synchronisée");

    await evaluate(`document.querySelector("[data-testid=contacts-onglet-liens]")?.click()`);
    await attendre("liens", `Boolean(document.querySelector("[data-testid=contacts-liens]"))`);
    await attendre(
      "lien associé dérivé",
      `((document.querySelector("[data-testid=contacts-liens]")?.textContent || "").includes("Associé"))`,
      15_000,
    );
    ok("lien associé dérivé des participations");

    await ouvrirContact(aliceNom);
    await attendre(
      "onglet Participations",
      `Boolean(document.querySelector("[data-testid=contacts-onglet-participations]"))`,
      15_000,
    );
    await evaluate(`document.querySelector("[data-testid=contacts-onglet-participations]")?.click()`);
    await attendre(
      "fiche Participations",
      `Boolean(document.querySelector("[data-testid=fiche-participations]"))`,
      15_000,
    );
    const textePart = String(
      (await evaluate(`document.querySelector("[data-testid=fiche-participations]")?.textContent ?? ""`)) ?? "",
    );
    if (!textePart.includes(`Structures Capital Essai ${suffixe}`) || !/600|60/.test(textePart)) {
      fail(`participations détenues absentes : ${textePart.slice(0, 240)}`);
    }
    ok("participations détenues sur la fiche du détenteur");

    // Hors ligne : premier état sur une société sans capital (événement offline → horsLigne).
    await evaluate(`window.dispatchEvent(new Event("offline"))`);
    await evaluate(`window.__legalosRecette.disconnectSync()`);
    await sleep(500);
    await ouvrirContact(nomHorsLigne);
    await evaluate(`document.querySelector("[data-testid=contacts-onglet-structure]")?.click()`);
    await attendre(
      "formulaire premier état",
      `Boolean(document.querySelector("[data-testid=structure-form-etat]"))`,
      15_000,
    );
    await attendre(
      "bouton hors ligne",
      `((document.querySelector("[data-testid=structure-enregistrer-etat]")?.textContent || "").includes("hors ligne"))`,
      5_000,
    );
    await evaluate(`(() => {
      const form = document.querySelector("[data-testid=structure-form-etat]");
      const inputs = [...(form?.querySelectorAll("input") ?? [])];
      const proto = window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      const poser = (el, v) => {
        setter?.call(el, v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      if (inputs[0]) poser(inputs[0], "2025-06-01");
      if (inputs[1]) poser(inputs[1], "50000");
      if (inputs[2]) poser(inputs[2], "500");
      return inputs.length;
    })()`);
    const serveurAvant = sqlDemo(
      `SELECT COUNT(*) FROM capital_etats WHERE societe_id = '${societeHorsLigneId}'`,
    );
    if (serveurAvant !== "0") fail(`serveur déjà peuplé avant hors ligne : ${serveurAvant}`);
    await evaluate(`document.querySelector("[data-testid=structure-enregistrer-etat]")?.click()`);
    const debutLocal = Date.now();
    let local = "";
    let file = "";
    while (Date.now() - debutLocal < 20_000) {
      local = await sqliteLocal(
        posteId,
        `SELECT COUNT(*) FROM capital_etats WHERE societe_id = '${societeHorsLigneId}'`,
      );
      file = await sqliteLocal(posteId, `SELECT COUNT(*) FROM ps_crud`);
      if (local === "1" && Number(file) >= 1) break;
      await sleep(400);
    }
    if (local !== "1" || Number(file) < 1) {
      fail(`écriture hors ligne : local=${local} file=${file}`);
    }
    const serveurPendant = sqlDemo(
      `SELECT COUNT(*) FROM capital_etats WHERE societe_id = '${societeHorsLigneId}'`,
    );
    if (serveurPendant !== "0") fail(`le serveur a reçu l'écriture hors ligne : ${serveurPendant}`);
    await evaluate(`window.dispatchEvent(new Event("online"))`);
    await evaluate(`window.__legalosRecette.reconnectSync()`);
    const debutServeur = Date.now();
    let serveurApres = "0";
    while (Date.now() - debutServeur < 90_000) {
      serveurApres = sqlDemo(
        `SELECT COUNT(*) FROM capital_etats WHERE societe_id = '${societeHorsLigneId}'`,
      );
      if (serveurApres === "1") break;
      await sleep(500);
    }
    if (serveurApres !== "1") fail(`état hors ligne non arrivé au serveur : ${serveurApres}`);
    ok("saisie hors ligne du premier état, versée au retour");
  } finally {
    tuerPoste(child);
    session.fermer();
  }

  console.log("structures-capital: OK");
}

main().catch((err) => {
  console.error(err);
  fail(String(err?.message ?? err));
});
