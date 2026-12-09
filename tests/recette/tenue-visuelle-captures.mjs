#!/usr/bin/env node
/**
 * Captures Tenue visuelle : jour et nuit, 1 366 × 768, 1 920 × 1 080 et 2 560 × 1 440,
 * pour Dossiers, un dossier, Mails, Agenda, La journée, Temps, Réglages, Réglages (section « Identité du cabinet »,
 * J8), Contacts (liste, société, personne, SIREN), fiche juridiction (Général, Chambres), fiche administration,
 * et bloc Instances (sélecteur ouvert), Structure/Participations, Facturation (Factures, À facturer, Tableau) — 23 écrans × 2 thèmes × 3 tailles = 138 captures sous design/captures/tenue/.
 * Usage : node tests/recette/tenue-visuelle-captures.mjs
 * Prérequis : l'instance de démonstration (port 8188) chargée par `node tests/recette/tenue-demo.mjs`.
 * Création par SIREN : le registre n'est jamais le service public. Un petit serveur local répond avec une société
 * fictive ; l'API de démonstration est relancée avec `LEGALOS_RECHERCHE_ENTREPRISES_URL` vers ce serveur (sans toucher
 * aux volumes), puis remise dans son état d'origine à la fin, y compris en cas d'échec.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { creerSession, sleep } from "./lib/poste-session.mjs";

process.env.LEGALOS_INSTANCE_URL ??= "http://127.0.0.1:8188";
if (new URL(process.env.LEGALOS_INSTANCE_URL).port === "8088") {
  console.error("tenue-captures: FAIL — les captures visent l'instance des recettes");
  process.exit(1);
}

const TAILLES = [
  { largeur: 1366, hauteur: 768 },
  { largeur: 1920, hauteur: 1080 },
  { largeur: 2560, hauteur: 1440 },
];
const THEMES = [
  { valeur: "light", nom: "jour" },
  { valeur: "dark", nom: "nuit" },
];
const ECRANS = [
  { id: "dossiers", nav: "nav-dossiers", testid: "ecran-dossiers" },
  { id: "dossier", nav: "nav-dossiers", testid: "ecran-dossier", ouvrir: true },
  { id: "mails", nav: "nav-mails", testid: "ecran-mails" },
  { id: "agenda", nav: "nav-agenda", testid: "ecran-agenda" },
  { id: "journee", nav: "nav-journee", testid: "ecran-journee" },
  { id: "temps", menu: "menu-compte-temps", testid: "ecran-temps" },
  { id: "reglages", menu: "menu-reglages", testid: "ecran-reglages" },
  {
    id: "reglages-identite",
    menu: "menu-reglages",
    section: "reglages-section-identite-cabinet",
    testid: "identite-cabinet-complete",
  },
  { id: "contacts-liste", nav: "nav-contacts", testid: "ecran-contacts", contacts: "liste" },
  { id: "contacts-societe", nav: "nav-contacts", testid: "ecran-contacts", contacts: "societe" },
  { id: "contacts-personne", nav: "nav-contacts", testid: "ecran-contacts", contacts: "personne" },
  { id: "contacts-siren", nav: "nav-contacts", testid: "ecran-contacts", contacts: "siren" },
  { id: "contacts-structure", nav: "nav-contacts", testid: "ecran-contacts", contacts: "structure" },
  { id: "contacts-structure-vote", nav: "nav-contacts", testid: "ecran-contacts", contacts: "structure-vote" },
  { id: "contacts-structure-2020", nav: "nav-contacts", testid: "ecran-contacts", contacts: "structure-2020" },
  { id: "contacts-participations", nav: "nav-contacts", testid: "ecran-contacts", contacts: "participations" },
  {
    id: "juridiction-general",
    nav: "nav-contacts",
    testid: "ecran-contacts",
    organismes: "juridiction-general",
  },
  {
    id: "juridiction-chambres",
    nav: "nav-contacts",
    testid: "ecran-contacts",
    organismes: "juridiction-chambres",
  },
  {
    id: "administration-general",
    nav: "nav-contacts",
    testid: "ecran-contacts",
    organismes: "administration",
  },
  {
    id: "dossier-instances",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    instances: true,
  },
  {
    id: "dossier-diligences",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    diligences: "a_facturer",
  },
  {
    id: "dossier-diligences-selection",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    diligences: "selection",
  },
  {
    id: "dossier-diligences-brouillon",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    diligences: "brouillon",
  },
  {
    id: "dossier-diligences-facturees",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    diligences: "facturees",
  },
  {
    id: "facturation-factures",
    nav: "nav-facturation",
    testid: "ecran-facturation",
    facturation: "factures",
  },
  {
    id: "facturation-a-facturer",
    nav: "nav-facturation",
    testid: "ecran-facturation",
    facturation: "a-facturer",
  },
  {
    id: "facturation-tableau",
    nav: "nav-facturation",
    testid: "ecran-facturation",
    facturation: "tableau",
  },
  {
    id: "dossier-documents",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    documents: "arbre",
  },
  {
    id: "dossier-documents-creation",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    documents: "creation",
  },
  {
    id: "dossier-documents-refus",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    documents: "refus",
  },
  {
    id: "dossier-documents-corbeille",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    documents: "corbeille",
  },
  {
    id: "dossier-documents-depot",
    nav: "nav-dossiers",
    testid: "ecran-dossiers",
    documents: "depot",
  },
  {
    id: "reglages-modeles-arborescence",
    menu: "menu-reglages",
    section: "reglages-section-modeles-arborescence",
    testid: "reglages-modeles-arborescence",
  },
];

/** Registre fictif : SIREN fictif de la forme 1000000xx, sans rapport avec une entreprise réelle. */
const SIREN_REGISTRE = "100000058";
const PORT_REGISTRE = 18188;
const URL_REGISTRE = `http://host.docker.internal:${PORT_REGISTRE}/search`;

const filtreIds = (process.env.LEGALOS_CAPTURES_IDS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const ecransACapturer =
  filtreIds.length === 0 ? ECRANS : ECRANS.filter((e) => filtreIds.includes(e.id));
if (filtreIds.length > 0 && ecransACapturer.length === 0) {
  console.error(`tenue-captures: FAIL — aucun écran pour LEGALOS_CAPTURES_IDS=${filtreIds.join(",")}`);
  process.exit(1);
}

const session = creerSession("tenue-captures");
const { fail, ok, evaluate, setField } = session;
const dossier = join(session.root, "design", "captures", "tenue");
mkdirSync(dossier, { recursive: true });

function dimensions(octets) {
  return { largeur: octets.readUInt32BE(16), hauteur: octets.readUInt32BE(20) };
}

const creds = {
  email: demoEmail,
  password: demoPassword,
  secret: totpSecretB32,
  nomAppareil: `Captures tenue ${session.marque}`,
  mode: "dev",
  forcer: true,
};

// Registre fictif et API de démonstration relancée vers lui. Les volumes de la pile de démonstration restent intacts.
let registre = null;
let apiRedirigee = false;

function relancerApiDemo(urlRegistre) {
  const env = { ...process.env };
  if (urlRegistre) env.LEGALOS_RECHERCHE_ENTREPRISES_URL = urlRegistre;
  else delete env.LEGALOS_RECHERCHE_ENTREPRISES_URL;
  const resultat = spawnSync(
    "docker",
    ["compose", "-p", "legalos-demo", "--env-file", ".env.demo", "-f", "instance/docker-compose.yml", "up", "-d", "--wait", "api"],
    { cwd: session.root, env, stdio: "inherit" },
  );
  return resultat.status === 0;
}

/** Remet l'API de démonstration dans son état d'origine (variable absente, valeur par défaut du compose). */
function restaurerApiDemo() {
  if (!apiRedirigee) return;
  if (relancerApiDemo(null)) {
    apiRedirigee = false;
    console.log("tenue-captures: API de démonstration remise dans son état d'origine");
  } else {
    console.error("tenue-captures: ATTENTION — l'API de démonstration n'a pas pu être remise dans son état d'origine");
  }
}
// Filet : un arrêt brutal du script (échec hors du bloc protégé) remet aussi l'API en l'état.
process.on("exit", restaurerApiDemo);

function demarrerRegistre() {
  registre = http.createServer((req, res) => {
    const q = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("q") ?? "";
    res.writeHead(200, { "content-type": "application/json" });
    if (!q.includes(SIREN_REGISTRE)) {
      res.end(JSON.stringify({ results: [] }));
      return;
    }
    res.end(
      JSON.stringify({
        results: [
          {
            siren: SIREN_REGISTRE,
            nom_complet: "MAISON TESSIER ET FILS",
            nom_raison_sociale: "MAISON TESSIER ET FILS",
            nature_juridique: "5499",
            activite_principale: "43.32A",
            siege: { adresse: "8 QUAI SAINT-VINCENT 69001 LYON" },
            dirigeants: [
              {
                nom: "Tessier",
                prenoms: "Maxime",
                date_de_naissance: "1976-04-21",
                qualite: "Gérant",
                type_dirigeant: "personne physique",
              },
            ],
          },
        ],
      }),
    );
  });
  return new Promise((resolve, reject) => {
    registre.once("error", reject);
    registre.listen(PORT_REGISTRE, "0.0.0.0", resolve);
  });
}

let child;
let page;
try {
  await demarrerRegistre();
  apiRedirigee = true;
  if (!relancerApiDemo(URL_REGISTRE)) fail("API de démonstration non relancée vers le registre fictif");
  session.resetPostes(["tvd"]);
  ({ child, page } = await session.ouvrirPoste("tvd", "9298", creds));
} catch (err) {
  registre?.close();
  restaurerApiDemo();
  throw err;
}
const send = page.send;

async function attendre(nom, expression, delaiMs = 20_000) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (await evaluate(send, expression)) return;
    await sleep(200);
  }
  fail(`${nom} : condition non atteinte`);
}

async function vue(largeur, hauteur) {
  const reponse = await send("Emulation.setDeviceMetricsOverride", {
    width: largeur,
    height: hauteur,
    deviceScaleFactor: 1,
    mobile: false,
  });
  if (reponse.error) fail(`vue ${largeur} : ${reponse.error.message ?? "refus"}`);
}

async function theme(valeur) {
  await evaluate(
    send,
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
  );
  await sleep(200);
  const deja = await evaluate(send, `Boolean(document.getElementById("theme") && document.getElementById("theme").offsetParent)`);
  if (!deja) {
    await evaluate(send, `document.querySelector("[data-testid=menu-compte]")?.click()`);
    await attendre("menu", `Boolean(document.querySelector("[data-testid=menu-reglages]"))`, 5_000);
    await evaluate(send, `document.querySelector("[data-testid=menu-reglages]")?.click()`);
    await evaluate(send, `document.querySelector("[data-testid=reglages-section-apparence]")?.click()`);
  }
  await attendre("thème", `Boolean(document.getElementById("theme"))`);
  await setField(send, "theme", valeur);
  await attendre(
    `thème ${valeur}`,
    `document.documentElement.dataset.theme === ${JSON.stringify(valeur === "dark" ? "dark" : "light")}`,
  );
}

async function aller(ecran) {
  if (ecran.menu) {
    await evaluate(send, `document.querySelector("[data-testid=menu-compte]")?.click()`);
    await attendre(ecran.menu, `Boolean(document.querySelector("[data-testid=${ecran.menu}]"))`, 5_000);
    await evaluate(send, `document.querySelector("[data-testid=${ecran.menu}]")?.click()`);
    if (ecran.section) {
      await attendre(ecran.section, `Boolean(document.querySelector("[data-testid=${ecran.section}]"))`, 10_000);
      await evaluate(send, `document.querySelector("[data-testid=${ecran.section}]")?.click()`);
    }
  } else {
    await evaluate(send, `document.querySelector("[data-testid=${ecran.nav}]")?.click()`);
  }
  if (ecran.ouvrir) {
    await attendre("liste", `Boolean(document.querySelector("[data-testid=liste-dossier]"))`);
    await evaluate(
      send,
      `(() => {
        const lignes = [...document.querySelectorAll("[data-testid=liste-dossier]")];
        const tenue = lignes.find((ligne) => (ligne.textContent || "").includes("Tenue"));
        (tenue ?? lignes[0])?.click();
        return true;
      })()`,
    );
  }
  await attendre(ecran.id, `Boolean(document.querySelector("[data-testid=${ecran.testid}]"))`);
  if (ecran.contacts) await etapeContacts(ecran.contacts);
  if (ecran.organismes) await etapeOrganismes(ecran.organismes);
  if (ecran.instances) await etapeInstances();
  if (ecran.diligences) await etapeDiligences(ecran.diligences);
  if (ecran.facturation) await etapeFacturation(ecran.facturation);
  if (ecran.documents) await etapeDocuments(ecran.documents);
  await sleep(300);
}

/** Intercalaire Documents du dossier Tenue (arbre, saisie, refus, corbeille, dépôt). */
async function etapeDocuments(mode) {
  await attendre("liste dossiers", `Boolean(document.querySelector("[data-testid=liste-dossier]"))`);
  await evaluate(
    send,
    `(() => {
      const lignes = [...document.querySelectorAll("[data-testid=liste-dossier]")];
      const tenue = lignes.find((ligne) => (ligne.textContent || "").includes("Tenue"));
      (tenue ?? lignes[0])?.click();
      return true;
    })()`,
  );
  await attendre("dossier ouvert", `Boolean(document.querySelector("[data-testid=ecran-dossier]"))`);
  await evaluate(send, `document.querySelector("[data-testid=intercalaire-documents]")?.click(); true`);
  await attendre("arbre documents", `Boolean(document.querySelector("[data-testid=documents-arbre]"))`);
  await attendre(
    "sous-chemises modèle",
    `document.querySelectorAll("[data-testid=repertoire]").length > 0`,
  );
  // Ouvre la première sous-chemise (captures « sous-chemise ouverte »).
  await evaluate(
    send,
    `document.querySelector("[data-testid=repertoire] .classeur-arbre__nom")?.click()
      || document.querySelector("[data-testid=repertoire]")?.click(); true`,
  );
  await attendre(
    "contenu sous-chemise ou vide",
    `Boolean(document.querySelector("[data-testid=documents-contenu]"))`,
  );
  await sleep(300);
  if (mode === "creation") {
    // Création à la racine : plus prévisible pour le champ visible dans l'arbre.
    await evaluate(
      send,
      `document.querySelector("[data-testid=documents-fil] button")?.click()
        || document.querySelector("[data-testid=documents-arbre]")?.click(); true`,
    );
    await sleep(200);
    await evaluate(send, `document.querySelector("[data-testid=documents-nouvelle-sous-chemise]")?.click(); true`);
    await attendre("saisie sous-chemise", `Boolean(document.querySelector("[data-testid=documents-creation] input"))`);
  }
  if (mode === "refus") {
    const nomExistant = await evaluate(
      send,
      `(() => {
        const bouton = document.querySelector("[data-testid=repertoire] .classeur-arbre__nom");
        return (bouton?.textContent || "").trim();
      })()`,
    );
    if (!nomExistant || typeof nomExistant !== "string") fail("refus doublon : nom de sous-chemise introuvable");
    await evaluate(
      send,
      `document.querySelector("[data-testid=documents-fil] button")?.click()
        || document.querySelector("[data-testid=documents-arbre]")?.click(); true`,
    );
    await sleep(200);
    await evaluate(send, `document.querySelector("[data-testid=documents-nouvelle-sous-chemise]")?.click(); true`);
    await attendre("saisie sous-chemise", `Boolean(document.querySelector("[data-testid=documents-creation] input"))`);
    const nomJson = JSON.stringify(nomExistant);
    await evaluate(
      send,
      `(() => {
        const input = document.querySelector("[data-testid=documents-creation] input");
        if (!input) return false;
        const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        proto?.set?.call(input, ${nomJson});
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        return true;
      })()`,
    );
    await attendre(
      "refus doublon",
      `Boolean(document.querySelector("[data-testid=documents-creation] .classeur-ren--err, [data-testid=documents-creation] [aria-invalid=true]"))
        || (document.body.innerText || "").includes("déjà pris")`,
    );
  }
  if (mode === "corbeille") {
    await evaluate(
      send,
      `document.querySelector("[data-testid=documents-corbeille] button")?.click() || document.querySelector("[data-testid=documents-corbeille]")?.click(); true`,
    );
    await attendre(
      "corbeille active",
      `document.querySelector("[data-testid=documents-corbeille]")?.getAttribute("aria-selected") === "true"`,
    );
  }
  if (mode === "depot") {
    const docId = await evaluate(
      send,
      `(async () => {
        const visible = document.querySelector("[data-testid=document]")?.getAttribute("data-document-id");
        if (visible) return visible;
        const rows = await window.__legalosRecette.lireSqlite(
          "SELECT d.id AS id FROM documents d JOIN dossiers dos ON dos.id = d.dossier_id WHERE dos.nom LIKE 'Tenue%' AND (d.supprime_le IS NULL OR d.supprime_le = '') LIMIT 1",
        );
        return rows?.[0]?.id || "00000000-0000-5000-a000-000000000001";
      })()`,
    );
    await evaluate(
      send,
      `(() => {
        const entree = {
          documentId: ${JSON.stringify(docId)},
          dossierId: "tenue-depot",
          nom: "Depot en cours.pdf",
          empreinte: ${JSON.stringify("0".repeat(64))},
          chemin: "cache/depot-en-cours.pdf",
        };
        localStorage.setItem("legalos.fusion.attente", JSON.stringify([entree]));
        window.dispatchEvent(new CustomEvent("legalos-classeur-simuler", {
          detail: { message: "1 fichier en attente d'envoi (reprise à la reconnexion)." },
        }));
        return true;
      })()`,
    );
    await attendre(
      "avis dépôt en cours",
      `Boolean(document.querySelector("[data-testid=documents-avis]"))
        || Boolean(document.querySelector("[data-testid=document-attente-envoi]"))`,
    );
  }
}

async function etapeFacturation(onglet) {
  await attendre(
    "écran facturation",
    `Boolean(document.querySelector("[data-testid=ecran-facturation]"))`,
  );
  const testid =
    onglet === "a-facturer"
      ? "facturation-onglet-a-facturer"
      : onglet === "tableau"
        ? "facturation-onglet-tableau"
        : "facturation-onglet-factures";
  await evaluate(send, `document.querySelector("[data-testid=${testid}]")?.click(); true`);
  await attendre(
    `onglet ${onglet}`,
    `document.querySelector("[data-testid=ecran-facturation]")?.dataset?.onglet === ${JSON.stringify(onglet)}`,
  );
}

/** Texte d'une ligne de la liste des contacts, espaces insécables compris. */
const LIGNE_CONTACT = `[...document.querySelectorAll("[data-testid=contacts-ligne]")]`;

/** Ouvre la fiche dont la ligne contient `contient` sans contenir `exclut`, et la ramène dans la liste visible. */
async function ouvrirFiche(nom, contient, exclut = []) {
  await attendre(`liste des contacts (${nom})`, `${LIGNE_CONTACT}.length > 10`);
  const choisie = await evaluate(
    send,
    `(() => {
      const contient = ${JSON.stringify(contient)};
      const exclut = ${JSON.stringify(exclut)};
      const ligne = ${LIGNE_CONTACT}.find((l) => {
        const t = (l.textContent || "").replace(/[\\u00a0\\u202f]/g, " ");
        return contient.every((m) => t.includes(m)) && !exclut.some((m) => t.includes(m));
      });
      if (!ligne) return false;
      ligne.click();
      return true;
    })()`,
  );
  if (!choisie) fail(`fiche de démonstration absente : ${nom} (node tests/recette/tenue-demo.mjs)`);
  await attendre(`fiche ${nom}`, `document.querySelector("[data-testid=contacts-ligne][data-selected=true]") !== null`);
  await sleep(500);
}

/**
 * Ramène la page en haut (le clic sur une ligne ne doit pas laisser l'écran défilé) et, si la liste a sa propre barre
 * de défilement, amène la ligne choisie au milieu de la liste. Relève les mesures de hauteur : un écran plus haut que la
 * fenêtre fait défiler la page et laisse la barre d'actions sous le bord de la capture.
 */
async function cadrerContacts(nom) {
  const mesure = await evaluate(
    send,
    `(() => {
      const liste = document.querySelector("[data-testid=contacts-liste]");
      const ligne = document.querySelector("[data-testid=contacts-ligne][data-selected=true]");
      if (liste && ligne && liste.scrollHeight > liste.clientHeight + 1) {
        liste.scrollTop += ligne.getBoundingClientRect().top - liste.getBoundingClientRect().top - liste.clientHeight / 2;
      }
      for (const el of [document.scrollingElement, ...document.querySelectorAll("*")]) {
        if (el && el.scrollTop > 0 && el !== liste) el.scrollTop = 0;
      }
      const rect = (testid) => {
        const r = document.querySelector("[data-testid=" + testid + "]")?.getBoundingClientRect();
        return r ? Math.round(r.top) + "-" + Math.round(r.bottom) : "absent";
      };
      return {
        fenetre: window.innerHeight,
        document: document.documentElement.scrollHeight,
        listeVisible: liste ? liste.clientHeight : -1,
        listeTotale: liste ? liste.scrollHeight : -1,
        ecran: rect("ecran-contacts"),
        barreActions: rect("barre-actions"),
      };
    })()`,
  );
  ok(`mesures ${nom} : ${JSON.stringify(mesure)}`);
  await sleep(300);
}

/** Écrans Contacts : liste, fiche d'une société, fiche d'une personne, création par SIREN. */
async function etapeContacts(etape) {
  await preparerContacts(etape);
  await cadrerContacts(etape);
}

/** Fiches juridiction / administration (filtre organismes, repli recherche). */
async function etapeOrganismes(etape) {
  await evaluate(
    send,
    `(() => {
      document.querySelector("[data-testid=contacts-nouveau-contact]")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      return true;
    })()`,
  );
  await attendre(
    "organismes synchronisés",
    `(async () => {
      if (typeof window.__legalosRecette?.lireSqlite !== "function") return false;
      const rows = await window.__legalosRecette.lireSqlite(
        "SELECT COUNT(*) AS n FROM contacts WHERE nature_annuaire = ?",
        ["organisme"],
      );
      return Number(rows?.[0]?.n ?? 0) >= 2;
    })()`,
    90_000,
  );
  await evaluate(send, `document.querySelector("[data-testid=nav-dossiers]")?.click(); true`);
  await sleep(400);
  await evaluate(send, `document.querySelector("[data-testid=nav-contacts]")?.click(); true`);
  await attendre("contacts", `Boolean(document.querySelector("[data-testid=ecran-contacts]"))`);

  const motifs =
    etape === "administration"
      ? ["Service des impôts des entreprises de Lyon 1 (tenue)"]
      : ["Tribunal judiciaire de Lyon (tenue)"];
  const needle = motifs[0];

  // Filtre organismes, puis recherche du nom si la liste filtrée reste vide (poll Contacts).
  await evaluate(send, `document.querySelector("[data-testid=contacts-filtre-organismes]")?.click(); true`);
  await sleep(500);
  let listeOk = await evaluate(
    send,
    `Number(document.querySelector("[data-testid=contacts-liste]")?.getAttribute("data-total") ?? "0") >= 1`,
  );
  if (!listeOk) {
    await evaluate(send, `document.querySelector("[data-testid=contacts-filtre-tous]")?.click(); true`);
    await evaluate(
      send,
      `(() => {
        const el = document.querySelector("[data-testid=contacts-recherche]");
        if (!el) return false;
        const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
        if (el._valueTracker) el._valueTracker.setValue("");
        proto.set.call(el, ${JSON.stringify(needle)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`,
    );
    await attendre(
      `recherche ${needle}`,
      `${LIGNE_CONTACT}.some((l) => (l.textContent || "").includes(${JSON.stringify(needle)}))`,
      60_000,
    );
  }

  const choisie = await evaluate(
    send,
    `(() => {
      const contient = ${JSON.stringify(motifs)};
      const ligne = ${LIGNE_CONTACT}.find((l) => {
        const t = (l.textContent || "").replace(/[\\u00a0\\u202f]/g, " ");
        return contient.every((m) => t.includes(m));
      });
      if (!ligne) return false;
      ligne.click();
      return true;
    })()`,
  );
  if (!choisie) fail(`organisme de démonstration absent : ${etape} (node tests/recette/tenue-demo.mjs)`);
  await attendre(`fiche ${etape}`, `document.querySelector("[data-testid=contacts-ligne][data-selected=true]") !== null`);
  if (etape === "juridiction-chambres") {
    await evaluate(send, `document.querySelector("[data-testid=contacts-onglet-chambres]")?.click(); true`);
    await attendre("chambres", `Boolean(document.querySelector("[data-testid=fiche-chambres-services]"))`);
  } else {
    await evaluate(send, `document.querySelector("[data-testid=contacts-onglet-general]")?.click(); true`);
    await attendre(`général ${etape}`, `Boolean(document.querySelector("[data-testid=fiche-organisme-general]"))`);
  }
  await cadrerContacts(etape);
}

/** Intercalaire Diligences du dossier Tenue (plein écran). */
async function etapeDiligences(mode) {
  await attendre("liste dossiers", `Boolean(document.querySelector("[data-testid=liste-dossier]"))`);
  if (mode === "facturees") {
    // tenue-demo pose la facturée sur le premier « Tenue — … » (ORDER BY nom → Bernard).
    // La liste UI n'est pas triée comme SQL : on ouvre ce dossier par son nom, puis on attend la sync.
    await evaluate(send, `document.querySelector("[data-testid=nav-dossiers]")?.click(); true`);
    await attendre(
      "dossier Tenue Bernard",
      `[...document.querySelectorAll("[data-testid=liste-dossier]")].some((l) => (l.textContent || "").includes("Tenue — Bernard"))`,
      120_000,
    );
    const ouvert = await evaluate(
      send,
      `(() => {
        const ligne = [...document.querySelectorAll("[data-testid=liste-dossier]")]
          .find((l) => (l.textContent || "").includes("Tenue — Bernard"));
        ligne?.click();
        return Boolean(ligne);
      })()`,
    );
    if (!ouvert) fail("dossier Tenue — Bernard absent (node tests/recette/tenue-demo.mjs)");
    await attendre("dossier ouvert", `Boolean(document.querySelector("[data-testid=ecran-dossier]"))`);
    await evaluate(send, `document.querySelector("button[data-testid=intercalaire-diligences]")?.click(); true`);
    await attendre(
      "panneau diligences",
      `Boolean(document.querySelector("div[data-testid=intercalaire-diligences]"))`,
    );
    await evaluate(
      send,
      `([...document.querySelectorAll("[data-testid=diligences-filtre]")].find((b) => (b.textContent || "").includes("Facturées")) || null)?.click(); true`,
    );
    await attendre(
      "ligne diligence facturée",
      `Boolean(document.querySelector("[data-testid=diligences-ligne][data-etat=facturee]"))`,
      120_000,
    );
  } else {
    await evaluate(
      send,
      `(() => {
        const lignes = [...document.querySelectorAll("[data-testid=liste-dossier]")];
        const tenue = lignes.find((ligne) => (ligne.textContent || "").includes("Tenue"));
        (tenue ?? lignes[0])?.click();
        return true;
      })()`,
    );
    await attendre("dossier ouvert", `Boolean(document.querySelector("[data-testid=ecran-dossier]"))`);
    await evaluate(send, `document.querySelector("button[data-testid=intercalaire-diligences]")?.click(); true`);
    await attendre(
      "panneau diligences",
      `Boolean(document.querySelector("div[data-testid=intercalaire-diligences]"))`,
    );
  }
  if (mode === "selection") {
    await evaluate(
      send,
      `([...document.querySelectorAll("[data-testid=diligences-filtre]")].find((b) => (b.textContent || "").includes("À facturer") || (b.textContent || "").includes("Toutes")) || null)?.click(); true`,
    );
    await attendre(
      "ligne diligence libre",
      `Boolean(document.querySelector("[data-testid^=diligences-coche-]"))`,
      90_000,
    );
    await evaluate(
      send,
      `(() => {
        const coche = document.querySelector("[data-testid^=diligences-coche-]");
        coche?.click();
        return Boolean(coche);
      })()`,
    );
    await attendre("dock sélection", `Boolean(document.querySelector("[data-testid=diligences-deplacer]"))`);
  }
  if (mode === "brouillon") {
    await evaluate(
      send,
      `([...document.querySelectorAll("[data-testid=diligences-filtre]")].find((b) => (b.textContent || "").includes("À facturer") || (b.textContent || "").includes("Toutes")) || null)?.click(); true`,
    );
    await attendre(
      "ligne diligence libre",
      `Boolean(document.querySelector("[data-testid^=diligences-coche-]"))`,
      90_000,
    );
    await attendre(
      "préparer facture",
      `Boolean(document.querySelector("[data-testid=diligences-preparer-facture]"))`,
      60_000,
    );
    await evaluate(
      send,
      `document.querySelector("[data-testid=diligences-preparer-facture]")?.click(); true`,
    );
    await attendre(
      "panneau brouillon",
      `Boolean(document.querySelector("[data-testid=diligences-panneau-brouillon]"))`,
      60_000,
    );
    await evaluate(
      send,
      `(() => {
        const rel = document.querySelector("[data-testid=diligences-releve-detaille]");
        if (rel && !rel.checked) rel.click();
        document.querySelector("[data-testid=diligences-afficher-releve]")?.click();
        return true;
      })()`,
    );
    await attendre(
      "relevé affiché",
      `Boolean(document.querySelector("[data-testid=diligences-releve]"))`,
      30_000,
    );
  }
}

/** Bloc Instances du dossier Tenue, sélecteur de juridiction ouvert. */
async function etapeInstances() {
  await attendre("liste dossiers", `Boolean(document.querySelector("[data-testid=liste-dossier]"))`);
  // Survol seulement : un clic ouvre le dossier plein écran et quitte l'aperçu (où vit BlocInstances).
  await evaluate(
    send,
    `(() => {
      const lignes = [...document.querySelectorAll("[data-testid=liste-dossier]")];
      const tenue = lignes.find((ligne) => (ligne.textContent || "").includes("Tenue"));
      const cible = tenue ?? lignes[0];
      if (!cible) return false;
      cible.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
      return true;
    })()`,
  );
  await attendre(
    "apercu Tenue",
    `(() => {
      const apercu = document.querySelector("[data-testid=dossiers-apercu]");
      if (!apercu) return false;
      const titre = apercu.querySelector("h2")?.textContent || "";
      return titre.includes("Tenue") || document.querySelector("[data-testid=dossier-instances]") !== null;
    })()`,
  );
  await evaluate(send, `document.querySelector("[data-testid=dossier-instances-ajouter]")?.click(); true`);
  await attendre(
    "sélecteur instances",
    `Boolean(document.querySelector("[data-testid=instance-selecteur-juridiction]"))`,
  );
  // Remonter le formulaire pour que saisine et décision entrent dans le cadrage des captures.
  await evaluate(
    send,
    `(() => {
      const form = document.querySelector("[data-testid=dossier-instances-form]");
      form?.scrollIntoView({ block: "start", inline: "nearest" });
      document.querySelector("[data-testid=instance-sens-decision]")?.scrollIntoView({ block: "nearest" });
      return true;
    })()`,
  );
  await sleep(400);
}

async function preparerContacts(etape) {
  // Une création restée ouverte d'un passage précédent est refermée (Échap), l'onglet Général est rouvert.
  await evaluate(
    send,
    `(() => {
      document.querySelector("[data-testid=contacts-nouveau-contact]")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return true;
    })()`,
  );
  await attendre("liste", `${LIGNE_CONTACT}.length > 10`);
  if (etape === "liste") {
    // Fiche affichée par défaut : celle de la première ligne.
    const selectionnee = await evaluate(send, `document.querySelector("[data-testid=contacts-ligne][data-selected=true]") !== null`);
    if (!selectionnee) {
      await evaluate(send, `${LIGNE_CONTACT}[0]?.click(); true`);
      await attendre("fiche par défaut", `document.querySelector("[data-testid=contacts-ligne][data-selected=true]") !== null`);
    }
    await sleep(500);
    return;
  }
  if (etape === "societe") {
    await ouvrirFiche("société", ["Ferrand Métal"]);
    await evaluate(send, `document.querySelector("[data-testid=contacts-onglet-general]")?.click(); true`);
    await attendre("fiche société", `Boolean(document.querySelector("[data-testid=contacts-siren]"))`);
    await sleep(300);
    return;
  }
  if (etape === "structure" || etape === "structure-vote" || etape === "structure-2020") {
    await ouvrirFiche("société", ["Ferrand Métal"]);
    await evaluate(send, `document.querySelector("[data-testid=contacts-onglet-structure]")?.click(); true`);
    await attendre(
      "onglet Structure",
      `Boolean(document.querySelector("[data-testid=fiche-structure], [data-testid=structure-vide]"))`,
    );
    if (etape === "structure-2020") {
      await evaluate(
        send,
        `(() => {
          const btns = [...document.querySelectorAll('[data-testid=fiche-structure] .segment button')];
          const cible = btns.find((b) => (b.textContent || '').includes('2020'));
          cible?.click();
          return Boolean(cible);
        })()`,
      );
      await sleep(400);
    }
    if (etape === "structure-vote") {
      await evaluate(
        send,
        `(() => {
          const btns = [...document.querySelectorAll('[data-testid=fiche-structure] .segment button')];
          const cible = btns.find((b) => (b.textContent || '').includes('Droits de vote') || (b.textContent || '').includes('vote'));
          cible?.click();
          return Boolean(cible);
        })()`,
      );
      await sleep(400);
    }
    await sleep(300);
    return;
  }
  if (etape === "participations") {
    await ouvrirFiche("personne", ["Antoine", "Ferrand"], ["Métal"]);
    await evaluate(send, `document.querySelector("[data-testid=contacts-onglet-participations]")?.click(); true`);
    await attendre(
      "onglet Participations",
      `Boolean(document.querySelector("[data-testid=fiche-participations], [data-testid=participations-vide]"))`,
    );
    await sleep(300);
    return;
  }
  if (etape === "personne") {
    await ouvrirFiche("personne", ["Antoine", "Ferrand"], ["Métal"]);
    await evaluate(send, `document.querySelector("[data-testid=contacts-onglet-general]")?.click(); true`);
    await attendre("fiche personne", `Boolean(document.querySelector("[data-testid=contacts-date-naissance]"))`);
    await sleep(300);
    return;
  }
  if (etape === "siren") {
    await evaluate(send, `document.querySelector("[data-testid=contacts-importer-siren]")?.click(); true`);
    await attendre("création", `Boolean(document.querySelector("[data-testid=contacts-creation-siren]"))`);
    await evaluate(
      send,
      `(() => {
        const el = document.querySelector("[data-testid=contacts-creation-siren]");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(SIREN_REGISTRE)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`,
    );
    await attendre("bouton du registre", `document.querySelector("[data-testid=contacts-creation-interroger]")?.disabled === false`, 5_000);
    await evaluate(send, `document.querySelector("[data-testid=contacts-creation-interroger]")?.click(); true`);
    await attendre(
      "proposition du registre",
      `Boolean(document.querySelector("[data-testid=contacts-creation-proposition]")) && (document.querySelector("[data-testid=contacts-creation-denomination]")?.value ?? "") !== ""`,
    );
    await sleep(500);
  }
}

async function capturer(chemin) {
  const reponse = await send("Page.captureScreenshot", { format: "png" });
  if (!reponse.result?.data) fail(`capture absente (${chemin})`);
  const octets = Buffer.from(reponse.result.data, "base64");
  writeFileSync(chemin, octets);
  return dimensions(octets);
}

try {
  let n = 0;
  for (const taille of TAILLES) {
    await vue(taille.largeur, taille.hauteur);
    for (const mode of THEMES) {
      await theme(mode.valeur);
      for (const ecran of ecransACapturer) {
        await aller(ecran);
        const nom = `${ecran.id}-${taille.largeur}x${taille.hauteur}-${mode.nom}.png`;
        const mesure = await capturer(join(dossier, nom));
        if (mesure.largeur < taille.largeur - 40 || mesure.hauteur < taille.hauteur - 80) {
          fail(`${nom} trop petit (${mesure.largeur}×${mesure.hauteur})`);
        }
        n += 1;
        ok(`${nom} ${mesure.largeur}×${mesure.hauteur}`);
      }
    }
  }
  if (n !== TAILLES.length * THEMES.length * ecransACapturer.length) fail(`captures ${n}`);
  console.log("tenue-visuelle-captures: OK");
} finally {
  try {
    page.ws.close();
  } catch {
    /* déjà fermé */
  }
  await session.stopApp(child);
  session.fermer();
  registre?.close();
  restaurerApiDemo();
}
