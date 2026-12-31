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
function situer(selecteur, texte, dans) {
  // Avant son premier affichage, la page ignore l'appui et ne reçoit que le relâchement : personne ne clique sur rien.
  if (performance.getEntriesByName("first-contentful-paint").length === 0 && performance.now() < 5_000) {
    return { refus: "page pas encore affichée" };
  }
  const norme = (brut) => (brut ?? "").replace(/[\s\u00a0\u202f]+/gu, " ").replace(/’/gu, "'").trim();
  const candidats = [...document.querySelectorAll(selecteur)].filter(
    (e) =>
      (texte === null || norme(e.textContent) === norme(texte)) &&
      (dans === null || norme(e.closest(dans.selecteur)?.textContent).includes(norme(dans.texte))),
  );
  if (candidats.length === 0) return { refus: "absent de la page" };
  if (candidats.length > 1) return { refus: `ambigu (${String(candidats.length)} éléments)` };
  const [element] = candidats;
  if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) {
    return { refus: "caché" };
  }
  if (element.matches(":disabled") || element.closest("[inert]") !== null) return { refus: "inactif" };
  // 1 px : la taille des textes réservés aux lecteurs d'écran.
  const taille = element.getBoundingClientRect();
  if (taille.width <= 1 || taille.height <= 1) return { refus: "de taille nulle" };
  const point = () => {
    const cadre = element.getBoundingClientRect();
    const x = cadre.left + cadre.width / 2;
    const y = cadre.top + cadre.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return { refus: "hors de la fenêtre" };
    const touche = document.elementFromPoint(x, y);
    if (touche !== null && element.contains(touche)) return { x, y };
    const par = touche === null ? "rien" : (touche.getAttribute("data-testid") ?? touche.tagName.toLowerCase());
    return { refus: `recouvert par ${par}` };
  };
  let vise = point();
  if (vise.refus !== undefined) {
    // Ce que ferait l'utilisateur avec la molette : elle ne fait pas défiler un cadre « overflow: hidden ».
    const figes = [];
    for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(parent);
      const fige = (axe) => axe === "hidden" || axe === "clip";
      if (fige(overflowX)) figes.push([parent, "scrollLeft", parent.scrollLeft]);
      if (fige(overflowY)) figes.push([parent, "scrollTop", parent.scrollTop]);
    }
    element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    for (const [parent, axe, avant] of figes) parent[axe] = avant;
    vise = point();
    if (vise.refus !== undefined) return vise;
  }
  window.__legalosClicRecu = false;
  // Ce que la page a reçu, pour expliquer un clic perdu ; aucun nouvel essai n'est fait.
  window.__legalosEvenements ??= (() => {
    const recus = [];
    for (const type of ["pointerdown", "pointerup", "pointercancel", "click", "blur", "visibilitychange"]) {
      window.addEventListener(type, ({ target }) => {
        recus.push(`${type} ${target?.id || target?.dataset?.testid || target?.nodeName || "fenêtre"}`);
      }, { capture: true });
    }
    return recus;
  })();
  window.__legalosEvenements.length = 0;
  element.addEventListener("click", () => {
    window.__legalosClicRecu = true;
  }, { once: true, capture: true });
  return { ...vise, page: performance.timeOrigin };
}

/** Point à viser sur l'élément, une fois visible et immobile. Passé `delaiMs`, la raison du refus est levée. */
async function viser(send, selecteur, { texte = null, dans = null, delaiMs = DELAI_MS }) {
  const appel = `(${situer.toString()})(${JSON.stringify(selecteur)}, ${JSON.stringify(texte)}, ${JSON.stringify(dans)})`;
  const nom = [selecteur, texte, dans && `dans ${dans.selecteur} « ${dans.texte} »`].filter(Boolean).join(" ");
  const debut = Date.now();
  let precedent = null;
  let refus = "page muette";
  for (;;) {
    const vu = await evaluer(send, appel);
    if (vu !== undefined && vu.refus === undefined) {
      // Deux lectures au même endroit : l'élément ne bouge plus.
      if (precedent !== null && Math.abs(precedent.x - vu.x) < 1 && Math.abs(precedent.y - vu.y) < 1) {
        return { ...vu, nom };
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

/**
 * Clique sur l'unique élément désigné par `selecteur` (et, si donné, par son `texte` exact). L'écran a `delaiMs` pour se
 * stabiliser. `dans` : ligne ou bloc qui contient l'élément, reconnu à son texte. `fois: 2` : double clic.
 */
export async function cliquer(send, selecteur, { fois = 1, ...options } = {}) {
  const vise = await viser(send, selecteur, options);
  await clicEn(send, vise, fois);
  await verifierRecu(send, vise);
}

/** Amène la souris sur l'élément, mêmes options que `cliquer`, sans cliquer. */
export async function survoler(send, selecteur, options = {}) {
  const { x, y } = await viser(send, selecteur, options);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, pointerType: "mouse" });
}

/** Attend que `expression`, évaluée dans la page, soit vraie, et rend sa valeur. `quoi` : ce qui manque à l'échec. */
export async function attendrePage(send, quoi, expression, delaiMs = 15_000) {
  const debut = Date.now();
  for (;;) {
    // Page en cours de rechargement : illisible un instant.
    const valeur = await evaluer(send, expression).catch(() => undefined);
    if (valeur) return valeur;
    if (Date.now() - debut > delaiMs) throw new Error(`${quoi} (dernière valeur ${JSON.stringify(valeur)})`);
    await pause(PAUSE_MS);
  }
}

async function clicEn(send, { x, y }, fois) {
  const commun = { x, y, pointerType: "mouse" };
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...commun });
  for (let clickCount = 1; clickCount <= fois; clickCount += 1) {
    await send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", buttons: 1, clickCount, ...commun });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", buttons: 0, clickCount, ...commun });
  }
}

async function verifierRecu(send, { nom, page }) {
  // Lecture impossible : la page se recharge peut-être. Seule une page qui répond tranche.
  let lu;
  for (let essai = 0; essai < 40 && lu === undefined; essai += 1) {
    lu = await evaluer(send, "({ recu: window.__legalosClicRecu === true, page: performance.timeOrigin })").catch(() => undefined);
    if (lu === undefined) await pause(PAUSE_MS);
  }
  // Page rechargée par le clic : il a bien été reçu.
  if (lu !== undefined && (lu.page !== page || lu.recu)) return;
  const recus = await evaluer(send, "[document.visibilityState, ...window.__legalosEvenements].join(', ')").catch(() => "page muette");
  throw new Error(`clic non reçu par ${nom} (page : ${recus})`);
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
 * de la page, coupé ou recouvert est refusé et ne reçoit rien ; le même bouton, visible ou à portée de molette, est
 * cliqué. Rend les refus obtenus.
 */
export async function eprouverCliquer(send) {
  const CAS = [
    ["cache", "display:none", "caché"],
    ["invisible", "visibility:hidden", "caché"],
    ["transparent", "opacity:0", "caché"],
    ["vide", "width:0;height:0;padding:0;border:0;overflow:hidden", "de taille nulle"],
    ["lecteur", "width:1px;height:1px;padding:0;border:0;overflow:hidden", "de taille nulle"],
    ["hors", "left:-5000px", "hors de la fenêtre"],
    ["coupe", "position:static;margin-top:150px", "recouvert par essai-clic-voile"],
    ["recouvert", "", "recouvert par essai-clic-voile"],
    ["inactif", "", "inactif"],
    ["defilant", "position:static;margin-top:150px", null],
    ["visible", "", null],
  ];
  // Cadre plus petit que son contenu : la molette atteint le bouton si le cadre défile, jamais s'il est coupé.
  const CADRES = { coupe: "hidden", defilant: "auto" };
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
        const voile = document.createElement("div");
        voile.dataset.testid = "essai-clic-voile";
        const debord = ${JSON.stringify(CADRES[nom] ?? null)};
        voile.style.cssText = "position:fixed;inset:0;z-index:" + (debord === null ? 99999 : 99997);
        const cadre = document.createElement("div");
        if (debord !== null) cadre.style.cssText = "position:fixed;left:40px;top:40px;width:160px;height:100px;z-index:99998;overflow:" + debord;
        cadre.append(bouton);
        zone.append(cadre);
        if (${JSON.stringify(nom === "recouvert" || nom in CADRES)}) zone.append(voile);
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
