#!/usr/bin/env node
/**
 * Diligences — API (Postgres réel) puis app Tauri optionnelle.
 * Prérequis : pile legalos-demo (Caddy 8188), image API à jour (migrations 073–074+).
 * LEGALOS_SKIP_TAURI=1 : saute la moitié poste.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { demoAccessToken } from "./lib/demo-auth.mjs";
import { creerSession, sleep } from "./lib/poste-session.mjs";

/** Démo (8188) : l'API et le poste Tauri doivent viser la même instance. */
const instance = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8188";
process.env.LEGALOS_INSTANCE_URL = instance;
const api = `${instance.replace(/\/$/, "")}/api`;

/** Lève, sans arrêter Node : l'application lancée est toujours arrêtée. */
function fail(message) {
  throw new Error(message);
}

function ok(etape) {
  console.log(`diligences: ${etape}`);
}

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
    { encoding: "utf8" },
  );
  if (r.status !== 0) {
    fail(`psql: ${(r.stderr || r.stdout || "").slice(0, 300)}`);
  }
  return (r.stdout || "").trim();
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

async function creerDossier(jeton, nom) {
  const id = randomUUID();
  const r = await jsonFetch(jeton, "/dossiers", {
    method: "POST",
    body: JSON.stringify({
      id,
      nom,
      chemise: "kraft",
      juridiction: "TJ Paris",
      numero_rg: `DIL-${id.slice(0, 8)}`,
      type_dossier: "contentieux",
      etape: "instruction",
      restreint: false,
      idempotence_cle: `dil-d-${id}`,
    }),
  });
  if (r.statut !== 200 && r.statut !== 201) {
    fail(`création dossier ${nom}: ${r.statut} ${r.texte.slice(0, 200)}`);
  }
  return id;
}

async function main() {
  await attendreSante();
  const jeton = await demoAccessToken(api, `dil-${randomUUID().slice(0, 8)}`);
  const suffixe = randomUUID().slice(0, 8);

  const typeTemps = sqlDemo(
    `SELECT id FROM types_diligence WHERE code = 'temps_passe' AND actif LIMIT 1`,
  );
  const typeCopies = sqlDemo(
    `SELECT id FROM types_diligence WHERE code = 'copies' AND actif LIMIT 1`,
  );
  const typeRemise = sqlDemo(
    `SELECT id FROM types_diligence WHERE code = 'remise' AND actif LIMIT 1`,
  );
  if (!typeTemps || !typeCopies || !typeRemise) {
    fail("types_diligence absents (migration 073 non appliquée sur la démo)");
  }

  const dossierA = await creerDossier(jeton, `Diligences A ${suffixe}`);
  const dossierB = await creerDossier(jeton, `Diligences B ${suffixe}`);
  const contactId = randomUUID();
  const contact = await jsonFetch(jeton, "/contacts", {
    method: "POST",
    body: JSON.stringify({
      id: contactId,
      idempotence_cle: `dil-c-${contactId}`,
      nature: "morale",
      nom: `Client Dil ${suffixe}`,
      siren: "532418902",
      numero_tva: "FR10532418902",
      type_client: "professionnel",
    }),
  });
  if (contact.statut !== 200 && contact.statut !== 201) {
    fail(`création contact ${contact.statut} ${contact.texte.slice(0, 200)}`);
  }
  const coordId = randomUUID();
  const coord = await jsonFetch(jeton, `/contacts/${contactId}/coordonnees`, {
    method: "POST",
    body: JSON.stringify({
      id: coordId,
      idempotence_cle: `${coordId}:coordonnee`,
      genre: "adresse",
      usage: "siege",
      valeur: "1 rue fictive\n75001 Paris",
      principale: true,
    }),
  });
  if (coord.statut !== 200 && coord.statut !== 201) {
    fail(`adresse client ${coord.statut} ${coord.texte.slice(0, 200)}`);
  }
  const qualiteClient = sqlDemo(
    `SELECT id FROM qualites WHERE code = 'client' AND cabinet_id = (SELECT cabinet_id FROM dossiers WHERE id = '${dossierA}')`,
  );
  if (!/^[0-9a-f-]{36}$/i.test(qualiteClient)) fail(`qualité client : ${qualiteClient}`);
  const intervenantId = randomUUID();
  const intervenant = await jsonFetch(jeton, `/dossiers/${dossierA}/intervenants`, {
    method: "POST",
    body: JSON.stringify({
      id: intervenantId,
      idempotence_cle: `${intervenantId}:intervenant`,
      contact_id: contactId,
      qualite_id: qualiteClient,
    }),
  });
  if (intervenant.statut !== 200 && intervenant.statut !== 201) {
    fail(`intervenant client ${intervenant.statut} ${intervenant.texte.slice(0, 200)}`);
  }
  ok("dossiers créés");

  const idTemps = randomUUID();
  const temps = await jsonFetch(jeton, "/diligences", {
    method: "POST",
    body: JSON.stringify({
      id: idTemps,
      dossier_id: dossierA,
      date_diligence: "2026-12-01",
      type_id: typeTemps,
      quantite_milli: 90_000,
      prix_unitaire_centimes: 25_000,
      description: "Conférence client",
      idempotence_cle: `dil-t-${idTemps}`,
    }),
  });
  if (temps.statut !== 200) fail(`création temps ${temps.statut} ${temps.texte.slice(0, 200)}`);
  if (temps.corps?.montant_ht_centimes !== 37_500) {
    fail(`F0 attendu 37500, reçu ${String(temps.corps?.montant_ht_centimes)}`);
  }
  ok("temps passé F0");

  const idCopies = randomUUID();
  const copies = await jsonFetch(jeton, "/diligences", {
    method: "POST",
    body: JSON.stringify({
      id: idCopies,
      dossier_id: dossierA,
      date_diligence: "2026-12-01",
      type_id: typeCopies,
      quantite_milli: 240_000,
      prix_unitaire_centimes: 15,
      description: "Copies",
      idempotence_cle: `dil-c-${idCopies}`,
    }),
  });
  if (copies.statut !== 200) fail(`création copies ${copies.statut}`);
  if (copies.corps?.montant_ht_centimes !== 3_600) {
    fail(`F11 attendu 3600, reçu ${String(copies.corps?.montant_ht_centimes)}`);
  }
  ok("copies F11");

  const idRemise = randomUUID();
  const remise = await jsonFetch(jeton, "/diligences", {
    method: "POST",
    body: JSON.stringify({
      id: idRemise,
      dossier_id: dossierA,
      date_diligence: "2026-12-01",
      type_id: typeRemise,
      quantite_milli: 1_000,
      prix_unitaire_centimes: 5_000,
      description: "Remise commerciale",
      idempotence_cle: `dil-r-${idRemise}`,
    }),
  });
  if (remise.statut !== 200) fail(`création remise ${remise.statut}`);
  if (!(remise.corps?.montant_ht_centimes < 0)) {
    fail(`remise non négative : ${String(remise.corps?.montant_ht_centimes)}`);
  }
  ok("remise négative");

  const patch = await jsonFetch(jeton, `/diligences/${idTemps}`, {
    method: "PATCH",
    body: JSON.stringify({
      base_revision: temps.corps.revision,
      idempotence_cle: `dil-p-${idTemps}`,
      description: "Conférence client (suite)",
    }),
  });
  if (patch.statut !== 200) fail(`PATCH libre ${patch.statut} ${patch.texte.slice(0, 200)}`);
  ok("PATCH description libre");

  const idSuppr = randomUUID();
  const aSuppr = await jsonFetch(jeton, "/diligences", {
    method: "POST",
    body: JSON.stringify({
      id: idSuppr,
      dossier_id: dossierA,
      date_diligence: "2026-12-01",
      type_id: typeCopies,
      quantite_milli: 10_000,
      prix_unitaire_centimes: 15,
      idempotence_cle: `dil-s-${idSuppr}`,
    }),
  });
  if (aSuppr.statut !== 200) fail(`création à supprimer ${aSuppr.statut}`);
  const del = await jsonFetch(jeton, `/diligences/${idSuppr}`, { method: "DELETE" });
  if (del.statut !== 200) fail(`DELETE libre ${del.statut} ${del.texte.slice(0, 200)}`);
  ok("DELETE libre");

  const idMove = randomUUID();
  const aMove = await jsonFetch(jeton, "/diligences", {
    method: "POST",
    body: JSON.stringify({
      id: idMove,
      dossier_id: dossierA,
      date_diligence: "2026-12-01",
      type_id: typeCopies,
      quantite_milli: 20_000,
      prix_unitaire_centimes: 15,
      idempotence_cle: `dil-m-${idMove}`,
    }),
  });
  if (aMove.statut !== 200) fail(`création à déplacer ${aMove.statut}`);
  const move = await jsonFetch(jeton, `/diligences/${idMove}/deplacer`, {
    method: "POST",
    body: JSON.stringify({
      dossier_cible_id: dossierB,
      base_revision: aMove.corps.revision,
      idempotence_cle: `dil-mv-${idMove}`,
    }),
  });
  if (move.statut !== 200) fail(`déplacer ${move.statut} ${move.texte.slice(0, 200)}`);
  if (move.corps?.dossier_id !== dossierB) fail("dossier cible non appliqué");
  ok("déplacer vers autre dossier");

  const prep = await jsonFetch(jeton, "/diligences/preparer-facture", {
    method: "POST",
    body: JSON.stringify({
      id: randomUUID(),
      dossier_id: dossierA,
      diligence_ids: [idTemps, idCopies],
      idempotence_cle: `dil-prep-${suffixe}`,
    }),
  });
  if (prep.statut !== 200) {
    fail(`preparer-facture ${prep.statut} ${prep.texte.slice(0, 300)}`);
  }
  if (!(prep.corps?.diligences_reservees >= 2)) {
    fail(`réservation insuffisante : ${JSON.stringify(prep.corps)}`);
  }
  ok("preparer-facture réserve");

  const patchReserve = await jsonFetch(jeton, `/diligences/${idTemps}`, {
    method: "PATCH",
    body: JSON.stringify({
      base_revision: (patch.corps?.revision ?? 1) + 1,
      idempotence_cle: `dil-pr-${idTemps}`,
      description: "ne doit pas passer",
    }),
  });
  if (patchReserve.statut !== 409) {
    fail(`PATCH réservée attendu 409, reçu ${patchReserve.statut}`);
  }
  ok("PATCH réservée refusée");

  const brouillonId = prep.corps.facture_id;
  const retirer = await jsonFetch(jeton, `/diligences/${idCopies}/retirer-brouillon`, {
    method: "POST",
  });
  if (retirer.statut !== 200 || retirer.corps?.etat !== "libre") {
    fail(`retirer-brouillon ${retirer.statut} ${retirer.texte.slice(0, 200)}`);
  }
  ok("retrait du brouillon → libre");

  const delBrouillon = await jsonFetch(jeton, `/factures/${brouillonId}`, { method: "DELETE" });
  if (delBrouillon.statut !== 204) {
    fail(`DELETE brouillon ${delBrouillon.statut} ${delBrouillon.texte.slice(0, 200)}`);
  }
  const etatTemps = sqlDemo(
    `SELECT etat FROM diligences WHERE id = '${idTemps}'`,
  );
  if (etatTemps !== "libre") fail(`après DELETE brouillon, temps attendu libre, reçu ${etatTemps}`);
  ok("suppression brouillon → diligences libres");

  const brouillon2 = randomUUID();
  const prep2 = await jsonFetch(jeton, "/diligences/preparer-facture", {
    method: "POST",
    body: JSON.stringify({
      id: brouillon2,
      dossier_id: dossierA,
      diligence_ids: [idTemps, idCopies],
      idempotence_cle: `dil-prep2-${suffixe}`,
      releve_detaille: true,
    }),
  });
  if (prep2.statut !== 200) fail(`preparer-facture 2 ${prep2.statut} ${prep2.texte.slice(0, 200)}`);
  const valider = await jsonFetch(jeton, `/factures/${brouillon2}/valider`, { method: "POST" });
  if (valider.statut !== 200) {
    fail(`valider ${valider.statut} ${valider.texte.slice(0, 300)}`);
  }
  const etatsValides = sqlDemo(
    `SELECT etat FROM diligences WHERE id IN ('${idTemps}', '${idCopies}') ORDER BY id`,
  );
  if (!etatsValides.split("\n").every((e) => e.trim() === "facturee")) {
    fail(`après validation attendu facturee, reçu ${etatsValides}`);
  }
  ok("validation → diligences facturées");

  const avoirId = randomUUID();
  const avoir = await jsonFetch(jeton, `/factures/${brouillon2}/avoir`, {
    method: "POST",
    body: JSON.stringify({ id: avoirId }),
  });
  if (avoir.statut !== 200) fail(`avoir ${avoir.statut} ${avoir.texte.slice(0, 300)}`);
  const etatsAvoir = sqlDemo(
    `SELECT etat FROM diligences WHERE id IN ('${idTemps}', '${idCopies}') ORDER BY id`,
  );
  if (!etatsAvoir.split("\n").every((e) => e.trim() === "libre")) {
    fail(`après avoir attendu libre, reçu ${etatsAvoir}`);
  }
  const hist = sqlDemo(`SELECT historique FROM diligences WHERE id = '${idTemps}'`);
  if (!hist.includes("Avoir")) fail(`historique avoir absent : ${hist.slice(0, 80)}`);
  ok("avoir total → diligences libres + historique");

  if (process.env.LEGALOS_SKIP_TAURI === "1") {
    ok("API seule (SKIP_TAURI)");
    console.log("diligences: OK");
    return;
  }

  const session = creerSession("diligences");
  const { marque, resetPostes } = session;
  const posteId = "dil";
  const port = "9363";
  resetPostes([posteId]);
  const { demoEmail, demoPassword, totpSecretB32 } = await import("./lib/demo-auth.mjs");
  const { child, page } = await session.ouvrirPoste(posteId, port, {
    email: demoEmail,
    password: demoPassword,
    secret: totpSecretB32,
    nomAppareil: `Diligences ${marque}`,
    mode: "dev",
  });
  try {
    async function evaluate(expression) {
      const r = await page.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      return r?.result?.result?.value;
    }
    async function attendre(nom, expression, delaiMs = 60_000) {
      const debut = Date.now();
      while (Date.now() - debut < delaiMs) {
        if (await evaluate(expression)) return;
        await sleep(400);
      }
      fail(`tauri ${nom}`);
    }
    await attendre("menu", `Boolean(document.querySelector("[data-testid=menu-compte]"))`);
    await evaluate(`document.querySelector("[data-testid=nav-dossiers]")?.click()`);
    await attendre("dossiers", `Boolean(document.querySelector("[data-testid=ecran-dossiers]"))`);
    const nomDossier = `Diligences A ${suffixe}`;
    await attendre(
      "dossier synchronisé",
      `[...document.querySelectorAll("[data-testid=liste-dossier]")].some((el) => (el.textContent || "").includes(${JSON.stringify(nomDossier)}))`,
      120_000,
    );
    await evaluate(`(() => {
      const ligne = [...document.querySelectorAll("[data-testid=liste-dossier]")]
        .find((el) => (el.textContent || "").includes(${JSON.stringify(nomDossier)}));
      ligne?.click();
      return Boolean(ligne);
    })()`);
    await attendre("dossier ouvert", `Boolean(document.querySelector("[data-testid=ecran-dossier]"))`, 60_000);
    await attendre(
      "onglet diligences",
      `Boolean(document.querySelector("button[data-testid=intercalaire-diligences]"))`,
      60_000,
    );
    await evaluate(`document.querySelector("button[data-testid=intercalaire-diligences]")?.click()`);
    await attendre(
      "panneau diligences",
      `Boolean(document.querySelector("div[data-testid=intercalaire-diligences]"))`,
      60_000,
    );
    const pieces = await evaluate(`({
      dock: Boolean(document.querySelector("[data-testid=diligences-dock]")),
      recap: Boolean(document.querySelector("[data-testid=diligences-recap]")),
      filtre: Boolean(document.querySelector("[data-testid=diligences-filtre]")),
      saisie: Boolean(document.querySelector("[data-testid=diligences-saisie]")),
      preparer: Boolean(document.querySelector("[data-testid=diligences-preparer-facture]")),
    })`);
    if (!pieces?.dock || !pieces?.recap || !pieces?.filtre || !pieces?.saisie) {
      fail(`panneau incomplet: ${JSON.stringify(pieces)}`);
    }
    if (!pieces.preparer) fail("bouton Préparer une facture absent");
    ok("intercalaire Diligences (dock, récap, filtre, saisie)");

    // Une diligence modifiée à l'écran part à l'instance : elle n'y est ni refusée ni perdue.
    const { cliquer, presser, taperDans } = await import("./lib/cliquer.mjs");
    const ligneLibre = "[data-testid=diligences-ligne][data-etat=libre]";
    await attendre("diligence libre affichée", `Boolean(document.querySelector("${ligneLibre}"))`, 60_000);
    const idLibre = await evaluate(`document.querySelector("${ligneLibre}").getAttribute("data-diligence-id")`);
    const lireDescription = () => sqlDemo(`SELECT description FROM diligences WHERE id = '${idLibre}'`).trim();
    const nouvelle = `Description corrigee ${suffixe}`;
    await taperDans(page.send, `[data-testid=diligences-ligne][data-diligence-id="${idLibre}"] input[aria-label=Description]`, nouvelle);
    await presser(page.send, "Tab", 9);
    const debutModification = Date.now();
    while (lireDescription() !== nouvelle) {
      if (Date.now() - debutModification > 30_000) {
        const refus = await evaluate(`window.__legalosRecette.readRefus().then((r) => r?.message ?? "aucun")`);
        fail(`description corrigée à l'écran, absente de l'instance (refus : ${refus})`);
      }
      await sleep(500);
    }
    ok("description d'une diligence corrigée à l'écran : enregistrée à l'instance");

    // La barre de l'intercalaire reçoit les clics : celle du dossier la recouvrait.
    const facturable = () => sqlDemo(`SELECT facturable FROM diligences WHERE id = '${idLibre}'`).trim();
    // « À facturer » ne montre plus une diligence non facturable.
    await cliquer(page.send, "[data-testid=diligences-filtre][data-filtre=toutes]");
    const avant = facturable();
    for (const [bouton, attendu] of [
      ["diligences-non-facturable", "f"],
      ["diligences-rendre-facturable", "t"],
    ]) {
      await cliquer(page.send, `[data-testid="diligences-coche-${idLibre}"]`);
      await cliquer(page.send, `[data-testid=${bouton}]`);
      const debut = Date.now();
      while (facturable() !== attendu) {
        if (Date.now() - debut > 30_000) fail(`${bouton} : l'instance garde « ${facturable()} » (avant : ${avant})`);
        await sleep(500);
      }
    }
    ok("« Non facturable » puis « Rendre facturable » à la souris : enregistrés à l'instance");

    await evaluate(`document.querySelector("[data-testid=menu-compte]")?.click()`);
    await evaluate(`document.querySelector("[data-testid=menu-compte-temps]")?.click()`);
    await attendre("écran Temps", `Boolean(document.querySelector("[data-testid=ecran-temps]"))`, 60_000);
    ok("écran Temps ouvert");
  } finally {
    // `child.kill()` ne tue que le lanceur : l'application survivait et retenait Node.
    await session.stopApp(child);
    session.fermer();
  }

  console.log("diligences: OK");
}

main().catch((err) => {
  console.error(`diligences: FAIL — ${String(err?.message ?? err)}`);
  process.exitCode = 1;
});
