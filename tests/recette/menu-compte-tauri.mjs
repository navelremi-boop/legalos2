#!/usr/bin/env node
/**
 * Coque claire — le menu du compte dans l'application Tauri (PLAN, jalon « Coque claire »).
 *
 * Application connectée : Temps, Réglages et Palette de commandes s'ouvrent depuis le menu ; la
 * navigation principale place Contacts entre Dossiers et Mails ; Se déconnecter demande confirmation puis ramène à
 * l'écran de connexion.
 * Application relancée : la connexion reste demandée, aucune coque. Après reconnexion, Verrouiller démonte la coque et
 * ferme la base ; un champ vide et un mauvais mot de passe sont refusés, le bon rouvre la coque sur les mêmes données.
 * (Hors ligne, après redémarrage, cinq échecs : `reprises-session.mjs`.)
 * Lancement par `ouvrirPoste` (relance unique sur la signature « #root vide »). Tous les clics sont de vrais clics.
 *
 * Usage : node tests/recette/menu-compte-tauri.mjs
 */
import { existsSync } from "node:fs";
import { cliquer } from "./lib/cliquer.mjs";
import { demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { entreesPresentes } from "./lib/effacer-poste.mjs";
import { creerPosteEssai } from "./lib/poste-essai.mjs";
import { creerSession, sleep } from "./lib/poste-session.mjs";

const session = creerSession("menu-compte-tauri");
const { fail, ok, assurerInstance, evaluate, marque } = session;
const POSTE = "mca";
const PORT = "9281";
const NAVIGATION = ["journee", "dossiers", "contacts", "mails", "agenda", "facturation"];

await assurerInstance();
session.resetPostes([POSTE]);

async function attendre(nom, expression, send, delaiMs = 15_000) {
  const debut = Date.now();
  while (Date.now() - debut < delaiMs) {
    if (await evaluate(send, expression)) return;
    await sleep(200);
  }
  fail(`${nom} : condition non atteinte en ${delaiMs} ms (${expression.slice(0, 90)})`);
}

/** Ouvre le menu du compte (deux temps : le menu n'est dans le DOM qu'après le clic). */
async function ouvrirMenu(send) {
  await cliquer(send, "[data-testid=menu-compte]");
  await attendre("ouverture du menu", `Boolean(document.querySelector("[data-testid=menu-compte-liste]"))`, send, 5_000);
}

async function choisir(send, testid) {
  await ouvrirMenu(send);
  await cliquer(send, `[data-testid=${testid}]`);
  await attendre("fermeture du menu", `!document.querySelector("[data-testid=menu-compte-liste]")`, send, 5_000);
}

const creds = { email: demoEmail, password: demoPassword, secret: totpSecretB32, nomAppareil: `Menu compte ${marque}`, mode: "dev" };

// ——— application connectée ———
{
  const { child, page } = await session.ouvrirPoste(POSTE, PORT, creds);
  try {
    const send = page.send;
    await attendre("menu du compte", `Boolean(document.querySelector("[data-testid=menu-compte]"))`, send);

    // Avatar : les initiales de l'utilisateur connecté (adresse du compte) s'affichent une fois synchronisées.
    await attendre(
      "initiales de l'avatar",
      String.raw`/^\p{L}{1,2}$/u.test(document.querySelector("[data-testid=menu-compte]")?.getAttribute("data-initiales") ?? "")`,
      send,
      60_000,
    );
    const initiales = await evaluate(send, `document.querySelector("[data-testid=menu-compte]").getAttribute("data-initiales")`);
    ok(`avatar du compte : initiales « ${initiales} » de l'utilisateur connecté`);

    const nav = await evaluate(
      send,
      `JSON.stringify([...document.querySelectorAll("[data-testid^=nav-]")].map((e) => e.getAttribute("data-testid").replace("nav-", "")))`,
    );
    if (nav !== JSON.stringify(NAVIGATION)) fail(`navigation principale : ${nav} au lieu de ${JSON.stringify(NAVIGATION)}`);
    ok("navigation principale : La journée, Dossiers, Contacts, Mails, Agenda, Facturation");

    await ouvrirMenu(send);
    const entrees = await evaluate(
      send,
      `JSON.stringify([...document.querySelectorAll("[data-testid=menu-compte-liste] [role=menuitem]")].map((e) => e.textContent.trim()))`,
    );
    const attendues = ["Mon profil", "Temps", "Réglages", "Palette de commandes", "Verrouiller", "Se déconnecter"];
    // Hors build distribué, une entrée « Galerie (dev) » s'ajoute : elle n'est pas comptée.
    const reelles = JSON.parse(entrees).filter((e) => e !== "Galerie (dev)");
    if (JSON.stringify(reelles) !== JSON.stringify(attendues)) fail(`entrées du menu : ${entrees}`);
    await cliquer(send, "[data-testid=menu-compte]");
    await attendre("fermeture", `!document.querySelector("[data-testid=menu-compte-liste]")`, send, 5_000);
    ok("menu : Mon profil, Temps, Réglages, Palette de commandes, Verrouiller, Se déconnecter");

    // Temps : l'écran s'ouvre.
    await choisir(send, "menu-compte-temps");
    await attendre("écran Temps", `Boolean(document.querySelector("[data-testid=ecran-temps]"))`, send);
    ok("Temps s'ouvre depuis le menu");

    // Réglages : l'écran s'ouvre.
    await choisir(send, "menu-reglages");
    await attendre("écran Réglages", `Boolean(document.querySelector("[data-testid=ecran-reglages]"))`, send);
    ok("Réglages s'ouvre depuis le menu");

    // Palette de commandes.
    await choisir(send, "menu-compte-palette");
    await attendre("palette de commandes", `Boolean(document.querySelector("[role=dialog] input"))`, send);
    await cliquer(send, ".panneau-modal__carte > button", { texte: "Fermer" });
    await attendre("fermeture de la palette", `!document.querySelector("[role=dialog]")`, send, 5_000);
    ok("la Palette de commandes s'ouvre depuis le menu");

    // Se déconnecter : confirmation, puis écran de connexion.
    await choisir(send, "menu-compte-deconnexion");
    await attendre("confirmation de la déconnexion", `document.querySelector("[data-testid=dialogue-session]")?.dataset.genre === "deconnexion"`, send, 5_000);
    if ((await session.ecranAuth(send)) !== "local") fail("la session se ferme avant la confirmation");
    await cliquer(send, "[data-testid=dialogue-confirmer]", { delaiMs: 30_000 });
    await session.attendreEcran(send, ["login", "creds"], 30_000, "pas d'écran de connexion après Se déconnecter");
    ok("Se déconnecter demande confirmation, puis ramène à l'écran de connexion");
  } finally {
    try {
      page.ws.close();
    } catch {
      /* déjà fermé */
    }
    await session.stopApp(child);
  }
}

// ——— application relancée : la connexion reste demandée, puis Verrouiller ———
{
  const poste = creerPosteEssai(session, { id: POSTE, port: PORT, instance: session.instanceUrl, mode: "dev" });
  /** Ce que l'utilisateur doit retrouver : le nombre de lignes de chaque table qu'il consulte. */
  const releve = async () => {
    const tables = ["cabinets", "dossiers", "contacts", "utilisateurs"];
    const lignes = await poste.sqlite(`SELECT ${tables.map((t) => `(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(", ")}`);
    return JSON.stringify(lignes[0]);
  };
  try {
    await poste.demarrer();
    await poste.attendreEcran(["login", "creds"], 60_000, "déconnecté puis relancé : pas d'écran de connexion");
    await poste.tenirPendant(
      "déconnecté puis relancé : la coque est dans la page",
      async () => !(await poste.present("[data-testid=barre-haut]")) && ["login", "creds"].includes(await poste.ecran()),
      5_000,
    );
    if ((await poste.coqueVue()) !== false) fail("déconnecté puis relancé : la coque est apparue au démarrage");
    if (entreesPresentes(POSTE).length > 0) fail("une entrée du trousseau survit à la déconnexion");
    if (!existsSync(poste.lieux.base)) fail("la déconnexion a effacé la base locale");
    ok("déconnecté puis relancé : écran de connexion, aucune coque, base conservée");

    const refus = await poste.connecter(creds);
    if (refus !== null) fail(`reconnexion refusée : ${refus}`);
    await poste.attendreCoque();
    // Première ligne de dossier affichée : le témoin que l'écran retrouvé après le verrou est bien rempli.
    const ligne = "[data-testid=liste-dossier]";
    await poste.clic("[data-testid=nav-dossiers]");
    await poste.attendre("liste des dossiers", () => poste.present(ligne), 30_000);
    const avant = await releve();
    if (Object.values(JSON.parse(avant)).slice(0, 2).some((n) => n < 1)) fail(`données locales absentes avant Verrouiller (${avant})`);

    await poste.verrouiller();
    await poste.tenirPendant(
      "Verrouiller : la coque ou un dossier reste dans la page",
      async () => !(await poste.present("[data-testid=barre-haut]")) && !(await poste.present(ligne)),
      3_000,
    );
    const lecture = await poste.js(`window.__legalosRecette.lireSqlite("SELECT 1").then(() => "lue", (e) => e.name)`);
    if (lecture !== "BaseFermee") fail(`la base se lit derrière le verrou (${lecture})`);
    ok("Verrouiller : coque démontée, base fermée");

    const vide = await poste.essayerMotDePasse("");
    if (vide.ecran !== "verrou" || vide.message !== "Saisissez votre mot de passe.") fail(`champ vide : ${JSON.stringify(vide)}`);
    const mauvais = await poste.essayerMotDePasse("pas le bon mot de passe");
    if (mauvais.ecran !== "verrou" || !mauvais.message.startsWith("Mot de passe incorrect")) fail(`mauvais mot de passe : ${JSON.stringify(mauvais)}`);
    if (await poste.present("[data-testid=barre-haut]")) fail("la coque est revenue sur un mot de passe refusé");
    ok("Verrouiller : champ vide et mauvais mot de passe refusés");

    const bon = await poste.essayerMotDePasse(demoPassword);
    if (bon.ecran !== "local") fail(`bon mot de passe refusé : ${JSON.stringify(bon)}`);
    await poste.attendreCoque();
    const apres = await releve();
    if (apres !== avant) fail(`les données locales ont changé après Verrouiller (${avant} → ${apres})`);
    await poste.clic("[data-testid=nav-dossiers]");
    await poste.attendre("dossiers retrouvés à l'écran", () => poste.present(ligne), 30_000);
    ok("Verrouiller : le bon mot de passe rouvre la coque, mêmes données et dossiers affichés");
  } finally {
    await poste.arreter();
  }
}

session.fermer();
session.resetPostes([POSTE]);
ok("OK — menu du compte dans l'application");
