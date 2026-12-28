#!/usr/bin/env node
/**
 * Acceptation jalon Intercalaires personnalisés (§ 7.4 / PLAN).
 * Deux postes Tauri : création, sync, rattachement, retrait, conflits, S5.
 * Instance http://127.0.0.1:8088 — migration 020 requise.
 * Ne journalise aucun secret.
 */
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  accessToken,
  demoAccessToken,
  demoEmail,
  demoPassword,
  totpSecretB32,
} from "./lib/demo-auth.mjs";
import { cliquer } from "./lib/cliquer.mjs";
import { creerSession, racineInstance, sleep, sqliteLocal, sqlServeur } from "./lib/poste-session.mjs";

const session = creerSession("intercalaires-tauri");
const { fail, ok, instanceUrl, api, stopApp, waitCdp, connectCdp, evaluate, setField, login } = session;
const marque = String(Date.now()).slice(-6);

const collabEmail = "collab-j5@cabinet-fictif.example";
const collabPassword = "MotDePasseCollab123!";
const collabTotp = "NB2W45DFOJXXE4ZAMFXGI2LTORUGS4ZA";

async function ensureInstance() {
  const sante = await fetch(`${instanceUrl}/health`).catch(() => null);
  if (!sante?.ok) {
    ok("instance absente — démarrage docker compose");
    const r = spawnSync(
      "docker",
      [
        "compose",
        "-f",
        join(racineInstance(), "instance", "docker-compose.yml"),
        "--env-file",
        join(racineInstance(), ".env"),
        "up",
        "-d",
        "--wait",
      ],
      { cwd: racineInstance(), stdio: "inherit", shell: false },
    );
    if (r.status !== 0) fail(`docker compose up exit ${r.status ?? 1}`);
  }
  const debut = Date.now();
  while (Date.now() - debut < 120_000) {
    const h = await fetch(`${instanceUrl}/health`).catch(() => null);
    if (h?.ok) break;
    await sleep(2_000);
  }
  const table = await sqlServeur(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'intercalaires_personnalises'`,
  ).catch(() => "");
  if (table !== "1") {
    fail(
      "table intercalaires_personnalises absente (migration 020 — reconstruire l'API depuis ce worktree)",
    );
  }
}

function portPoste(id) {
  if (id === "ia") return "9261";
  if (id === "ib") return "9262";
  if (id === "ic") return "9263";
  throw new Error(`poste inconnu: ${id}`);
}

async function ouvrirFormulaireDossier(send) {
  if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
  await evaluate(
    send,
    `([...document.querySelectorAll("button")].find((b) => /^Dossiers$/u.test((b.textContent || "").trim())) || null)?.click()`,
  );
  await sleep(400);
  if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
  await evaluate(
    send,
    `([...document.querySelectorAll("button")].find((b) => /nouveau dossier/i.test(b.textContent || "")) || null)?.click()`,
  );
  const debut = Date.now();
  while (Date.now() - debut < 15_000) {
    if (await evaluate(send, `Boolean(document.getElementById("dossier-nom"))`)) return;
    await sleep(200);
  }
  throw new Error("formulaire dossier absent");
}

async function creerDossierUi(send, { nom, chemise, juridiction, rg, partie, restreint = false }) {
  await ouvrirFormulaireDossier(send);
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
  if (restreint) {
    await evaluate(send, `document.getElementById("dossier-restreint")?.click()`);
  }
  await evaluate(
    send,
    `(() => { const n = document.querySelector("[data-testid=dossier-cree]"); if (n) n.textContent = ""; })()`,
  );
  await evaluate(send, `document.getElementById("dossier-nom")?.closest("form")?.requestSubmit()`);
  const debut = Date.now();
  while (Date.now() - debut < 45_000) {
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

async function ouvrirDossierListe(send, dossierId, nom) {
  await session.ouvrirPalette(send);
  await setField(send, "palette-recherche", nom);
  await cliquer(send, `[data-testid=palette-resultat][data-dossier-id="${dossierId}"]`, { delaiMs: 20_000 });
  const debut = Date.now();
  while (Date.now() - debut < 30_000) {
    const ouvert = await evaluate(
      send,
      `document.querySelector("[data-testid=ecran-dossier]")?.getAttribute("data-dossier-id") === ${JSON.stringify(dossierId)}`,
    );
    if (ouvert) return;
    await sleep(250);
  }
  throw new Error("dossier non ouvert depuis la liste");
}

async function creerIntercalaireUi(send, nom) {
  // S'assurer d'être sur un dossier ouvert.
  if (!(await evaluate(send, `Boolean(document.querySelector("[data-testid=intercalaires]"))`))) {
    throw new Error("bandeau intercalaires absent");
  }
  const clique = await evaluate(
    send,
    `(() => {
      const b = document.querySelector("[data-testid=intercalaire-ajout]");
      if (!b) return false;
      b.click();
      return true;
    })()`,
  );
  if (!clique) throw new Error("bouton + Intercalaire absent");
  const debut = Date.now();
  while (Date.now() - debut < 10_000) {
    if (await evaluate(send, `Boolean(document.querySelector("[data-testid=intercalaire-saisie]"))`)) {
      break;
    }
    await sleep(150);
  }
  const saisieOk = await evaluate(
    send,
    `(() => {
      const el = document.querySelector("[data-testid=intercalaire-saisie]");
      if (!el) return false;
      const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
      if (el._valueTracker) el._valueTracker.setValue("");
      proto.set.call(el, ${JSON.stringify(nom)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return true;
    })()`,
  );
  if (!saisieOk) throw new Error("saisie intercalaire absente");
  const wait = Date.now();
  while (Date.now() - wait < 30_000) {
    const id = await evaluate(
      send,
      `(() => {
        const btn = document.querySelector("[data-testid^=intercalaire-perso-][data-perso='1']");
        const raw = btn?.getAttribute("data-testid") ?? "";
        return raw.replace(/^intercalaire-perso-/, "");
      })()`,
    );
    if (id && /^[0-9a-f-]{36}$/i.test(String(id))) return String(id);
    await sleep(250);
  }
  throw new Error("intercalaire personnalisé non créé");
}

async function apiJson(chemin, jeton, method, body) {
  const r = await fetch(`${api}${chemin}`, {
    method,
    headers: {
      Authorization: `Bearer ${jeton}`,
      "Content-Type": "application/json",
      "X-Poste-Id": `inter-api-${marque}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const texte = await r.text();
  let json = null;
  try {
    json = texte ? JSON.parse(texte) : null;
  } catch {
    json = null;
  }
  if (!r.ok) throw new Error(`${method} ${chemin} → ${r.status} ${texte.slice(0, 200)}`);
  return json;
}

async function deposerPiece(jeton, dossierId) {
  // Stockage objet peut être indisponible en local : on pose la ligne métier
  // (documents) côté Postgres pour prouver que le retrait d'intercalaire ne la CASCADE pas.
  const documentId = randomUUID();
  void jeton;
  await new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      [
        "exec",
        "legalos-instance-postgres-1",
        "psql",
        "-U",
        "legalos",
        "-d",
        "legalos",
        "-v",
        "ON_ERROR_STOP=1",
        "-tAc",
        `INSERT INTO documents (id, cabinet_id, dossier_id, nom, visibilite, dossier_texte)
         SELECT '${documentId}', cabinet_id, id, 'note-inter-${marque}.txt', visibilite, id::text
         FROM dossiers WHERE id = '${dossierId}'`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let err = "";
    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(err || `insert doc ${code}`))));
  });
  return documentId;
}

async function attendreSql(requete, predicat, ms = 90_000) {
  const debut = Date.now();
  let vu = "";
  while (Date.now() - debut < ms) {
    vu = await sqlServeur(requete);
    if (predicat(vu)) return vu;
    await sleep(400);
  }
  throw new Error(`sql timeout (${vu})`);
}

async function main() {
  await ensureInstance();

  // S'assurer que le collab de démo existe (idempotent).
  const jetonSeed = await demoAccessToken(api, `inter-collab-seed-${marque}`);
  await fetch(`${api}/collaborateurs`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${jetonSeed}`,
    },
    body: JSON.stringify({
      email: collabEmail,
      password: collabPassword,
      totp_secret_base32: collabTotp,
    }),
  }).catch(() => null);

  session.resetPostes(["ia", "ib", "ic"]);
  const jeton = await demoAccessToken(api, `intercalaires-api-${marque}`);
  if (!jeton) fail("jeton démo absent");

  const enfants = [];
  const lancer = async (id, mode) => {
    const child = session.startApp(id, portPoste(id), mode);
    enfants.push(child);
    await waitCdp(child);
    const page = await connectCdp(child.port);
    return { child, page, send: page.send };
  };
  const arreter = async (lance) => {
    try {
      lance.page?.ws?.close();
    } catch {
      /* ignore */
    }
    await stopApp(lance.child);
    const idx = enfants.indexOf(lance.child);
    if (idx >= 0) enfants.splice(idx, 1);
  };

  try {
    const a = await lancer("ia", "dev");
    await login(a.send, demoEmail, demoPassword, totpSecretB32, `Inter A ${marque}`);
    ok("poste A connecté");

    const nomDossier = `Intercalaires ${marque}`;
    const dossierId = await creerDossierUi(a.send, {
      nom: nomDossier,
      chemise: "kraft",
      juridiction: "TJ Nanterre",
      rg: `26/${marque}`,
      partie: "SAS Démo Inter",
    });
    // Ouvrir le dossier créé s'il n'est pas déjà affiché.
    const dejaOuvert = await evaluate(
      a.send,
      `document.querySelector("[data-testid=ecran-dossier]")?.getAttribute("data-dossier-id") === ${JSON.stringify(dossierId)}`,
    );
    if (!dejaOuvert) {
      await ouvrirDossierListe(a.send, dossierId, nomDossier);
    }
    ok(`dossier ${dossierId.slice(0, 8)}`);

    const standards = await evaluate(
      a.send,
      `(() => {
        const ids = ["chrono","procedure","documents","mails","diligences","factures"];
        return ids.map((id) => {
          const btn = document.querySelector("[data-testid=intercalaire-" + id + "]");
          const croix = document.querySelector("[data-testid=intercalaire-retirer-" + id + "]");
          return { id, present: Boolean(btn), croix: Boolean(croix) };
        });
      })()`,
    );
    for (const s of standards ?? []) {
      if (!s.present) fail(`intercalaire standard ${s.id} absent`);
      if (s.croix) fail(`croix de retrait sur standard ${s.id}`);
    }
    ok("standards présents sans croix");

    const intercalaireId = await creerIntercalaireUi(a.send, `Preuve ${marque}`);
    ok(`intercalaire créé ${intercalaireId.slice(0, 8)}`);

    await attendreSql(
      `SELECT nom FROM intercalaires_personnalises WHERE id = '${intercalaireId}'`,
      (v) => Boolean(v),
    );
    ok("intercalaire synchronisé (serveur)");

    await evaluate(a.send, `document.querySelector("[data-testid=intercalaire-rattacher-note]")?.click()`);
    await attendreSql(
      `SELECT COUNT(*) FROM intercalaire_elements WHERE intercalaire_id = '${intercalaireId}' AND type_element = 'note'`,
      (v) => Number(v) >= 1,
    );
    ok("note rattachée (classement supplémentaire)");

    const pieceId = await deposerPiece(jeton, dossierId);
    const lienId = randomUUID();
    await apiJson(`/intercalaires/${intercalaireId}/elements`, jeton, "POST", {
      id: lienId,
      idempotence_cle: `inter-lien-${marque}`,
      type_element: "piece",
      element_id: pieceId,
    });
    const pieceAvant = await sqlServeur(`SELECT COUNT(*) FROM documents WHERE id = '${pieceId}'`);
    if (pieceAvant !== "1") fail("pièce absente avant retrait");
    ok("pièce rattachée ; document métier présent");
    const debutPieceA = Date.now();
    let pieceSurA = 0;
    while (Date.now() - debutPieceA < 90_000) {
      pieceSurA = Number(
        await evaluate(
          a.send,
          `(async () => {
            const r = await window.__legalosRecette.lireSqlite(
              "SELECT COUNT(*) AS n FROM documents WHERE id = ?",
              [${JSON.stringify(pieceId)}],
            );
            return Number(r?.[0]?.n ?? 0);
          })()`,
        ),
      );
      if (pieceSurA === 1) break;
      await sleep(500);
    }
    if (pieceSurA !== 1) fail("pièce absente du poste qui l'a déposée");
    ok("pièce présente sur le poste A");

    const b = await lancer("ib", "copie");
    await login(b.send, demoEmail, demoPassword, totpSecretB32, `Inter B ${marque}`);
    ok("poste B connecté");

    const debutB = Date.now();
    let vuB = false;
    while (Date.now() - debutB < 120_000) {
      const rows = await evaluate(
        b.send,
        `(async () => window.__legalosRecette.lireSqlite(
          "SELECT id, nom FROM intercalaires_personnalises WHERE id = ?",
          [${JSON.stringify(intercalaireId)}],
        ))()`,
      );
      if (Array.isArray(rows) && rows.length === 1) {
        vuB = true;
        break;
      }
      await sleep(500);
    }
    if (!vuB) fail("intercalaire absent du poste B");
    ok("table synchronisée sur le poste B");

    // Conflit hors ligne, même chemin que les autres tables : file du poste, révision de base.
    await session.couperSynchro(a.send);
    await session.couperSynchro(b.send);
    await sleep(400);
    await evaluate(
      a.send,
      `window.__legalosRecette.patchChamp("intercalaires_personnalises", ${JSON.stringify(intercalaireId)}, "nom", ${JSON.stringify(`NomA-${marque}`)})`,
    );
    await evaluate(
      b.send,
      `window.__legalosRecette.patchChamp("intercalaires_personnalises", ${JSON.stringify(intercalaireId)}, "nom", ${JSON.stringify(`NomB-${marque}`)})`,
    );
    for (const lance of [a, b]) {
      const nFile = await evaluate(
        lance.send,
        `(async () => {
          const rows = await window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n FROM ps_crud");
          return Number(rows?.[0]?.n ?? 0);
        })()`,
      );
      if (Number(nFile) < 1) fail("file du poste vide après écriture hors ligne");
    }
    ok("écritures hors ligne dans la file du poste");
    // Un seul `tauri dev` à la fois (le serveur Vite). Chaque poste relancé envoie sa file seul.
    await arreter(b);
    await arreter(a);
    const a2 = await lancer("ia", "dev");
    await login(a2.send, demoEmail, demoPassword, totpSecretB32, `Inter A2 ${marque}`);
    await attendreSql(
      `SELECT nom FROM intercalaires_personnalises WHERE id = '${intercalaireId}'`,
      (v) => v === `NomA-${marque}` || v === `NomB-${marque}`,
      90_000,
    );
    ok("premier envoi hors ligne arrivé au serveur");
    await arreter(a2);
    const b2 = await lancer("ib", "dev");
    await login(b2.send, demoEmail, demoPassword, totpSecretB32, `Inter B2 ${marque}`);

    await attendreSql(
      `SELECT COUNT(*) FROM journal_modifications
       WHERE table_cible = 'intercalaires_personnalises'
         AND champ = 'nom' AND conflit
         AND enregistrement_id = '${intercalaireId}'`,
      (v) => Number(v) >= 1,
      90_000,
    );
    ok("conflit par champ journalisé");

    // Le flux s'est ouvert avant l'écriture du conflit : une reprise télécharge le journal.
    await session.seReconnecter(b2.send);

    // Laisser PowerSync descendre le journal, puis ouvrir l'intercalaire.
    await sleep(6_000);
    const dejaSurDossier = await evaluate(
      b2.send,
      `document.querySelector("[data-testid=ecran-dossier]")?.getAttribute("data-dossier-id") === ${JSON.stringify(dossierId)}`,
    );
    if (!dejaSurDossier) {
      await ouvrirDossierListe(b2.send, dossierId, nomDossier);
    }
    await evaluate(
      b2.send,
      `document.querySelector(${JSON.stringify(`[data-testid=intercalaire-perso-${intercalaireId}]`)})?.click()`,
    );
    const debutSignal = Date.now();
    let signal = false;
    let nLocal = 0;
    while (Date.now() - debutSignal < 45_000) {
      await evaluate(
        b2.send,
        `document.querySelector(${JSON.stringify(`[data-testid=intercalaire-perso-${intercalaireId}]`)})?.click()`,
      );
      nLocal = Number(
        await evaluate(
          b2.send,
          `window.__legalosRecette.compterJournalConflits("intercalaires_personnalises")`,
        ),
      );
      signal = Boolean(
        await evaluate(
          b2.send,
          `Boolean(document.querySelector("[data-testid=intercalaire-conflit]"))`,
        ),
      );
      if (signal && nLocal >= 1) break;
      await sleep(500);
    }
    if (!signal) fail(`conflit non signalé dans l'interface (journal local ${nLocal})`);
    if (nLocal < 1) fail("conflit absent du journal local");
    ok("conflit signalé dans l'interface");

    const croix = await evaluate(
      b2.send,
      `(() => {
        const c = document.querySelector(${JSON.stringify(`[data-testid=intercalaire-retirer-${intercalaireId}]`)});
        if (!c) return false;
        c.click();
        return true;
      })()`,
    );
    if (!croix) fail("croix de retrait absente sur personnalisé");

    await attendreSql(
      `SELECT COUNT(*) FROM intercalaires_personnalises WHERE id = '${intercalaireId}'`,
      (v) => v === "0",
    );
    const pieceApres = await sqlServeur(`SELECT COUNT(*) FROM documents WHERE id = '${pieceId}'`);
    if (pieceApres !== "1") fail("retrait intercalaire a supprimé la pièce métier");
    const liensApres = await sqlServeur(
      `SELECT COUNT(*) FROM intercalaire_elements WHERE intercalaire_id = '${intercalaireId}'`,
    );
    if (liensApres !== "0") fail("rattachements non CASCADE après retrait");
    ok("retrait : pièce conservée, rattachements retirés");

    await sleep(8_000);
    const pieceChezB = await evaluate(
      b2.send,
      `(async () => {
        const r = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM documents WHERE id = ?",
          [${JSON.stringify(pieceId)}],
        );
        return Number(r?.[0]?.n ?? 0);
      })()`,
    );
    if (Number(pieceChezB) !== 1) fail("pièce absente du poste B après retrait");
    const interChezB = await evaluate(
      b2.send,
      `(async () => {
        const r = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM intercalaires_personnalises WHERE id = ?",
          [${JSON.stringify(intercalaireId)}],
        );
        return Number(r?.[0]?.n ?? 0);
      })()`,
    );
    if (Number(interChezB) !== 0) fail("intercalaire encore présent sur B après retrait");
    ok("poste B : pièce conservée, intercalaire retiré");
    await arreter(b2);

    const a3 = await lancer("ia", "dev");
    await login(a3.send, demoEmail, demoPassword, totpSecretB32, `Inter A3 ${marque}`);
    const debutA3 = Date.now();
    let pieceChezA = 0;
    let interChezA = 1;
    while (Date.now() - debutA3 < 150_000) {
      pieceChezA = Number(
        await evaluate(
          a3.send,
          `(async () => {
            const r = await window.__legalosRecette.lireSqlite(
              "SELECT COUNT(*) AS n FROM documents WHERE id = ?",
              [${JSON.stringify(pieceId)}],
            );
            return Number(r?.[0]?.n ?? 0);
          })()`,
        ),
      );
      interChezA = Number(
        await evaluate(
          a3.send,
          `(async () => {
            const r = await window.__legalosRecette.lireSqlite(
              "SELECT COUNT(*) AS n FROM intercalaires_personnalises WHERE id = ?",
              [${JSON.stringify(intercalaireId)}],
            );
            return Number(r?.[0]?.n ?? 0);
          })()`,
        ),
      );
      if (pieceChezA === 1) break;
      await sleep(500);
    }
    if (pieceChezA !== 1) fail("pièce absente de l'autre poste après retrait");
    ok("autre poste : pièce conservée");
    await arreter(a3);

    // ——— S5 : intercalaire d'un dossier restreint absent chez le collab non autorisé ———
    const idRestreint = randomUUID();
    const interRestreint = randomUUID();
    const creeRestreint = await fetch(`${api}/dossiers`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jeton}`,
        "Content-Type": "application/json",
        "X-Poste-Id": `inter-s5-${marque}`,
      },
      body: JSON.stringify({
        id: idRestreint,
        idempotence_cle: `inter-s5-dos-${marque}`,
        nom: `Inter restreint ${marque}`,
        chemise: "bleu-classeur",
        juridiction: "TJ Lyon",
        numero_rg: `R${marque}`,
        restreint: true,
        responsable_id: "01950000-0000-7000-8000-000000000002",
      }),
    });
    if (!creeRestreint.ok) {
      fail(`créer dossier restreint → ${creeRestreint.status} ${await creeRestreint.text()}`);
    }
    const creeInterR = await fetch(`${api}/dossiers/${idRestreint}/intercalaires`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jeton}`,
        "Content-Type": "application/json",
        "X-Poste-Id": `inter-s5-${marque}`,
      },
      body: JSON.stringify({
        id: interRestreint,
        idempotence_cle: `inter-s5-int-${marque}`,
        nom: `Secret ${marque}`,
      }),
    });
    if (!creeInterR.ok) {
      fail(`créer intercalaire restreint → ${creeInterR.status} ${await creeInterR.text()}`);
    }
    await attendreSql(
      `SELECT COUNT(*) FROM intercalaires_personnalises WHERE id = '${interRestreint}' AND dossier_id = '${idRestreint}'`,
      (v) => v === "1",
    );
    ok(`intercalaire restreint ${interRestreint.slice(0, 8)}`);

    const c = await lancer("ic", "dev");
    const jetonCollab = await accessToken(api, {
      email: collabEmail,
      password: collabPassword,
      totpSecret: collabTotp,
      nomAppareil: `Inter collab ${marque}`,
    });
    if (!jetonCollab) fail("jeton collab absent");
    await login(c.send, collabEmail, collabPassword, collabTotp, `Inter collab ${marque}`);
    await sleep(14_000);

    const interditDossier = await evaluate(
      c.send,
      `(async () => {
        const r = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM dossiers WHERE id = ?",
          [${JSON.stringify(idRestreint)}],
        );
        return Number(r?.[0]?.n ?? 0);
      })()`,
    );
    const interditInter = await evaluate(
      c.send,
      `(async () => {
        const r = await window.__legalosRecette.lireSqlite(
          "SELECT COUNT(*) AS n FROM intercalaires_personnalises WHERE id = ? OR dossier_id = ?",
          [${JSON.stringify(interRestreint)}, ${JSON.stringify(idRestreint)}],
        );
        return Number(r?.[0]?.n ?? 0);
      })()`,
    );
    const sqliteInter = await sqliteLocal(
      "ic",
      `SELECT COUNT(*) FROM intercalaires_personnalises WHERE dossier_id = '${idRestreint}'`,
    );
    if (Number(interditDossier) !== 0) fail("dossier restreint présent chez collab");
    if (Number(interditInter) !== 0) fail("intercalaire restreint présent chez collab (hooks)");
    if (String(sqliteInter) !== "0") {
      fail(`intercalaire restreint présent dans SQLite collab (${sqliteInter})`);
    }
    ok("S5 : intercalaire du dossier restreint absent du SQLite du poste non autorisé");

    await arreter(c);
    ok("tous les critères");
  } catch (err) {
    for (const child of enfants) {
      console.error(child.logTail?.() ?? "");
    }
    throw err;
  } finally {
    for (const child of [...enfants]) {
      await stopApp(child);
    }
    session.fermer();
  }
  session.resetPostes(["ia", "ib", "ic"]);
}

main().catch((err) => {
  console.error(`intercalaires-tauri: FAIL — ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
