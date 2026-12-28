#!/usr/bin/env node
/**
 * Coque — fonctions à leur place (app Tauri) + onglets ~800 px + sync hors ligne réelle.
 * Instance : http://127.0.0.1:8088. Si le worktree n'a pas de `.env`, compose utilise
 * le checkout principal (deux niveaux au-dessus) sans afficher le fichier.
 */
import { spawn } from "node:child_process";
import { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, racineInstance, sleep } from "./lib/poste-session.mjs";

const session = creerSession("coque-fonctions");
const { fail, ok, api, stopApp, waitCdp, connectCdp, evaluate, setField, assurerInstance } = session;
const posteId = "coque";
const marque = String(Date.now()).slice(-6);
const cdpPort = "9242";

function compose(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["compose", "-f", "instance/docker-compose.yml", "--env-file", ".env", ...args], {
      cwd: racineInstance(),
      stdio: "ignore",
    });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`compose ${args.join(" ")}`))));
  });
}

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

async function syncTexte(send) {
  return String(
    (await evaluate(
      send,
      `document.querySelector("[data-testid=indicateur-sync]")?.textContent?.trim() ?? ""`,
    )) ?? "",
  );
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
  // L'identifiant de la création précédente reste affiché : effacé, il ne passe pas pour celui-ci.
  await evaluate(send, `(() => { const n = document.querySelector("[data-testid=dossier-cree]"); if (n) n.textContent = ""; })()`);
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
  throw new Error(`création dossier échouée (${nom})`);
}

async function main() {
  await assurerInstance();
  const jeton = await demoAccessToken(api, `coque-api-${marque}`);
  if (!jeton) fail("jeton démo absent");

  session.resetPostes([posteId]);
  const app = session.startApp(posteId, cdpPort, "dev");
  try {
    await waitCdp(app);
    const { send, ws } = await connectCdp(cdpPort);
    await session.login(send, demoEmail, demoPassword, totpSecretB32, `coque-${marque}`);
    await attendreCoque(send);

    // Aucun onglet de démonstration au démarrage.
    const ongletsInit = Number(
      await evaluate(send, `document.querySelectorAll(".onglet-dossier").length`),
    );
    if (ongletsInit !== 0) fail(`onglets démo présents au démarrage (${ongletsInit})`);
    ok("aucun onglet de démonstration");

    // Pas de bouton « hors ligne » / « en ligne ».
    const boutonsSync = await evaluate(
      send,
      `([...document.querySelectorAll("button")].some((b) => /^(hors ligne|en ligne)$/iu.test((b.textContent || "").trim())))`,
    );
    if (boutonsSync) fail("bouton hors ligne / en ligne interdit");

    // Nouveau dossier depuis la vue Dossiers.
    const id1 = await creerDossierUi(send, {
      nom: `Coque Alpha ${marque}`,
      chemise: "kraft",
      juridiction: "TJ Nanterre",
      rg: `RG${marque}A`,
      partie: "Client Alpha",
    });
    ok(`dossier créé depuis Dossiers (${id1.slice(0, 8)})`);
    // La liste reste affichée après une création : le dossier s'ouvre depuis sa ligne.
    await session.ouvrirDossier(send, id1);

    // Contenu réel, pas Ferrand Métal / Conclusions adverses.
    const ecran = await evaluate(
      send,
      `(() => {
        const root = document.querySelector("[data-testid=ecran-dossier]");
        if (!root) return { err: "ecran absent" };
        const txt = root.textContent || "";
        return {
          id: root.getAttribute("data-dossier-id"),
          ferrand: /Ferrand Métal/u.test(txt),
          conclusions: /Conclusions adverses/u.test(txt),
          client: /Client Alpha/u.test(txt),
          nom: /Coque Alpha/u.test(txt),
        };
      })()`,
    );
    if (ecran?.err) fail(ecran.err);
    if (ecran.ferrand || ecran.conclusions) fail("contenu de démonstration dans un vrai dossier");
    if (!ecran.client || !ecran.nom) fail(`infos dossier réelles absentes (${JSON.stringify(ecran)})`);
    if (ecran.id !== id1) fail(`dossier ouvert ${ecran.id} ≠ ${id1}`);
    ok("vue dossier réelle (sans démo)");

    // Ouvrir le premier dossier par la palette de commandes (barre du haut).
    await session.ouvrirPalette(send);
    await setField(send, "palette-recherche", `RG${marque}A`);
    const debutPal = Date.now();
    let choisi = false;
    while (Date.now() - debutPal < 10_000) {
      const btn = await evaluate(
        send,
        `Boolean(document.querySelector('[data-testid=palette-resultat][data-dossier-id="${id1}"]'))`,
      );
      if (btn) {
        await evaluate(
          send,
          `document.querySelector('[data-testid=palette-resultat][data-dossier-id="${id1}"]')?.click()`,
        );
        choisi = true;
        break;
      }
      await sleep(250);
    }
    if (!choisi) fail("résultat palette absent");
    ok("ouverture depuis la palette");

    // Deux autres dossiers pour overflow onglets.
    const id2 = await creerDossierUi(send, {
      nom: `Coque Beta ${marque}`,
      chemise: "bleu-classeur",
      juridiction: "CA Paris",
      rg: `RG${marque}B`,
      partie: "Client Beta",
    });
    const id3 = await creerDossierUi(send, {
      nom: `Coque Gamma ${marque}`,
      chemise: "vert-amande",
      juridiction: "TJ Lyon",
      rg: `RG${marque}C`,
      partie: "Client Gamma",
    });
    const id4 = await creerDossierUi(send, {
      nom: `Coque Delta ${marque}`,
      chemise: "lilas",
      juridiction: "TJ Bordeaux",
      rg: `RG${marque}D`,
      partie: "Client Delta",
    });
    for (const id of [id2, id3, id4]) await session.ouvrirDossier(send, id);

    // Réduire la barre à ~800 px : menu des dossiers ouverts.
    const overflow = await evaluate(
      send,
      `(() => {
        const barre = document.querySelector(".barre-haut");
        if (!barre) return Promise.resolve({ err: "barre" });
        const prev = barre.style.width;
        barre.style.width = "800px";
        barre.style.maxWidth = "800px";
        return new Promise((resolve) => {
          window.setTimeout(() => {
            const menu = document.querySelector("[data-testid=onglets-overflow]");
            const onglets = document.querySelectorAll(".onglet-dossier").length;
            barre.style.width = prev;
            barre.style.maxWidth = "";
            resolve({ menu: Boolean(menu), onglets });
          }, 400);
        });
      })()`,
    );
    if (overflow?.err) fail(overflow.err);
    if (!overflow.menu) {
      fail(`menu overflow absent à 800 px (onglets visibles=${overflow.onglets})`);
    }
    ok("onglets → menu overflow à ~800 px");

    // Saisie de temps depuis la barre d'actions (dossier ouvert) + chrono.
    const dossierOuvert = await evaluate(
      send,
      `Boolean(document.querySelector("[data-testid=ecran-dossier]"))`,
    );
    if (!dossierOuvert) {
      await evaluate(
        send,
        `([...document.querySelectorAll("button")].find((b) => /^Dossiers$/u.test((b.textContent || "").trim())) || null)?.click()`,
      );
      await sleep(400);
      await evaluate(send, `document.querySelector("[data-testid=liste-dossier]")?.click()`);
      await sleep(800);
    }
    if (!(await evaluate(send, `Boolean(document.querySelector("[data-testid=ecran-dossier]"))`))) {
      fail("aucun dossier ouvert pour la saisie de temps");
    }
    await evaluate(
      send,
      `([...document.querySelectorAll("[data-testid=barre-actions] button")].find((b) => /saisir du temps/i.test(b.textContent || "")) || null)?.click()`,
    );
    const debutTemps = Date.now();
    let prefere = "";
    while (Date.now() - debutTemps < 20_000) {
      const formOk = await evaluate(send, `Boolean(document.getElementById("temps-dossier"))`);
      if (formOk) {
        prefere = String(
          (await evaluate(send, `document.getElementById("temps-dossier")?.value ?? ""`)) ?? "",
        );
        const options = Number(
          await evaluate(send, `document.querySelectorAll("#temps-dossier option").length`),
        );
        if (prefere && options > 1) break;
      }
      await sleep(300);
    }
    if (!prefere) fail("dossier non pré-sélectionné pour la saisie de temps");
    await evaluate(send, `document.querySelector(".panneau-modal")?.click()`);
    await sleep(200);
    await evaluate(send, `document.querySelector("[data-testid=chrono-barre]")?.click()`);
    const debutChrono = Date.now();
    while (Date.now() - debutChrono < 15_000) {
      if (await evaluate(send, `Boolean(document.getElementById("temps-dossier"))`)) break;
      await sleep(200);
    }
    if (!(await evaluate(send, `Boolean(document.getElementById("temps-dossier"))`))) {
      fail("formulaire temps (chronomètre) absent");
    }
    ok("saisie de temps depuis barre d'actions et chronomètre");
    await evaluate(send, `document.querySelector(".panneau-modal")?.click()`);
    await sleep(200);

    // Calcul de délai depuis la barre d'actions du dossier (la saisie de temps a quitté l'écran du dossier).
    await session.ouvrirDossier(send, id4);
    await evaluate(
      send,
      `([...document.querySelectorAll("[data-testid=barre-actions] button")].find((b) => /calculer un d[eé]lai/i.test(b.textContent || "")) || null)?.click()`,
    );
    const debutDelai = Date.now();
    while (Date.now() - debutDelai < 10_000) {
      if (await evaluate(send, `Boolean(document.querySelector("[data-testid=formulaire-delai]"))`)) break;
      await sleep(200);
    }
    const delaiOk = await evaluate(
      send,
      `(() => {
        const form = document.querySelector("[data-testid=formulaire-delai]");
        if (!form) return { err: "form" };
        const lieu = document.getElementById("delai-lieu");
        const type = document.getElementById("delai-type");
        const txt = form.textContent || "";
        const h7 = /jours chômés locaux/u.test(txt);
        const optionsLieu = lieu ? [...lieu.options].map((o) => o.value) : [];
        return {
          h7,
          type: Boolean(type && type.options.length > 1),
          lieu: optionsLieu.includes("metropole") && optionsLieu.includes("outre-mer") && optionsLieu.includes("etranger"),
        };
      })()`,
    );
    if (delaiOk?.err) fail("formulaire délai absent");
    if (!delaiOk.h7) fail("rappel H7 (jours chômés locaux) absent");
    if (!delaiOk.type) fail("bibliothèque de types de délai absente");
    if (!delaiOk.lieu) fail("lieu partie (métropole / outre-mer / étranger) incomplet");
    ok("calcul de délai (bibliothèque, lieu, H7)");
    await evaluate(send, `document.querySelector(".panneau-modal")?.click()`);
    await sleep(200);

    // Réglages : nom du cabinet + thème.
    await session.ouvrirReglages(send);
    const debutReg = Date.now();
    while (Date.now() - debutReg < 15_000) {
      if (await evaluate(send, `Boolean(document.getElementById("cabinet-nom") && document.getElementById("theme"))`)) break;
      await sleep(250);
    }
    if (!(await evaluate(send, `Boolean(document.getElementById("cabinet-nom"))`))) {
      fail("réglages : nom du cabinet absent");
    }
    if (!(await evaluate(send, `Boolean(document.getElementById("theme"))`))) {
      fail("réglages : thème absent");
    }
    const nomAvant = String(
      (await evaluate(send, `document.getElementById("cabinet-nom")?.value ?? ""`)) ?? "",
    );
    const nomTest = `Cabinet Coque ${marque}`;
    await setField(send, "cabinet-nom", nomTest);
    await evaluate(send, `document.getElementById("cabinet-nom")?.closest("form")?.requestSubmit()`);
    await sleep(500);
    await evaluate(
      send,
      `(() => {
        const sel = document.getElementById("theme");
        if (!sel) return false;
        sel.value = "dark";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`,
    );
    await sleep(300);
    const themeDark = await evaluate(
      send,
      `document.documentElement.dataset.theme === "dark"`,
    );
    if (!themeDark) fail("thème nuit non appliqué");
    await evaluate(
      send,
      `(() => {
        const sel = document.getElementById("theme");
        if (!sel) return false;
        sel.value = "light";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`,
    );
    ok(`réglages nom (${nomAvant.slice(0, 20)}…) et thème`);

    // Synchronisation : coupure réelle (pause api + powersync), puis reprise.
    let syncAvant = await syncTexte(send);
    const syncDebut = Date.now();
    while (Date.now() - syncDebut < 20_000) {
      syncAvant = await syncTexte(send);
      if (/Synchronisé/u.test(syncAvant)) break;
      await sleep(500);
    }
    // Écriture locale pour avoir N > 0 en file.
    await evaluate(
      send,
      `window.__legalosRecette?.disconnectSync?.() ?? Promise.resolve()`,
    );
    await evaluate(
      send,
      `window.__legalosRecette?.patchCabinetNom?.(${JSON.stringify(`Hors ligne ${marque}`)}) ?? Promise.resolve()`,
    );
    await sleep(800);

    await compose(["pause", "api", "powersync"]).catch(() =>
      compose(["pause", "api"]).then(() => compose(["pause", "powersync"]).catch(() => undefined)),
    );
    ok("api + powersync en pause (coupure réelle)");

    let horsLigneVu = false;
    const cutDebut = Date.now();
    let dernier = "";
    while (Date.now() - cutDebut < 45_000) {
      dernier = await syncTexte(send);
      if (/Hors ligne,/u.test(dernier) && /modifications en attente/u.test(dernier)) {
        horsLigneVu = true;
        break;
      }
      await sleep(1_000);
    }
    if (!horsLigneVu) {
      await compose(["unpause", "api", "powersync"]).catch(() => undefined);
      fail(`indicateur hors ligne absent pendant la coupure (« ${dernier} »)`);
    }
    if (/Synchronisé/u.test(dernier)) {
      await compose(["unpause", "api", "powersync"]).catch(() => undefined);
      fail("« Synchronisé » affiché pendant la coupure");
    }
    ok(`pendant coupure : « ${dernier} »`);

    await compose(["unpause", "api", "powersync"]).catch(async () => {
      await compose(["unpause", "api"]).catch(() => undefined);
      await compose(["unpause", "powersync"]).catch(() => undefined);
    });

    let syncRetour = false;
    const retDebut = Date.now();
    while (Date.now() - retDebut < 60_000) {
      const t = await syncTexte(send);
      if (/^Synchronisé$/u.test(t.trim()) || t.trim() === "Synchronisé") {
        syncRetour = true;
        break;
      }
      dernier = t;
      await sleep(1_000);
    }
    if (!syncRetour) fail(`retour Synchronisé absent (« ${dernier} »)`);
    ok("Synchronisé au retour du réseau");

    ws.close();
    console.log("coque-fonctions: OK");
  } catch (error) {
    console.error(app.logTail());
    try {
      await compose(["unpause", "api", "powersync"]);
    } catch {
      /* ignore */
    }
    throw error;
  } finally {
    await stopApp(app);
    session.fermer();
  }
  session.resetPostes([posteId]);
}

await main();
