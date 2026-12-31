/**
 * Poste d'essai des recettes de session : démarrage, arrêt, lecture de ses fichiers et gestes de l'utilisateur, tous
 * au vrai clic. La base fermée se lit sur une copie : l'original n'est jamais ouvert ni modifié.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cliquer, presser, taperDans } from "./cliquer.mjs";
import { effacerPosteLocal, entreesPresentes, lieuxPoste } from "./effacer-poste.mjs";
import { sleep } from "./poste-session.mjs";

const ECRAN_VERROU = "[data-testid=ecran-connexion][data-etat=verrou]";

/** Espaces insécables ramenées à une espace, apostrophes typographiques à l'apostrophe droite. */
export const norme = (texte) => String(texte ?? "").replace(/[\s\u00a0\u202f]+/gu, " ").replace(/’/gu, "'").trim();

/** Windows refuse de renommer un fichier qu'un programme tient sans partage de suppression, comme le fait SQLite. */
export function renommageAccepte(fichier) {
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

const TENIR = {
  /** Aucun partage : personne ne peut plus l'ouvrir ni le renommer, comme un document ouvert dans Word. */
  "sans-partage": [
    "import ctypes, sys",
    "from ctypes import wintypes",
    "k = ctypes.WinDLL('kernel32', use_last_error=True)",
    "k.CreateFileW.restype = wintypes.HANDLE",
    "k.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]",
    "h = k.CreateFileW(sys.argv[1], 0xC0000000, 0, None, 3, 0x80, None)",
    "assert h != wintypes.HANDLE(-1).value, ctypes.get_last_error()",
  ],
  sqlite: ["import sqlite3, sys", "h = sqlite3.connect(sys.argv[1])", "h.execute('SELECT count(*) FROM sqlite_master').fetchone()"],
};

/** Un autre programme ouvre `fichier` et le garde jusqu'à `lacher()`. */
export function tenirFichier(fichier, facon) {
  const code = [...TENIR[facon], "print('tenu', flush=True)", "sys.stdin.read()"].join("\n");
  const enfant = spawn("python", ["-I", "-c", code, fichier], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const fin = new Promise((resolve) => enfant.once("exit", resolve));
  return new Promise((resolve, reject) => {
    enfant.once("error", reject);
    enfant.once("exit", (sortie) => reject(new Error(`le programme témoin n'a pas pu tenir le fichier (${sortie})`)));
    enfant.stdout.on("data", (bloc) => {
      if (String(bloc).includes("tenu")) {
        resolve({
          async lacher() {
            enfant.stdin.end();
            await fin;
          },
        });
      }
    });
  });
}

/**
 * @param {ReturnType<import("./poste-session.mjs").creerSession>} session
 * @param {{ id: string, port: number, instance: string }} options `instance` : adresse saisie à la connexion.
 */
export function creerPosteEssai(session, { id, port, instance }) {
  const lieux = lieuxPoste(id);
  let child = null;
  let page = null;
  const send = (...args) => page.send(...args);

  const js = (expression, delaiMs) => session.evaluate(send, expression, delaiMs);
  const present = (selecteur) => js(`document.querySelector(${JSON.stringify(selecteur)}) !== null`);
  const texteDe = async (selecteur) => norme(await js(`document.querySelector(${JSON.stringify(selecteur)})?.textContent ?? ""`));
  const clic = (selecteur, options) => cliquer(send, selecteur, options);
  const taper = (selecteur, valeur, options) => taperDans(send, selecteur, valeur, options);

  const champ = (id) => `[id="${id}"], [data-testid="${id}"]`;
  const valeur = (id) => js(`document.querySelector(${JSON.stringify(champ(id))})?.value ?? null`);

  /** Champ date ou heure, au clavier, depuis sa première partie. */
  async function saisirDate(id, attendu) {
    const essais = attendu.includes("-")
      ? [attendu.split("-").reverse().join(""), `${attendu.slice(5, 7)}${attendu.slice(8)}${attendu.slice(0, 4)}`]
      : [attendu.replace(":", ""), `${String(Number(attendu.slice(0, 2)) % 12 || 12).padStart(2, "0")}${attendu.slice(3)}${Number(attendu.slice(0, 2)) < 12 ? "A" : "P"}`];
    for (const frappe of essais) {
      await clic(champ(id));
      for (let i = 0; i < 4; i += 1) await presser(send, "ArrowLeft", 37);
      for (const touche of frappe) {
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: touche, text: touche });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: touche });
      }
      await sleep(150);
      if ((await valeur(id)) === attendu) return;
    }
    session.fail(`champ ${id} : ${attendu} attendu, ${String(await valeur(id))} obtenu`);
  }

  async function choisirOption(id, attendu) {
    const rang = await js(`[...(document.getElementById(${JSON.stringify(id)})?.options ?? [])].findIndex((o) => o.value === ${JSON.stringify(attendu)})`);
    if (rang < 0) session.fail(`liste ${id} : choix ${attendu} absent`);
    await js(`document.getElementById(${JSON.stringify(id)}).scrollIntoView({ block: "center" })`);
    await js(`document.getElementById(${JSON.stringify(id)}).focus()`);
    await presser(send, "Home", 36);
    for (let i = 0; i < rang; i += 1) await presser(send, "ArrowDown", 40);
    if ((await valeur(id)) !== attendu) session.fail(`liste ${id} : ${attendu} attendu, ${String(await valeur(id))} obtenu`);
  }

  async function attendre(description, condition, delaiMs = 30_000) {
    const debut = Date.now();
    let dernier;
    for (;;) {
      try {
        dernier = await condition();
        if (dernier) return dernier;
      } catch (err) {
        dernier = err instanceof Error ? err.message : String(err);
      }
      if (Date.now() - debut > delaiMs) return session.fail(`${description} (dernière valeur ${JSON.stringify(dernier)})`);
      await sleep(200);
    }
  }

  /** Vrai pendant toute la durée : une seule lecture fausse fait échouer. */
  async function tenirPendant(description, condition, dureeMs) {
    const debut = Date.now();
    while (Date.now() - debut < dureeMs) {
      if (!(await condition())) session.fail(description);
      await sleep(250);
    }
  }

  /** Commande Tauri appelée à la main, comme le ferait une interface compromise. Rend `ok` ou le code du refus, jamais la réponse. */
  const commande = (nom, args = {}) =>
    js(
      `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(nom)}, ${JSON.stringify(args)}).then(
        () => "ok",
        (err) => "refus:" + (typeof err === "string" ? err : JSON.stringify(err)),
      )`,
    );

  const sqlite = (sql) => js(`window.__legalosRecette.lireSqlite(${JSON.stringify(sql)})`);

  /** Lit la base du disque, application arrêtée ou base fermée, sur une copie. */
  function lireDisque(sql) {
    const dossier = mkdtempSync(join(tmpdir(), "legalos-lecture-"));
    try {
      const copie = join(dossier, "copie.db");
      copyFileSync(lieux.base, copie);
      if (existsSync(lieux.wal)) copyFileSync(lieux.wal, `${copie}-wal`);
      const code =
        "import json, sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nprint(json.dumps(c.execute(sys.argv[2]).fetchall()))\nc.close()";
      const r = spawnSync("python", ["-I", "-c", code, copie, sql], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
      if (r.status !== 0) throw new Error(`lecture de la base du disque : ${String(r.stderr).slice(-200)}`);
      return JSON.parse(r.stdout);
    } finally {
      rmSync(dossier, { recursive: true, force: true });
    }
  }

  return {
    id,
    lieux,
    js,
    present,
    texteDe,
    clic,
    taper,
    valeur,
    saisirDate,
    choisirOption,
    attendre,
    tenirPendant,
    commande,
    sqlite,
    lireDisque,
    get page() {
      return page;
    },
    get send() {
      return send;
    },
    enMarche: () => child !== null,

    async demarrer() {
      if (child !== null) throw new Error(`poste ${id} déjà lancé`);
      child = session.startApp(id, port);
      await session.waitCdp(child);
      page = await session.connectCdp(port, { diagnostic: true });
      await attendre("interface chargée", () => js(`typeof window.__legalosRecette?.lireSqlite === "function"`), 60_000);
    },
    /** L'application se relance d'elle-même : la suivre jusqu'à sa nouvelle page. */
    async suivreRelance() {
      page.ws.close();
      const avant = child.pid;
      child = await session.adopterRelance(child);
      await session.waitCdp(child);
      page = await session.connectCdp(port, { diagnostic: true });
      await attendre("interface rechargée", () => js(`typeof window.__legalosRecette?.lireSqlite === "function"`), 60_000);
      return { avant, apres: child.pid };
    },
    /** Ferme la fenêtre comme par sa croix (WM_CLOSE) et attend la fin de l'application. Rend l'heure de la demande. */
    async fermerFenetre() {
      const demande = Date.now();
      spawnSync("taskkill", ["/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
      while (child.exitCode === null && Date.now() - demande < 20_000) await sleep(200);
      if (child.exitCode === null) throw new Error("la fenêtre ne s'est pas fermée");
      await this.arreter();
      return demande;
    },
    async arreter() {
      if (child === null) return;
      page?.ws.close();
      await session.stopApp(child);
      child = null;
      page = null;
    },
    remettreAZero: () => effacerPosteLocal(id),

    // ----- État affiché -----
    /** À un échec : les repères de l'écran, sans son contenu, et une capture. */
    async decrire() {
      const reperes = await js(`JSON.stringify([...document.querySelectorAll("[data-testid]")].slice(0, 25).map((e) => e.dataset.testid))`, 5_000);
      console.error(`${id} : repères à l'écran ${reperes} ; entrées au trousseau : ${entreesPresentes(id).join() || "aucune"}`);
      const capture = await Promise.race([send("Page.captureScreenshot", { format: "png" }), sleep(8_000)]);
      const fichier = join(tmpdir(), `legalos-echec-${id}.png`);
      if (capture?.result?.data) writeFileSync(fichier, Buffer.from(capture.result.data, "base64"));
      console.error(`${id} : capture ${capture?.result?.data ? fichier : "impossible"}`);
    },
    /** Montée depuis le chargement de la page, même un instant avant que la recette ne regarde. */
    coqueVue: () => js("window.__legalosRecette.coqueVue()"),
    ecran: () => session.ecranAuth(send),
    attendreEcran: (ecrans, delaiMs, description) => session.attendreEcran(send, ecrans, delaiMs, description),
    attendreCoque: (delaiMs = 60_000) => attendre("coque ouverte et base lisible", () => session.coquePrete(send), delaiMs),
    texteAffiche: async () => norme(await js("document.body.innerText")),
    /** Tout le document, textes masqués compris. */
    texteDuDocument: async () => norme(await js("document.documentElement.textContent")),

    // ----- Session -----
    connecter: (compte) => session.saisirConnexion(send, { ...compte, instance }),
    async ouvrirMenu(testid) {
      await clic("[data-testid=menu-compte]");
      await clic(`[data-testid=${testid}]`);
    },
    async demander(testid) {
      await clic("[data-testid=menu-compte]");
      await clic(`[data-testid=${testid}]`);
      await attendre("nombre de modifications lu", () => present("[data-testid=dialogue-compte][data-lu=oui]"), 30_000);
      return texteDe("[data-testid=dialogue-compte]");
    },
    async deconnecter() {
      await session.deconnecter(send);
    },
    async verrouiller() {
      await clic("[data-testid=menu-compte]");
      await clic("[data-testid=menu-compte-verrouiller]");
      await attendre("écran de verrou", () => present(ECRAN_VERROU), 10_000);
    },
    /** Saisit un mot de passe au verrou et rend le message affiché, vide si la coque s'ouvre. */
    async essayerMotDePasse(motDePasse) {
      if (motDePasse !== "") await taper("#connexion-deverrouiller", motDePasse);
      // Le message précédent est retiré pendant la vérification : on attend celui de cet essai.
      await js(`(() => {
        const suite = [];
        window.__messagesVerrou = suite;
        const noter = () => {
          const message = document.querySelector("[data-testid=verrou-erreur]")?.textContent ?? null;
          const bouton = document.querySelector("[data-testid=connexion-continuer]");
          suite.push({ message, occupe: bouton?.disabled === true });
        };
        window.__veilleVerrou?.disconnect();
        window.__veilleVerrou = new MutationObserver(noter);
        window.__veilleVerrou.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
      })()`);
      await clic("[data-testid=connexion-continuer]");
      return attendre(
        "réponse au mot de passe",
        async () => {
          const vu = await session.ecranAuth(send);
          if (vu === "local" || vu === "login" || vu === "creds") return { ecran: vu };
          const suite = await js("window.__messagesVerrou");
          const rangOccupe = suite.findIndex((s) => s.occupe);
          const apres = rangOccupe < 0 ? null : suite.slice(rangOccupe + 1).find((s) => !s.occupe && s.message !== null);
          return apres ? { ecran: "verrou", message: norme(apres.message) } : null;
        },
        60_000,
      );
    },
    async ouvrirReglages() {
      await clic("[data-testid=menu-compte]");
      await clic("[data-testid=menu-reglages]");
      await attendre("Réglages", () => present("[data-testid=se-reconnecter]"), 15_000);
    },
    async seReconnecter() {
      await this.ouvrirReglages();
      await clic("[data-testid=se-reconnecter]");
    },

    // ----- Données -----
    file: async () => Number((await sqlite("SELECT COUNT(*) AS n FROM ps_crud"))[0].n),
    fileDuDisque: () => Number(lireDisque("SELECT COUNT(*) FROM ps_crud")[0][0]),
    modifier: (table, idLigne, champ, valeur) =>
      js(
        `window.__legalosRecette.patchChamp(${[table, idLigne, champ, valeur].map((v) => JSON.stringify(v)).join(", ")}).then(() => true)`,
      ),
    /** Fichiers de la base où `marque` apparaît, en octets. */
    marqueDansLaBase(marque) {
      const motifs = [Buffer.from(marque, "utf8"), Buffer.from(marque, "utf16le")];
      return [lieux.base, lieux.wal]
        .filter((fichier) => existsSync(fichier))
        .filter((fichier) => {
          const octets = readFileSync(fichier);
          return motifs.some((motif) => octets.includes(motif));
        })
        .map((fichier) => basename(fichier));
    },
    async attendreBaseLiberee(delaiMs = 20_000) {
      const debut = Date.now();
      await attendre("plus aucun accès à la base", () => renommageAccepte(lieux.base), delaiMs);
      return Date.now() - debut;
    },
  };
}
