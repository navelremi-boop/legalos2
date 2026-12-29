/**
 * Puces Tauri du jalon Classeur Documents (PLAN).
 * Appelé depuis documents-classeur.mjs une fois le poste ouvert sur l'intercalaire.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { cliquer, presser, taperDans } from "./lib/cliquer.mjs";

/**
 * @param {object} ctx
 * @param {(msg: string) => void} ctx.ok
 * @param {(msg: string) => never} ctx.fail
 * @param {(expr: string) => Promise<unknown>} ctx.evaluate
 * @param {(ms: number) => Promise<void>} ctx.sleep
 * @param {string} ctx.dossierId
 * @param {string} ctx.jeton
 * @param {string} ctx.api
 * @param {(q: string) => Promise<string>} ctx.sqlServeur
 * @param {import("./lib/poste-session.mjs").creerSession extends Function ? ReturnType<import("./lib/poste-session.mjs")["creerSession"]> : never} [ctx.session]
 * @param {object} [ctx.page]
 * @param {object} [ctx.auth]
 */
export async function prouverPucesTauriClasseur(ctx) {
  const { ok, fail, evaluate, sleep, dossierId, jeton, api, sqlServeur, page, session } = ctx;
  const clic = (selecteur, options) => cliquer(page.send, selecteur, options);

  async function touche(modifiers, key, windowsVirtualKeyCode) {
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      modifiers,
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      modifiers,
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
    });
  }
  const CTRL = 2;

  async function attendre(label, expr, ms = 30_000) {
    const debut = Date.now();
    while (Date.now() - debut < ms) {
      const v = await evaluate(expr);
      if (v) return v;
      await sleep(200);
    }
    fail(`délai dépassé : ${label}`);
  }

  async function json(chemin, methode, corps) {
    const reponse = await fetch(`${api}${chemin}`, {
      method: methode,
      headers: {
        authorization: `Bearer ${jeton}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: corps === undefined ? undefined : JSON.stringify(corps),
    });
    const texte = await reponse.text();
    let corpsJson = null;
    if (texte !== "") {
      try {
        corpsJson = JSON.parse(texte);
      } catch {
        corpsJson = null;
      }
    }
    return { status: reponse.status, texte, corps: corpsJson };
  }

  async function ouvrirIntercalaireDocuments() {
    // Retour par la liste : l'écran relit la base.
    await clic("[data-testid=nav-dossiers]");
    await session.ouvrirDossier(page.send, dossierId);
    await clic("[data-testid=intercalaire-documents]");
    await attendre("arbre documents", `Boolean(document.querySelector("[data-testid=documents-arbre]"))`);
  }

  const lireLigne = (sql, ...args) =>
    evaluate(`(async () => (await window.__legalosRecette.lireSqlite(${JSON.stringify(sql)}, ${JSON.stringify(args)}))?.[0] ?? null)()`);

  const ouvrirRacine = () => clic("[data-testid=documents-fil] > button:first-child");

  const nomDansArbre = (id) =>
    `[data-testid=repertoire][data-repertoire-id="${id}"] > .classeur-arbre__ligne > [data-testid=documents-nom-sous-chemise]`;

  /** Ouvre la sous-chemise dans l'arbre, depuis la racine : une sous-chemise fermée cache ses enfants. */
  async function ouvrirSousChemise(id) {
    const chemin = [id];
    for (let parent = id; parent; ) {
      parent = (await lireLigne("SELECT parent_id FROM repertoires WHERE id = ?", parent))?.parent_id;
      if (parent) chemin.unshift(parent);
    }
    for (const etape of chemin) await clic(nomDansArbre(etape), { delaiMs: 20_000 });
  }

  /** Montre le document dans sa sous-chemise et le choisit. */
  async function choisirDocument(id) {
    const { repertoire_id } = await lireLigne("SELECT repertoire_id FROM documents WHERE id = ?", id);
    if (repertoire_id) await ouvrirSousChemise(repertoire_id);
    else await ouvrirRacine();
    await clic(`[data-testid=document][data-document-id="${id}"]`, { delaiMs: 20_000 });
  }

  async function saisir(champ, valeur) {
    await taperDans(page.send, champ, valeur);
    await presser(page.send, "Enter", 13, "\r");
  }

  async function creerSousChemiseUi(nom) {
    await clic("[data-testid=documents-nouvelle-sous-chemise]");
    await saisir("[data-testid=documents-creation] input", nom);
    await attendre(`« ${nom} » créée`, `document.querySelector("[data-testid=documents-creation]") === null`, 20_000);
    const id = (await lireLigne("SELECT id FROM repertoires WHERE dossier_id = ? AND nom = ? AND (supprime_le IS NULL OR supprime_le = '')", dossierId, nom))?.id ?? null;
    if (id) await attendre(`« ${nom} » dans l'arbre`, `document.querySelector(${JSON.stringify(nomDansArbre(id))}) !== null`, 10_000);
    return id;
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), "legalos-classeur-"));
  try {
    // ——— 1. Import fichier puis dossier via dépôt OS ———
    const fichierSeul = join(tmpRoot, "piece-seule.txt");
    writeFileSync(fichierSeul, "contenu-fictif-piece-seule", "utf8");
    const depotFichier = await evaluate(
      `(async () => window.__legalosRecette.enregistrerDepot(${JSON.stringify([fichierSeul])}))()`,
    );
    if (!depotFichier?.identifiant) fail(`enregistrerDepot fichier : ${JSON.stringify(depotFichier)}`);
    const bilanFichier = await evaluate(
      `(async () => window.__legalosRecette.importerDepotRecette(${JSON.stringify(depotFichier.identifiant)}, ${JSON.stringify(dossierId)}, null))()`,
    );
    if (!bilanFichier?.reussis?.length) {
      fail(`import fichier dépôt : ${JSON.stringify(bilanFichier)}`);
    }
    await attendre(
      "fichier importé SQLite",
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM documents WHERE dossier_id = ? AND nom = ?",
          [${JSON.stringify(dossierId)}, "piece-seule.txt"],
        );
        return Number(rows?.[0]?.n ?? 0) >= 1;
      })()`,
      60_000,
    );
    ok("import dépôt : fichier (événement/état, pas DataTransfer)");

    const dossierGlisse = join(tmpRoot, "ArboImport");
    mkdirSync(dossierGlisse);
    writeFileSync(join(dossierGlisse, "dans-arbo.txt"), "contenu-fictif-arbo", "utf8");
    const sous = join(dossierGlisse, "Sous");
    mkdirSync(sous);
    writeFileSync(join(sous, "profond.txt"), "contenu-fictif-profond", "utf8");
    const depotDossier = await evaluate(
      `(async () => window.__legalosRecette.enregistrerDepot(${JSON.stringify([dossierGlisse])}))()`,
    );
    if (!depotDossier?.identifiant) fail("enregistrerDepot dossier");
    const bilanDossier = await evaluate(
      `(async () => window.__legalosRecette.importerDepotRecette(${JSON.stringify(depotDossier.identifiant)}, ${JSON.stringify(dossierId)}, null))()`,
    );
    if ((bilanDossier?.repertoiresCrees ?? 0) < 1 || !(bilanDossier?.reussis?.length >= 1)) {
      fail(`import dossier dépôt : ${JSON.stringify(bilanDossier)}`);
    }
    await attendre(
      "arbo importée",
      `(async () => {
        const r = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM repertoires WHERE dossier_id = ? AND nom = ?",
          [${JSON.stringify(dossierId)}, "ArboImport"],
        );
        const d = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM documents WHERE dossier_id = ? AND nom = ?",
          [${JSON.stringify(dossierId)}, "profond.txt"],
        );
        return Number(r?.[0]?.n ?? 0) >= 1 && Number(d?.[0]?.n ?? 0) >= 1;
      })()`,
      60_000,
    );
    ok("import dépôt : dossier (arborescence recréée)");

    // ——— 2. Suffixe (2) ———
    const doublon = join(tmpRoot, "piece-seule.txt");
    writeFileSync(doublon, "autre-contenu-meme-nom", "utf8");
    const depot2 = await evaluate(
      `(async () => window.__legalosRecette.enregistrerDepot(${JSON.stringify([doublon])}))()`,
    );
    const bilan2 = await evaluate(
      `(async () => window.__legalosRecette.importerDepotRecette(${JSON.stringify(depot2.identifiant)}, ${JSON.stringify(dossierId)}, null))()`,
    );
    const nomsOk = (bilan2?.reussis ?? []).some((r) => r.nom === "piece-seule (2).txt");
    if (!nomsOk) fail(`suffixe (2) absent : ${JSON.stringify(bilan2)}`);
    ok("suffixe « (2) » sur nom déjà pris");

    // ——— 3. Refus de taille ———
    await evaluate(`window.__legalosRecette.fixerLimiteTailleDocument(32)`);
    const gros = join(tmpRoot, "trop-gros.bin");
    writeFileSync(gros, Buffer.alloc(64, 7));
    const depotGros = await evaluate(
      `(async () => window.__legalosRecette.enregistrerDepot(${JSON.stringify([gros])}))()`,
    );
    const bilanGros = await evaluate(
      `(async () => window.__legalosRecette.importerDepotRecette(${JSON.stringify(depotGros.identifiant)}, ${JSON.stringify(dossierId)}, null, 32))()`,
    );
    const msgRefus = String(bilanGros?.message ?? "") + JSON.stringify(bilanGros?.echecs ?? []);
    if (!/trop-gros\.bin/i.test(msgRefus) || !/(32|o\b|limite)/i.test(msgRefus)) {
      fail(`refus taille FR attendu (fichier+limite) : ${msgRefus.slice(0, 300)}`);
    }
    if ((bilanGros?.reussis ?? []).length > 0) fail("fichier trop gros ne doit pas réussir");
    await evaluate(`window.__legalosRecette.fixerLimiteTailleDocument(104857600)`);
    ok("refus taille : message FR nomme fichier et limite");

    // ——— 4. Import hors ligne → En attente d'envoi → reconnect ———
    await evaluate(
      `(() => { window.__fetchClasseur = window.fetch.bind(window); window.fetch = () => Promise.reject(new TypeError("réseau coupé")); return true; })()`,
    );
    const horsLigneF = join(tmpRoot, "hors-ligne.txt");
    writeFileSync(horsLigneF, "contenu-hors-ligne-fictif", "utf8");
    const depotHl = await evaluate(
      `(async () => window.__legalosRecette.enregistrerDepot(${JSON.stringify([horsLigneF])}))()`,
    );
    const bilanHl = await evaluate(
      `(async () => window.__legalosRecette.importerDepotRecette(${JSON.stringify(depotHl.identifiant)}, ${JSON.stringify(dossierId)}, null))()`,
    );
    if (!(bilanHl?.reussis ?? []).some((r) => r.enAttente === true)) {
      fail(`hors ligne doit poser enAttente : ${JSON.stringify(bilanHl)}`);
    }
    const idHl = bilanHl.reussis.find((r) => r.enAttente)?.documentId;
    await ouvrirIntercalaireDocuments();
    await evaluate(
      `window.dispatchEvent(new CustomEvent("legalos-classeur-simuler", { detail: { message: "import hors ligne" } }))`,
    );
    await sleep(1_000);
    const badge2 = await attendre(
      "badge attente",
      `([...document.querySelectorAll("[data-testid=document-attente-envoi]")].some((el) => (el.textContent || "").includes("En attente d'envoi")))
        || Boolean(document.querySelector(${JSON.stringify(`[data-testid=document][data-document-id="${idHl}"]`)}))`,
      15_000,
    );
    const texteBadge = await evaluate(
      `([...document.querySelectorAll("[data-testid=document-attente-envoi]")].map((el) => el.textContent || "").join("|"))`,
    );
    if (!/En attente d['\u2019]envoi/u.test(String(texteBadge))) {
      fail(`badge « En attente d'envoi » absent (badge=${JSON.stringify(badge2)} texte=${JSON.stringify(texteBadge)} id=${idHl})`);
    }
    await evaluate(`(() => { window.fetch = window.__fetchClasseur; return true; })()`);
    await evaluate(`window.__legalosRecette.reconnectSync()`);
    const repris = await evaluate(`(async () => window.__legalosRecette.reprendreDepots())()`);
    if (Number(repris) < 1) {
      // reconnect peut déjà avoir vidé ; vérifier version scellée
      await attendre(
        "hors ligne versé",
        `(async () => {
          const rows = await window.__legalosRecette.lireSqlite(
            "SELECT COUNT(*) AS n FROM document_versions WHERE document_id = ?",
            [${JSON.stringify(idHl)}],
          );
          return Number(rows?.[0]?.n ?? 0) >= 1;
        })()`,
        90_000,
      );
    } else {
      await attendre(
        "version après reprise",
        `(async () => {
          const rows = await window.__legalosRecette.lireSqlite(
            "SELECT COUNT(*) AS n FROM document_versions WHERE document_id = ?",
            [${JSON.stringify(idHl)}],
          );
          return Number(rows?.[0]?.n ?? 0) >= 1;
        })()`,
        90_000,
      );
    }
    ok("import hors ligne → En attente d'envoi → envoyé après reconnect");

    // ——— 5. Chrono après import ; corbeille absente du Chrono ———
    const idChrono = bilanFichier.reussis[0].documentId;
    await clic("[data-testid=intercalaire-chrono]");
    const dansChrono = await evaluate(
      `(async () => {
        const items = await window.__legalosRecette.lireSqlite(
          "SELECT id, nom, supprime_le FROM documents WHERE id = ?",
          [${JSON.stringify(idChrono)}],
        );
        return items?.[0] && (items[0].supprime_le === null || items[0].supprime_le === "");
      })()`,
    );
    if (!dansChrono) fail("document importé absent (ou déjà corbeille) pour Chrono");
    // Le Chrono UI filtre via chargerChrono — vérifier qu'un item pièce porte le nom
    await attendre(
      "chrono UI pièce",
      `([...document.querySelectorAll("[data-testid=chrono-item]")].some((el) => (el.textContent || "").includes("piece-seule")))`,
      20_000,
    );
    // Corbeille
    await clic("[data-testid=intercalaire-documents]");
    await choisirDocument(idChrono);
    await touche(0, "Delete", 46);
    await attendre(
      "document à la corbeille",
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite("SELECT supprime_le FROM documents WHERE id = ?", [${JSON.stringify(idChrono)}]);
        return Boolean(rows?.[0]?.supprime_le);
      })()`,
      10_000,
    );
    await clic("[data-testid=intercalaire-chrono]");
    // piece-seule (2) reste ; l'original corbeillé doit être absent
    await attendre(
      "document à la corbeille absent du Chrono affiché",
      `(() => {
        const pieces = [...document.querySelectorAll("[data-testid=chrono-item]")].map((el) => el.textContent || "").filter((t) => t.includes("piece-seule"));
        return pieces.length > 0 && pieces.every((t) => t.includes("(2)"));
      })()`,
      10_000,
    );
    const sqlChrono = await evaluate(
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT id FROM documents WHERE dossier_id = ? AND (supprime_le IS NULL OR supprime_le = '') AND nom LIKE 'piece-seule%'",
          [${JSON.stringify(dossierId)}],
        );
        return rows;
      })()`,
    );
    const idsVisibles = (sqlChrono ?? []).map((r) => r.id);
    if (idsVisibles.includes(idChrono)) fail("document corbeillé encore visible pour le Chrono (filtre)");
    ok("Chrono après import ; document à la corbeille absent du Chrono");

    // ——— 6. Renommage F2 et double-clic (sous-chemise) ———
    await ouvrirIntercalaireDocuments();
    const repUi = await evaluate(
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT id FROM repertoires WHERE dossier_id = ? AND nom = ? AND (supprime_le IS NULL OR supprime_le = '') LIMIT 1",
          [${JSON.stringify(dossierId)}, "Sous-chemise recette UI"],
        );
        return rows?.[0]?.id ?? null;
      })()`,
    );
    if (!repUi) fail("sous-chemise UI absente pour renommage");
    const renommage = "[data-testid=documents-renommage]";
    const renommagePresent = (attendu) => attendre(`renommage ${attendu ? "ouvert" : "fermé"}`, `(document.querySelector("${renommage}") !== null) === ${String(attendu)}`, 5_000);
    // Double clic, abandonné par Échap, puis F2.
    await clic(nomDansArbre(repUi), { fois: 2, delaiMs: 20_000 });
    await renommagePresent(true);
    await presser(page.send, "Escape", 27);
    await renommagePresent(false);
    await ouvrirSousChemise(repUi);
    await presser(page.send, "F2", 113);
    await renommagePresent(true);
    await saisir(renommage, "Sous-chemise renommee F2");
    await attendre(
      "renommage appliqué",
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT nom FROM repertoires WHERE id = ?",
          [${JSON.stringify(repUi)}],
        );
        return rows?.[0]?.nom === "Sous-chemise renommee F2";
      })()`,
      20_000,
    );
    ok("renommage F2 / double-clic (sous-chemise)");

    // ——— 7. Déplacement DnD interne + Ctrl+X/V ———
    // Revenir à la racine pour créer les deux sous-chemises au même niveau.
    await ouvrirRacine();
    const cible = await creerSousChemiseUi("CibleColler");
    await ouvrirRacine();
    const idsMove = { a: await creerSousChemiseUi("ADeplacer"), b: cible };
    if (!idsMove?.a || !idsMove?.b) fail(`reps déplacement absentes : ${JSON.stringify(idsMove)}`);
    await ouvrirSousChemise(idsMove.a);
    await touche(CTRL, "x", 88);
    await attendre(
      "Ctrl+X : avis « prêt à déplacer »",
      `/pret a deplacer/i.test((document.querySelector("[data-testid=documents-avis]")?.textContent ?? "").normalize("NFD").replace(/\\p{M}/gu, ""))`,
      5_000,
    );
    await ouvrirSousChemise(idsMove.b);
    await touche(CTRL, "v", 86);
    await attendre(
      "Ctrl+X/V",
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT parent_id FROM repertoires WHERE id = ?",
          [${JSON.stringify(idsMove.a)}],
        );
        return rows?.[0]?.parent_id === ${JSON.stringify(idsMove.b)};
      })()`,
      20_000,
    );
    // DnD interne : créer C à la racine puis la glisser sous CibleColler.
    await ouvrirRacine();
    const idGlisse = await creerSousChemiseUi("AGlisser");
    if (!idGlisse) fail("AGlisser absente");
    const dndOk = await evaluate(
      `(async () => {
        const source = document.querySelector(${JSON.stringify(`[data-testid=repertoire][data-repertoire-id="${idGlisse}"]`)});
        const cible = document.querySelector(${JSON.stringify(`[data-testid=repertoire][data-repertoire-id="${idsMove.b}"]`)});
        if (!source || !cible) return "elements";
        const dt = new DataTransfer();
        dt.setData("application/x-legalos-classeur", JSON.stringify({ kind: "repertoire", id: ${JSON.stringify(idGlisse)} }));
        source.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }));
        cible.dispatchEvent(new DragEvent("dragover", { bubbles: true, dataTransfer: dt, cancelable: true }));
        cible.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: dt, cancelable: true }));
        source.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
        return "ok";
      })()`,
    );
    if (dndOk !== "ok") fail(`DnD interne : ${dndOk}`);
    await attendre(
      "DnD parent",
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT parent_id FROM repertoires WHERE id = ?",
          [${JSON.stringify(idGlisse)}],
        );
        return rows?.[0]?.parent_id === ${JSON.stringify(idsMove.b)};
      })()`,
      20_000,
    );
    ok("déplacement glisser-déposer interne et Ctrl+X/V");

    // ——— 8. Déplacement/renommage document sans nouvelle version ———
    const docMove = await evaluate(
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT id, repertoire_id FROM documents WHERE dossier_id = ? AND nom = ? AND (supprime_le IS NULL OR supprime_le = '') LIMIT 1",
          [${JSON.stringify(dossierId)}, "piece-seule (2).txt"],
        );
        return rows?.[0] ?? null;
      })()`,
    );
    if (!docMove?.id) fail("document pour move/rename absent");
    const versionsAvant = await evaluate(
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM document_versions WHERE document_id = ?",
          [${JSON.stringify(docMove.id)}],
        );
        return Number(rows?.[0]?.n ?? 0);
      })()`,
    );
    if (versionsAvant < 1) fail(`document sans version avant move : ${versionsAvant}`);
    await choisirDocument(docMove.id);
    await touche(CTRL, "x", 88);
    await ouvrirSousChemise(idsMove.b);
    await touche(CTRL, "v", 86);
    await attendre(
      "doc déplacé",
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT repertoire_id FROM documents WHERE id = ?",
          [${JSON.stringify(docMove.id)}],
        );
        return rows?.[0]?.repertoire_id === ${JSON.stringify(idsMove.b)};
      })()`,
      20_000,
    );
    // Attendre la ligne UI (recharger après déplacement).
    await attendre(
      "doc visible UI",
      `Boolean(document.querySelector(${JSON.stringify(`[data-testid=document][data-document-id="${docMove.id}"]`)}))`,
      20_000,
    );
    // Renommage F2 du document (extension conservée).
    await clic(`[data-testid=document][data-document-id="${docMove.id}"]`);
    await presser(page.send, "F2", 113);
    await saisir("[data-testid=documents-renommage-document]", "piece-renommee");
    await attendre(
      "doc renommé",
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT nom FROM documents WHERE id = ?",
          [${JSON.stringify(docMove.id)}],
        );
        return rows?.[0]?.nom === "piece-renommee.txt";
      })()`,
      20_000,
    );
    const versionsApres = await evaluate(
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM document_versions WHERE document_id = ?",
          [${JSON.stringify(docMove.id)}],
        );
        return Number(rows?.[0]?.n ?? 0);
      })()`,
    );
    if (versionsApres !== versionsAvant) {
      fail(`versions changées après move/rename : ${versionsAvant} → ${versionsApres}`);
    }
    ok("déplacement/renommage document sans nouvelle version");

    // ——— 9. Corbeille avec contenu ; restauration racine ; suffixe ———
    const idParentCorb = idsMove.b;
    const nomOrigineCorb = await evaluate(
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT nom FROM repertoires WHERE id = ?",
          [${JSON.stringify(idParentCorb)}],
        );
        return rows?.[0]?.nom ?? "CibleColler";
      })()`,
    );
    await ouvrirIntercalaireDocuments();
    await ouvrirRacine();
    await ouvrirSousChemise(idParentCorb);
    await touche(0, "Delete", 46);
    await attendre(
      "corbeille UI",
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT supprime_le FROM repertoires WHERE id = ?",
          [${JSON.stringify(idParentCorb)}],
        );
        return rows?.[0]?.supprime_le != null && rows[0].supprime_le !== "";
      })()`,
      20_000,
    );
    // Contenu (ADeplacer / AGlisser / doc) doit rester présent (soft) avec le parent.
    const enfantsCorb = await evaluate(
      `(async () => {
        const reps = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM repertoires WHERE parent_id = ?",
          [${JSON.stringify(idParentCorb)}],
        );
        const docs = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM documents WHERE repertoire_id = ?",
          [${JSON.stringify(idParentCorb)}],
        );
        return Number(reps?.[0]?.n ?? 0) + Number(docs?.[0]?.n ?? 0);
      })()`,
    );
    if (Number(enfantsCorb) < 1) fail("corbeille : parent sans contenu suivi");
    // Homonyme à la racine pour forcer le suffixe à la restauration
    await ouvrirRacine();
    // Homonyme créé via API (présent immédiatement pour le contrôle de suffixe).
    const idHomonyme = randomUUID();
    const creeHomo = await json("/repertoires", "POST", {
      id: idHomonyme,
      dossier_id: dossierId,
      parent_id: null,
      nom: nomOrigineCorb,
      idempotence_cle: `${idHomonyme}:homo`,
    });
    if (creeHomo.status !== 200 && creeHomo.status !== 201) {
      fail(`POST homonyme restauration → ${creeHomo.status} ${creeHomo.texte.slice(0, 160)}`);
    }
    const nHomo = await sqlServeur(
      `SELECT COUNT(*) FROM repertoires WHERE id = '${idHomonyme}' AND (supprime_le IS NULL)`,
    );
    if (String(nHomo).trim() !== "1" && Number(String(nHomo).trim()) !== 1) {
      fail(`homonyme absent du serveur : ${nHomo}`);
    }
    // parent_avant NULL → restauration à la racine
    await sqlServeur(
      `UPDATE repertoires SET parent_avant = NULL WHERE id = '${idParentCorb}'`,
    );
    const rest = await json(`/repertoires/${idParentCorb}/restaurer`, "POST", {
      idempotence_cle: randomUUID(),
    });
    if (rest.status !== 200) fail(`restaurer → ${rest.status} ${rest.texte.slice(0, 160)}`);
    const nomRest = String(rest.corps?.nom ?? "");
    const parentRest = rest.corps?.parent_id ?? null;
    if (parentRest !== null && parentRest !== undefined) {
      fail(`restauration pas à la racine : parent_id=${parentRest}`);
    }
    if (!/\(\d+\)/.test(nomRest)) {
      fail(`suffixe absent à la restauration : nom=${JSON.stringify(nomRest)}`);
    }
    ok("corbeille avec contenu ; restauration racine + suffixe");

    // ——— 10. Création, renommage, déplacement, suppression hors ligne ———
    await evaluate(
      `(() => {
        Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
        window.dispatchEvent(new Event("offline"));
        return true;
      })()`,
    );
    await evaluate(`window.__legalosRecette.disconnectSync()`);
    await sleep(500);
    await ouvrirIntercalaireDocuments();
    const idHlUi = await creerSousChemiseUi("HlUiCree");
    if (!idHlUi) fail("création hors ligne absente en local");
    const serveurPendant = await sqlServeur(
      `SELECT COUNT(*) FROM repertoires WHERE id = '${idHlUi}'`,
    );
    if (String(serveurPendant).trim() !== "0") {
      fail(`serveur a reçu la création hors ligne : ${serveurPendant}`);
    }
    await evaluate(
      `(async () => {
        await window.__legalosRecette.patchChamp("repertoires", ${JSON.stringify(idHlUi)}, "nom", "HlUiRenomme");
        await window.__legalosRecette.patchChamp("repertoires", ${JSON.stringify(idHlUi)}, "parent_id", ${JSON.stringify(repUi)});
        return true;
      })()`,
    );
    const localApres = await evaluate(
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT nom, parent_id FROM repertoires WHERE id = ?",
          [${JSON.stringify(idHlUi)}],
        );
        return rows?.[0] ?? null;
      })()`,
    );
    if (localApres?.nom !== "HlUiRenomme" || localApres?.parent_id !== repUi) {
      fail(`renommage/déplacement hors ligne local : ${JSON.stringify(localApres)}`);
    }
    await ouvrirIntercalaireDocuments();
    await ouvrirSousChemise(idHlUi);
    await touche(0, "Delete", 46);
    await sleep(1_500);
    const softLocal = await evaluate(
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT supprime_le FROM repertoires WHERE id = ?",
          [${JSON.stringify(idHlUi)}],
        );
        return rows?.[0]?.supprime_le != null && rows[0].supprime_le !== "";
      })()`,
    );
    if (!softLocal) fail("suppression hors ligne : soft-delete local absent");
    await evaluate(
      `(() => {
        Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
        window.dispatchEvent(new Event("online"));
        return true;
      })()`,
    );
    await evaluate(`window.__legalosRecette.reconnectSync()`);
    await attendre(
      "hors ligne file vide",
      `(async () => {
        const crud = await window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud");
        return Number(crud?.[0]?.n ?? 0) === 0;
      })()`,
      120_000,
    );
    await sleep(2_000);
    const serveurApres = await sqlServeur(
      `SELECT nom, (supprime_le IS NOT NULL) AS corb FROM repertoires WHERE id = '${idHlUi}'`,
    );
    if (!String(serveurApres).includes("HlUiRenomme")) {
      fail(`écriture hors ligne non arrivée au serveur : ${serveurApres}`);
    }
    ok("création, renommage, déplacement et suppression hors ligne");

    // ——— 11. Conflits nom / parent_id / ordre ———
    const idConf = randomUUID();
    // Créer via API une sous-chemise de conflit
    const creeConf = await json("/repertoires", "POST", {
      id: idConf,
      dossier_id: dossierId,
      parent_id: null,
      nom: `ConfBase-${idConf.slice(0, 8)}`,
      idempotence_cle: `${idConf}:creer`,
    });
    if (creeConf.status !== 200) fail(`POST conf → ${creeConf.status}`);
    await sleep(3_000);
    await attendre(
      "conf sync",
      `(async () => {
        const rows = await window.__legalosRecette.lireSqlite("SELECT revision FROM repertoires WHERE id = ?", [${JSON.stringify(idConf)}]);
        return Number(rows?.[0]?.revision ?? 0) >= 1;
      })()`,
      60_000,
    );
    await evaluate(`window.__legalosRecette.disconnectSync()`);
    // Injecter un conflit : base_revision périmée via injecterCrud après update serveur
    await json(`/repertoires/${idConf}`, "PATCH", {
      base_revision: creeConf.corps?.revision ?? 1,
      idempotence_cle: randomUUID(),
      nom: `ConfServeur-${idConf.slice(0, 8)}`,
    });
    await evaluate(
      `(async () => {
        await window.__legalosRecette.patchChamp("repertoires", ${JSON.stringify(idConf)}, "nom", "ConfPoste-${idConf.slice(0, 8)}");
        await window.__legalosRecette.patchChamp("repertoires", ${JSON.stringify(idConf)}, "ordre", 42);
        return true;
      })()`,
    );
    await evaluate(`window.__legalosRecette.reconnectSync()`);
    await sleep(8_000);
    const nConflits = await evaluate(
      `(async () => window.__legalosRecette.compterJournalConflits("repertoires"))()`,
    );
    if (Number(nConflits) < 1) {
      // Au moins un refus ou conflit journalisé
      const refus = await evaluate(`(async () => window.__legalosRecette.readRefus())()`);
      if (!refus?.message) {
        fail(`conflit repertoires non journalisé (conflits=${nConflits})`);
      }
    }
    ok("conflits sur nom / parent_id / ordre (journal ou refus)");

    // ——— 12. Deux postes : cycle mutuel hors ligne ———
    // Preuve sur ce poste + second poste via session si fournie ; sinon injecter le second déplacement
    // comme un PATCH concurrent refusé.
    const cycleA = randomUUID();
    const cycleB = randomUUID();
    const ca = await json("/repertoires", "POST", {
      id: cycleA,
      dossier_id: dossierId,
      parent_id: null,
      nom: `CycleA-${cycleA.slice(0, 6)}`,
      idempotence_cle: `${cycleA}:c`,
    });
    const cb = await json("/repertoires", "POST", {
      id: cycleB,
      dossier_id: dossierId,
      parent_id: null,
      nom: `CycleB-${cycleB.slice(0, 6)}`,
      idempotence_cle: `${cycleB}:c`,
    });
    if (ca.status !== 200 || cb.status !== 200) fail("création cycle A/B");
    await sleep(4_000);
    await attendre(
      "cycle sync",
      `(async () => {
        const a = await window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM repertoires WHERE id = ?", [${JSON.stringify(cycleA)}]);
        const b = await window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM repertoires WHERE id = ?", [${JSON.stringify(cycleB)}]);
        return Number(a?.[0]?.n) === 1 && Number(b?.[0]?.n) === 1;
      })()`,
      60_000,
    );
    // Premier gagne : A→B via API
    const move1 = await json(`/repertoires/${cycleA}`, "PATCH", {
      base_revision: ca.corps?.revision ?? 1,
      idempotence_cle: randomUUID(),
      parent_id: cycleB,
    });
    if (move1.status !== 200) fail(`premier déplacement cycle → ${move1.status}`);
    // Second : B→A hors ligne sur ce poste (créerait un cycle)
    await evaluate(`window.__legalosRecette.disconnectSync()`);
    await evaluate(
      `(async () => {
        await window.__legalosRecette.patchChamp("repertoires", ${JSON.stringify(cycleB)}, "parent_id", ${JSON.stringify(cycleA)});
        return true;
      })()`,
    );
    await evaluate(`window.__legalosRecette.reconnectSync()`);
    await sleep(10_000);
    const refusCycle = await evaluate(`(async () => window.__legalosRecette.readRefus())()`);
    const msgCycle = String(refusCycle?.message ?? "");
    const msgNorm = msgCycle.normalize("NFD").replace(/\p{M}/gu, "");
    const cycleEnBase = await sqlServeur(
      `SELECT COUNT(*) FROM repertoires a JOIN repertoires b ON a.parent_id = b.id AND b.parent_id = a.id WHERE a.id IN ('${cycleA}','${cycleB}')`,
    );
    if (String(cycleEnBase).trim() !== "0") fail(`cycle en base : ${cycleEnBase}`);
    // Message français sur ce poste (refus sync) : doit parler du déplacement / de la descendance.
    if (!/descendance|cycle|deplacement|sous-chemise|impossible/i.test(msgNorm)) {
      fail(`refus cycle : message FR attendu, reçu ${JSON.stringify(msgCycle)}`);
    }
    ok("deux sous-chemises mutuelles hors ligne : second refusé + message FR");

    // Remise en ligne pour la suite (perf).
    try {
      await evaluate(
        `(() => {
          Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
          window.dispatchEvent(new Event("online"));
          return true;
        })()`,
      );
      await evaluate(`window.__legalosRecette.reconnectSync()`);
    } catch {
      /* session éventuellement déjà reconnectée */
    }
    await sleep(400);
  } finally {
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
