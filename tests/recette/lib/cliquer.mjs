/**
 * Vrai clic de souris dans la page (CDP `Input.dispatchMouseEvent`), au centre de l'élément. Échoue si l'élément est
 * absent, caché, inactif, de taille nulle, hors de la fenêtre après défilement, ou recouvert par un autre : un
 * `.click()` JavaScript, lui, réussit sur un bouton que personne ne peut voir (consigne du 28/12/2026, C1).
 *
 * Les messages d'échec nomment l'élément par son sélecteur, jamais par le contenu de l'écran.
 */

const PAUSE_MS = 80;
const DELAI_MS = 5_000;
const DELAI_CDP_MS = 30_000;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function evaluer(send, expression) {
  let minuteur;
  const delai = new Promise((_, rejeter) => {
    minuteur = setTimeout(() => rejeter(new Error("cdp sans réponse")), DELAI_CDP_MS);
  });
  const message = await Promise.race([
    send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }),
    delai,
  ]).finally(() => clearTimeout(minuteur));
  const erreur = message.result?.exceptionDetails;
  if (erreur) throw new Error(String(erreur.exception?.description ?? erreur.text ?? "évaluation").slice(0, 300));
  return message.result?.result?.value;
}

/** Exécutée dans la page : position du clic, ou raison de le refuser. */
function situer(selecteur, texte) {
  const norme = (brut) => (brut ?? "").replace(/[\s\u00a0\u202f]+/gu, " ").replace(/’/gu, "'").trim();
  const candidats = [...document.querySelectorAll(selecteur)].filter(
    (e) => texte === null || norme(e.textContent) === norme(texte),
  );
  if (candidats.length === 0) return { refus: "absent de la page" };
  if (candidats.length > 1) return { refus: `ambigu (${String(candidats.length)} éléments)` };
  const [element] = candidats;
  if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) {
    return { refus: "caché" };
  }
  if (element.matches(":disabled") || element.closest("[inert]") !== null) return { refus: "inactif" };
  const dansLaFenetre = (r) => {
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    return x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight;
  };
  let cadre = element.getBoundingClientRect();
  // 1 px : la taille des textes réservés aux lecteurs d'écran.
  if (cadre.width <= 1 || cadre.height <= 1) return { refus: "de taille nulle" };
  if (!dansLaFenetre(cadre)) {
    // Ce que ferait l'utilisateur avec la molette.
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    cadre = element.getBoundingClientRect();
    if (!dansLaFenetre(cadre)) return { refus: "hors de la fenêtre" };
  }
  const x = cadre.left + cadre.width / 2;
  const y = cadre.top + cadre.height / 2;
  const touche = document.elementFromPoint(x, y);
  if (touche !== element && !element.contains(touche)) {
    const par = touche === null ? "rien" : (touche.getAttribute("data-testid") ?? touche.tagName.toLowerCase());
    return { refus: `recouvert par ${par}` };
  }
  window.__legalosClicRecu = false;
  element.addEventListener("click", () => {
    window.__legalosClicRecu = true;
  }, { once: true, capture: true });
  return { x, y, page: performance.timeOrigin };
}

/**
 * Clique sur l'unique élément désigné par `selecteur` (et, si donné, par son `texte` exact). L'écran a `delaiMs` pour se
 * stabiliser ; passé ce délai, la raison du refus est levée.
 */
export async function cliquer(send, selecteur, { texte = null, delaiMs = DELAI_MS } = {}) {
  const appel = `(${situer.toString()})(${JSON.stringify(selecteur)}, ${JSON.stringify(texte)})`;
  const nom = texte === null ? selecteur : `${selecteur} « ${texte} »`;
  const debut = Date.now();
  let precedent = null;
  let refus = "page muette";
  for (;;) {
    const vu = await evaluer(send, appel);
    if (vu !== undefined && vu.refus === undefined) {
      // Deux lectures au même endroit : l'élément ne bouge plus.
      if (precedent !== null && Math.abs(precedent.x - vu.x) < 1 && Math.abs(precedent.y - vu.y) < 1) {
        await clicEn(send, vu);
        await verifierRecu(send, nom, vu.page);
        return;
      }
      precedent = vu;
    } else {
      precedent = null;
      refus = vu?.refus ?? "page muette";
    }
    if (Date.now() - debut > delaiMs) throw new Error(`clic impossible sur ${nom} : ${precedent === null ? refus : "en mouvement"}`);
    await pause(PAUSE_MS);
  }
}

async function clicEn(send, { x, y }) {
  const commun = { x, y, pointerType: "mouse" };
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...commun });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", buttons: 1, clickCount: 1, ...commun });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", buttons: 0, clickCount: 1, ...commun });
}

async function verifierRecu(send, nom, page) {
  // Lecture impossible : la page se recharge peut-être. Seule une page qui répond tranche.
  let lu;
  for (let essai = 0; essai < 40 && lu === undefined; essai += 1) {
    lu = await evaluer(send, "({ recu: window.__legalosClicRecu === true, page: performance.timeOrigin })").catch(() => undefined);
    if (lu === undefined) await pause(PAUSE_MS);
  }
  // Page rechargée par le clic : il a bien été reçu.
  if (lu !== undefined && (lu.page !== page || lu.recu)) return;
  throw new Error(`clic non reçu par ${nom}`);
}

/** Clique dans un champ, remplace son contenu et y tape `valeur` au clavier. */
export async function taperDans(send, selecteur, valeur, options) {
  await cliquer(send, selecteur, options);
  const touche = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 };
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", commands: ["selectAll"], ...touche });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...touche });
  if (valeur === "") await presser(send, "Backspace", 8);
  else await send("Input.insertText", { text: valeur });
}

export async function presser(send, touche, code, texte) {
  const commun = { key: touche, code: touche, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...commun, ...(texte ? { text: texte } : {}) });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...commun });
}

/**
 * Essai négatif de `cliquer`, dans la page en cours : un bouton caché, vide, réservé aux lecteurs d'écran, inactif, hors
 * de la page ou recouvert est refusé et ne reçoit rien ; le même bouton, visible, est cliqué. Rend les refus obtenus.
 */
export async function eprouverCliquer(send) {
  const CAS = [
    ["cache", "display:none", "caché"],
    ["invisible", "visibility:hidden", "caché"],
    ["transparent", "opacity:0", "caché"],
    ["vide", "width:0;height:0;padding:0;border:0;overflow:hidden", "de taille nulle"],
    ["lecteur", "width:1px;height:1px;padding:0;border:0;overflow:hidden", "de taille nulle"],
    ["hors", "left:-5000px", "hors de la fenêtre"],
    ["recouvert", "", "recouvert par essai-clic-voile"],
    ["inactif", "", "inactif"],
    ["visible", "", null],
  ];
  const refus = {};
  for (const [nom, style, attendu] of CAS) {
    await evaluer(
      send,
      `(() => {
        document.getElementById("essai-clic")?.remove();
        const zone = document.createElement("div");
        zone.id = "essai-clic";
        const bouton = document.createElement("button");
        bouton.dataset.testid = "essai-clic";
        bouton.textContent = "Essai";
        bouton.style.cssText = "position:fixed;left:40px;top:40px;width:120px;height:40px;z-index:99998;" + ${JSON.stringify(style)};
        bouton.disabled = ${JSON.stringify(nom === "inactif")};
        window.__essaiClics = 0;
        bouton.addEventListener("click", () => { window.__essaiClics += 1; });
        zone.append(bouton);
        if (${JSON.stringify(nom === "recouvert")}) {
          const voile = document.createElement("div");
          voile.dataset.testid = "essai-clic-voile";
          voile.style.cssText = "position:fixed;inset:0;z-index:99999";
          zone.append(voile);
        }
        document.body.append(zone);
      })()`,
    );
    const obtenu = await cliquer(send, "[data-testid=essai-clic]", { delaiMs: 300 }).then(
      () => null,
      (erreur) => erreur.message,
    );
    const clics = await evaluer(send, `(() => { document.getElementById("essai-clic")?.remove(); return window.__essaiClics; })()`);
    if (attendu === null ? obtenu !== null || clics !== 1 : !obtenu?.endsWith(attendu) || clics !== 0) {
      throw new Error(`essai de cliquer « ${nom} » : obtenu ${obtenu ?? "aucun refus"}, ${String(clics)} clic(s)`);
    }
    if (attendu !== null) refus[nom] = attendu;
  }
  return refus;
}
