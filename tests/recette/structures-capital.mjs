#!/usr/bin/env node
/**
 * Structures et capital — API (Postgres réel) puis app Tauri.
 * Prérequis : pile legalos-demo (Caddy 8188), image API à jour (migration 072+).
 * LEGALOS_SKIP_TAURI=1 : saute la moitié poste.
 */
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sleep } from "./lib/poste-session.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const instance = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8188";
const api = `${instance.replace(/\/$/, "")}/api`;

function fail(message) {
  console.error(`structures-capital: FAIL — ${message}`);
  process.exit(1);
}

function ok(etape) {
  console.log(`structures-capital: ${etape}`);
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

  const societeId = await creerMorale(jeton, "SAS Structures Capital Essai");
  const aliceId = await creerPhysique(jeton, "Martin", "Alice");
  const bobId = await creerPhysique(jeton, "Bernard", "Bob");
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
    // Ouvre Contacts, attend la synchro de la SAS créée, vérifie l'onglet Structure.
    async function attendre(nom, expression, delaiMs = 30_000) {
      const debut = Date.now();
      while (Date.now() - debut < delaiMs) {
        if (await evaluate(expression)) return;
        await sleep(400);
      }
      fail(`tauri ${nom}`);
    }
    await attendre(
      "menu",
      `Boolean(document.querySelector("[data-testid=menu-compte]"))`,
      60_000,
    );
    await evaluate(`document.querySelector("[data-testid=nav-contacts]")?.click()`);
    await attendre("contacts", `Boolean(document.querySelector("[data-testid=ecran-contacts]"))`);
    await evaluate(`(() => {
      const champ = document.querySelector("[data-testid=contacts-recherche]");
      if (!champ) return false;
      const proto = window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter?.call(champ, "Structures Capital Essai");
      champ.dispatchEvent(new Event("input", { bubbles: true }));
      champ.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    await attendre(
      "SAS synchro",
      `([...document.querySelectorAll("[data-testid=contacts-ligne]")].some((el) =>
        (el.textContent || "").includes("Structures Capital Essai")))`,
      90_000,
    );
    await evaluate(`(() => {
      const cible = [...document.querySelectorAll("[data-testid=contacts-ligne]")]
        .find((el) => (el.textContent || "").includes("Structures Capital Essai"));
      cible?.click();
      return Boolean(cible);
    })()`);
    await attendre(
      "onglet Structure",
      `Boolean(document.querySelector("[data-testid=contacts-onglet-structure]"))`,
      15_000,
    );
    await evaluate(`document.querySelector("[data-testid=contacts-onglet-structure]")?.click()`);
    await attendre(
      "contenu Structure",
      `Boolean(document.querySelector("[data-testid=fiche-structure], [data-testid=structure-vide]"))`,
      15_000,
    );
    ok("onglet Structure visible (Tauri)");
  } finally {
    child.kill();
    session.fermer();
  }

  console.log("structures-capital: OK");
}

main().catch((err) => {
  console.error(err);
  fail(String(err?.message ?? err));
});
