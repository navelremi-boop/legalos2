#!/usr/bin/env node
/**
 * Acceptation jalon Vue scindée — intercalaire Chrono (§ 7.4).
 * App Tauri ; instance http://127.0.0.1:8088 (démarrée si absente).
 * Si le worktree n'a pas de `.env`, compose utilise le checkout principal
 * (deux niveaux au-dessus) sans afficher le fichier.
 */
import { cliquer } from "./lib/cliquer.mjs";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sleep } from "./lib/poste-session.mjs";

const session = creerSession("vue-scindee");
const { fail, ok, api, stopApp, waitCdp, connectCdp, evaluate, setField, assurerInstance } = session;
// Lettres et chiffres seulement : tout autre identifiant est ignoré par le poste, qui ouvre alors la base de développement.
const posteId = "vuescindee";
const marque = String(Date.now()).slice(-6);
const cdpPort = "9243";

async function attendreCoque(send) {
  const debut = Date.now();
  while (Date.now() - debut < 120_000) {
    const okCoque = await evaluate(
      send,
      `Boolean(document.querySelector("[data-testid=barre-haut]"))`,
    );
    if (okCoque) return;
    await sleep(300);
  }
  throw new Error("barre-haut absente");
}

async function creerDossierUi(send, { nom, chemise, juridiction, rg, partie }) {
  await evaluate(
    send,
    `([...document.querySelectorAll("button")].find((b) => /^Dossiers$/u.test((b.textContent || "").trim())) || null)?.click()`,
  );
  await sleep(400);
  if (!(await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`))) {
    await evaluate(
      send,
      `([...document.querySelectorAll("button")].find((b) => /nouveau dossier/i.test(b.textContent || "")) || null)?.click()`,
    );
    const debut = Date.now();
    while (Date.now() - debut < 15_000) {
      if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) break;
      await sleep(200);
    }
  }
  if (!(await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`))) {
    throw new Error("formulaire nouveau dossier absent");
  }
  await setField(send, "dossier-nom", nom);
  await evaluate(
    send,
    `(() => {
      const sel = document.getElementById("dossier-chemise");
      if (!sel) return false;
      sel.value = ${JSON.stringify(chemise)};
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`,
  );
  await setField(send, "dossier-juridiction", juridiction);
  await setField(send, "dossier-rg", rg);
  await setField(send, "dossier-partie", partie);
  const attenteResponsable = Date.now();
  while (Date.now() - attenteResponsable < 25_000) {
    const pretResp = await evaluate(
      send,
      `(() => {
        const sel = document.getElementById("dossier-responsable");
        if (sel && sel.value) return true;
        const hid = document.querySelector("input[name=responsable_id]");
        return Boolean(hid && hid.value);
      })()`,
    );
    if (pretResp) break;
    await sleep(300);
  }
  await evaluate(send, `document.getElementById("dossier-nom")?.closest("form")?.requestSubmit()`);
  const debut = Date.now();
  while (Date.now() - debut < 30_000) {
    const id = await evaluate(
      send,
      `document.querySelector("[data-testid=dossier-cree]")?.textContent?.trim() ?? ""`,
    );
    if (id && /^[0-9a-f-]{36}$/i.test(String(id))) return String(id);
    const ouvert = await evaluate(
      send,
      `document.querySelector("[data-testid=ecran-dossier]")?.getAttribute("data-dossier-id") ?? ""`,
    );
    if (ouvert) return String(ouvert);
    await sleep(250);
  }
  const detail = await evaluate(
    send,
    `document.querySelector("[data-testid=dossier-cree]")?.textContent?.trim() ?? ""`,
  );
  throw new Error(`création dossier échouée (${nom}${detail ? ` : ${detail}` : ""})`);
}

async function attendreChrono(send) {
  const debut = Date.now();
  while (Date.now() - debut < 30_000) {
    const okChrono = await evaluate(
      send,
      `Boolean(document.querySelector("[data-testid=chrono-liste]") && document.querySelector("[data-testid=chrono-apercu]"))`,
    );
    if (okChrono) return;
    await sleep(250);
  }
  throw new Error("vue scindée absente");
}

async function etatChrono(send) {
  return evaluate(
    send,
    `(() => {
      const periodes = [...document.querySelectorAll("[data-testid^=chrono-groupe-]")].map(
        (el) => el.getAttribute("data-testid")?.replace("chrono-groupe-", "") ?? "",
      );
      const filtres = [...document.querySelectorAll("[data-testid^=chrono-filtre-]")].map((el) => ({
        id: el.getAttribute("data-testid")?.replace("chrono-filtre-", "") ?? "",
        actif: el.getAttribute("aria-pressed") === "true",
        texte: (el.textContent || "").trim(),
      }));
      const items = [...document.querySelectorAll("[data-testid=chrono-item]")].map((el) => ({
        id: el.getAttribute("data-id") ?? "",
        type: el.getAttribute("data-type") ?? "",
        sel: el.getAttribute("aria-selected") === "true",
        tuile: Boolean(el.querySelector(".chrono-tuile")),
        titre: (el.querySelector(".chrono-item__titre")?.textContent || "").trim(),
        meta: (el.querySelector(".chrono-item__meta")?.textContent || "").trim(),
        badge: (el.querySelector("[data-testid=badge-definitif]")?.textContent || "").trim(),
        heure: (el.querySelector(".chrono-item__heure")?.textContent || "").trim(),
        teinteSel: el.classList.contains("chrono-item--sel")
          ? getComputedStyle(el).backgroundColor
          : null,
      }));
      const badges = [...document.querySelectorAll("[data-testid=badge-definitif]")].map((el) => {
        const cs = getComputedStyle(el);
        return {
          texte: (el.textContent || "").trim(),
          cadenas: Boolean(el.querySelector("svg")),
          color: cs.color,
          fond: cs.backgroundColor,
        };
      });
      const apercu = document.querySelector("[data-testid=chrono-apercu]");
      const apercuType = apercu?.getAttribute("data-type") ?? "";
      const encart = document.querySelector("[data-testid=chrono-encart]");
      const definitifVar = getComputedStyle(document.documentElement).getPropertyValue("--definitif").trim();
      const teinte = getComputedStyle(document.querySelector("[data-testid=ecran-dossier]") || document.documentElement)
        .getPropertyValue("--chemise-teinte")
        .trim();
      return {
        periodes,
        filtres,
        items,
        badges,
        apercuType,
        encartVariante: encart?.getAttribute("data-variante") ?? "",
        definitifVar,
        teinte,
        pointMedian: /\\u00b7|·/.test(document.body?.innerText || ""),
      };
    })()`,
  );
}

async function cliquerFiltre(send, id) {
  await evaluate(
    send,
    `document.querySelector("[data-testid=chrono-filtre-${id}]")?.click()`,
  );
  await sleep(150);
}

async function cliquerItemType(send, type) {
  const okClick = await evaluate(
    send,
    `(() => {
      const el = [...document.querySelectorAll("[data-testid=chrono-item]")].find(
        (n) => n.getAttribute("data-type") === ${JSON.stringify(type)},
      );
      if (!el) return false;
      el.click();
      return true;
    })()`,
  );
  if (!okClick) throw new Error(`item type ${type} absent`);
  await sleep(150);
}

async function main() {
  await assurerInstance();
  const jeton = await demoAccessToken(api, `vue-scindee-api-${marque}`);
  if (!jeton) fail("jeton démo absent");

  session.resetPostes([posteId]);
  const app = session.startApp(posteId, cdpPort, "dev");
  try {
    await waitCdp(app);
    const { send, ws } = await connectCdp(cdpPort);
    await session.login(send, demoEmail, demoPassword, totpSecretB32, `vue-scindee-${marque}`);
    await attendreCoque(send);

    const dossierId = await creerDossierUi(send, {
      nom: `Vue scindée ${marque}`,
      chemise: "kraft",
      juridiction: "TJ Nanterre",
      rg: `26/${marque}`,
      partie: "SAS Démo Chrono",
    });
    // La liste reste affichée après une création : le dossier s'ouvre depuis sa ligne.
    await session.ouvrirDossier(send, dossierId);
    ok(`dossier ouvert ${dossierId.slice(0, 8)}`);

    const debutOuvert = Date.now();
    while (Date.now() - debutOuvert < 30_000) {
      const ouvert = await evaluate(
        send,
        `Boolean(document.querySelector("[data-testid=ecran-dossier]"))`,
      );
      if (ouvert) break;
      await sleep(250);
    }
    const debutVide = Date.now();
    while (Date.now() - debutVide < 20_000) {
      const vide = await evaluate(send, `Boolean(document.querySelector("[data-testid=chrono-vide]"))`);
      if (vide) break;
      await sleep(200);
    }
    const texteDossier = await evaluate(send, `(document.body?.innerText || "")`);
    if (!String(texteDossier).includes("Aucun élément")) {
      fail(`état vide absent d'un dossier réel (${String(texteDossier).slice(0, 240)})`);
    }
    if (String(texteDossier).includes("Communication de pièces adverses")) {
      fail("CHRONO_DEMO visible dans un dossier réel");
    }
    if (String(texteDossier).includes("·")) fail("point médian dans le dossier réel");
    ok("dossier réel : chrono vide, sans jeu fictif");

    await cliquer(send, "[data-testid=menu-compte]");
    await cliquer(send, "[data-testid=menu-compte-galerie]");
    const debutGalerie = Date.now();
    while (Date.now() - debutGalerie < 20_000) {
      const okGalerie = await evaluate(send, `Boolean(document.querySelector("[data-testid=galerie-demo]"))`);
      if (okGalerie) break;
      await sleep(200);
    }
    await attendreChrono(send);
    ok("vue scindée affichée");

    let etat = await etatChrono(send);
    if (!etat) fail("état chrono vide");

    for (const p of ["aujourdhui", "cette-semaine", "plus-tot"]) {
      if (!etat.periodes.includes(p)) fail(`période manquante : ${p}`);
    }
    ok("périodes Aujourd’hui / Cette semaine / Plus tôt");

    const idsFiltre = etat.filtres.map((f) => f.id).sort().join(",");
    if (idsFiltre !== "factures,mails,pieces,tout") {
      fail(`filtres incomplets : ${idsFiltre}`);
    }
    const libelles = etat.filtres.map((f) => f.texte);
    for (const attendu of ["Tout", "Mails", "Pièces", "Factures"]) {
      if (!libelles.includes(attendu)) fail(`filtre libellé manquant : ${attendu}`);
    }
    ok("filtres Tout, Mails, Pièces, Factures");

    if (etat.items.length < 4) fail(`trop peu d’items (${etat.items.length})`);
    for (const item of etat.items) {
      if (!item.tuile) fail(`tuile absente sur ${item.id}`);
      if (!item.titre) fail(`titre absent sur ${item.id}`);
      if (!item.meta) fail(`métadonnées absentes sur ${item.id}`);
      if (!item.badge && !item.heure) fail(`ni heure ni badge sur ${item.id}`);
    }
    const sel = etat.items.find((i) => i.sel);
    if (!sel) fail("aucune sélection");
    if (!sel.teinteSel || sel.teinteSel === "rgba(0, 0, 0, 0)" || sel.teinteSel === "transparent") {
      fail(`sélection sans teinte chemise (${sel.teinteSel})`);
    }
    ok("lignes : tuile, titre, métadonnées, heure ou badge ; sélection teintée");

    await cliquerFiltre(send, "mails");
    etat = await etatChrono(send);
    if (!etat.items.every((i) => i.type === "mail")) fail("filtre Mails non appliqué");
    await cliquerFiltre(send, "pieces");
    etat = await etatChrono(send);
    if (!etat.items.every((i) => i.type === "piece")) fail("filtre Pièces non appliqué");
    await cliquerFiltre(send, "factures");
    etat = await etatChrono(send);
    if (!etat.items.every((i) => i.type === "facture")) fail("filtre Factures non appliqué");
    await cliquerFiltre(send, "tout");
    ok("filtres appliqués");

    for (const type of ["mail", "piece", "facture", "audience", "note"]) {
      await cliquerFiltre(send, "tout");
      await cliquerItemType(send, type);
      etat = await etatChrono(send);
      if (etat.apercuType !== type) fail(`aperçu type attendu ${type}, reçu ${etat.apercuType}`);
    }
    ok("aperçus mail, pièces, facture, audience, note");

    await cliquerFiltre(send, "tout");
    etat = await etatChrono(send);
    const libellesBadge = new Set(etat.badges.map((b) => b.texte.replace(/\s+/g, " ").trim()));
    for (const attendu of ["Communiquées", "Validée", "Encaissée", "Envoyé"]) {
      const trouve = [...libellesBadge].some((t) => t.includes(attendu));
      if (!trouve) fail(`badge définitif manquant : ${attendu}`);
    }
    for (const b of etat.badges) {
      if (!b.cadenas) fail(`cadenas absent sur badge « ${b.texte} »`);
    }
    if (!etat.definitifVar) fail("jeton --definitif absent");
    ok("badges définitifs (cadenas + Communiquées / Validée / Encaissée / Envoyé)");

    if (etat.pointMedian) fail("point médian « · » détecté dans l’interface");
    ok("pas de point médian");

    ws.close();
    console.log("vue-scindee: OK");
  } finally {
    await stopApp(app);
    session.fermer();
  }
  session.resetPostes([posteId]);
}

main().catch((err) => {
  console.error(`vue-scindee: FAIL — ${String(err?.message ?? err)}`);
  process.exitCode = 1;
});
