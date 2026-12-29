#!/usr/bin/env node
/**
 * Échéances et commandes, partie A : l'application réelle, au vrai clic, contre l'instance locale.
 *
 * Un groupe d'essais par ligne A1 à A7 du PLAN, chacun sur son dossier, dans un cabinet fictif créé pour cette exécution :
 * les échéances laissées par d'autres recettes ne changent donc ni l'ordre ni les comptes. Un groupe en échec n'arrête pas
 * les suivants ; la sortie reste 1.
 *
 * Usage : node tests/recette/echeances-commandes.mjs [--build] [--essais=a1,a3] [--captures]
 * `--essais` sert à la mise au point (sortie 3 : ne vaut pas preuve). `--captures` enregistre les écrans, jour et nuit, à
 * 1240 par 800, dans `design/captures/echeances/`. Données fictives ; aucun secret n'est écrit.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calculerDelaiComplet, ecrireDate, joursFeriesMetropole } from "../../apps/poste/src/delais/moteur.ts";
import { eprouverCliquer, presser } from "./lib/cliquer.mjs";
import { preparerPosteRecette } from "./lib/construire-poste.mjs";
import { demoAccessToken } from "./lib/demo-auth.mjs";
import { effacerPosteLocal, empreintePosteDeveloppement } from "./lib/effacer-poste.mjs";
import { creerPosteEssai, norme } from "./lib/poste-essai.mjs";
import { creerSession, sleep, sqlServeur } from "./lib/poste-session.mjs";

const session = creerSession("echeances-commandes");
const { ok, marque, apiJson } = session;
const choix = process.argv.find((a) => a.startsWith("--essais="))?.slice("--essais=".length).split(",") ?? null;
const captures = process.argv.includes("--captures");

const COLLAB = {
  email: "collab-j5@cabinet-fictif.example",
  password: "MotDePasseCollab123!",
  secret: "NB2W45DFOJXXE4ZAMFXGI2LTORUGS4ZA",
};
const lit = (texte) => `'${String(texte).replaceAll("'", "''")}'`;

function verifier(description, condition, detail) {
  if (!condition) session.fail(detail === undefined ? description : `${description} — ${detail}`);
}

// ---------------------------------------------------------------------------------------------
// Dates : calculées ici, sans la fonction éprouvée.
// ---------------------------------------------------------------------------------------------

const parisDe = (instant) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("fr-FR", {
      timeZone: "Europe/Paris",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(instant))
      .map(({ type, value }) => [type, value]),
  );
  return { jour: `${p.year}-${p.month}-${p.day}`, heure: `${p.hour}:${p.minute}` };
};
const AUJOURDHUI = parisDe(Date.now()).jour;
const date = (jour) => new Date(`${jour}T00:00:00Z`);
const dans = (n, depuis = AUJOURDHUI) => ecrireDate(new Date(date(depuis).getTime() + n * 86_400_000));
const ouvre = (jour) => ![0, 6].includes(date(jour).getUTCDay()) && !joursFeriesMetropole(Number(jour.slice(0, 4))).has(jour);
/** Le n-ième jour ouvré après aujourd'hui. */
function jourOuvre(n) {
  let jour = AUJOURDHUI;
  for (let reste = n; reste > 0; ) {
    jour = dans(1, jour);
    if (ouvre(jour)) reste -= 1;
  }
  return jour;
}
/** Instant dont l'heure à Paris est celle donnée (essai des deux décalages possibles). */
const instantParis = (jour, heure) =>
  ["+01:00", "+02:00"].map((d) => new Date(`${jour}T${heure}:00${d}`).toISOString()).find((i) => parisDe(i).jour === jour && parisDe(i).heure === heure);
const enLettres = (jour, options) =>
  new Intl.DateTimeFormat("fr-FR", { timeZone: "UTC", day: "numeric", month: "long", ...options })
    .format(date(jour))
    .replace(/(^|\s)1 (?=\p{L})/u, "$11er ");
const longue = (jour) => enLettres(jour, { weekday: "long" });
const civils = (jour) => Math.round((date(jour) - date(AUJOURDHUI)) / 86_400_000);

// ---------------------------------------------------------------------------------------------
// Serveur
// ---------------------------------------------------------------------------------------------

const ctx = { cabinet: randomUUID(), titulaire: "", collab: "", jeton: "", postes: [] };

async function creerCabinet() {
  // Le compte de recette partagé donne le mot de passe haché ; rien d'autre ne vient de son cabinet.
  const jetonDemo = await demoAccessToken(session.api, `echeances-${marque}`);
  const b = await apiJson(jetonDemo, "POST", "/collaborateurs", { email: COLLAB.email, password: COLLAB.password, totp_secret_base32: COLLAB.secret });
  verifier("compte de référence", b.status === 200, String(b.status));
  ctx.titulaire = `titulaire-${marque}@cabinet-fictif.example`;
  ctx.collab = `associe-${marque}@cabinet-fictif.example`;
  await sqlServeur(
    `WITH c AS (INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ('${ctx.cabinet}', 'echeances-${marque}', 'Cabinet Marchal', FALSE) RETURNING id)
     INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, role)
     SELECT v.id::uuid, c.id, v.email, u.password_hash, v.role
     FROM c, utilisateurs u,
          (VALUES ('${randomUUID()}', ${lit(ctx.titulaire)}, 'administrateur'), ('${randomUUID()}', ${lit(ctx.collab)}, 'collaborateur')) AS v (id, email, role)
     WHERE u.id = '${b.json.id}'`,
  );
}

/** Le jeton expire au bout de 15 minutes : chaque groupe en demande un neuf. */
async function rafraichirJeton() {
  const r = await apiJson("", "POST", "/auth/connexion", { email: ctx.titulaire, password: COLLAB.password, nom_appareil: `Recette échéances ${marque}` });
  verifier("jeton de la recette", r.status === 200 && typeof r.json?.access_token === "string", String(r.status));
  ctx.jeton = r.json.access_token;
}

async function creerDossier(nom, chemise = "kraft") {
  const id = randomUUID();
  const r = await apiJson(ctx.jeton, "POST", "/dossiers", {
    id,
    idempotence_cle: `ech-dossier-${id}`,
    nom,
    chemise,
    juridiction: "Tribunal judiciaire de Lyon",
    numero_rg: `26/${marque.slice(-5)}`,
    type_dossier: "contentieux",
    etape: "instruction",
    restreint: false,
  });
  verifier(`création du dossier ${nom}`, r.status === 200, `${String(r.status)} ${r.texte.slice(0, 160)}`);
  return id;
}

/** `heure` : à Paris. */
async function creerElement(dossier, type_element, titre, jour, { heure = "09:00", ...reste } = {}) {
  const id = randomUUID();
  const r = await apiJson(ctx.jeton, "POST", `/dossiers/${dossier}/agenda`, {
    id,
    idempotence_cle: `ech-${id}`,
    type_element,
    titre,
    debut: instantParis(jour, heure),
    ...reste,
  });
  verifier(`création de « ${titre} »`, r.status === 200, `${String(r.status)} ${r.texte.slice(0, 160)}`);
  return id;
}

/** Écrit dans la base ce que l'instance refuse désormais : une ligne d'avant la validation. */
const forcer = (id, affectations) => sqlServeur(`UPDATE agenda_elements SET ${affectations}, revision = revision + 1 WHERE id = '${id}'`);
const champServeur = (id, colonne) => sqlServeur(`SELECT COALESCE(${colonne}::text, '') FROM agenda_elements WHERE id = '${id}'`);

// ---------------------------------------------------------------------------------------------
// Gestes
// ---------------------------------------------------------------------------------------------

/** Poste d'essai et gestes de l'agenda, tous au vrai clic et au clavier. */
function nouveauPoste(prefixe, port) {
  const poste = creerPosteEssai(session, { id: `${prefixe}${marque}`, port, instance: session.instanceUrl });
  poste.remettreAZero();
  ctx.postes.push(poste);
  const { js, clic, taper, attendre, present, texteDe, sqlite } = poste;
  const attribut = (selecteur, nom) => js(`document.querySelector(${JSON.stringify(selecteur)})?.getAttribute(${JSON.stringify(nom)}) ?? null`);
  const textes = async (selecteur) => (await js(`[...document.querySelectorAll(${JSON.stringify(selecteur)})].map((e) => e.innerText)`)).map(norme);
  const champ = (id) => `[id="${id}"], [data-testid="${id}"]`;
  const valeur = (id) => js(`document.querySelector(${JSON.stringify(champ(id))})?.value ?? null`);

  /** Champ date ou heure, au clavier, depuis sa première partie. */
  async function saisirDate(id, attendu) {
    const essais = attendu.includes("-")
      ? [attendu.split("-").reverse().join(""), `${attendu.slice(5, 7)}${attendu.slice(8)}${attendu.slice(0, 4)}`]
      : [attendu.replace(":", ""), `${String(Number(attendu.slice(0, 2)) % 12 || 12).padStart(2, "0")}${attendu.slice(3)}${Number(attendu.slice(0, 2)) < 12 ? "A" : "P"}`];
    for (const frappe of essais) {
      await clic(champ(id));
      for (let i = 0; i < 4; i += 1) await presser(poste.send, "ArrowLeft", 37);
      for (const touche of frappe) {
        await poste.send("Input.dispatchKeyEvent", { type: "keyDown", key: touche, text: touche });
        await poste.send("Input.dispatchKeyEvent", { type: "keyUp", key: touche });
      }
      await sleep(150);
      if ((await valeur(id)) === attendu) return;
    }
    session.fail(`champ ${id} : ${attendu} attendu, ${String(await valeur(id))} obtenu`);
  }

  async function choisirOption(id, attendu) {
    const rang = await js(`[...(document.getElementById(${JSON.stringify(id)})?.options ?? [])].findIndex((o) => o.value === ${JSON.stringify(attendu)})`);
    verifier(`liste ${id} : choix ${attendu} proposé`, rang >= 0);
    await js(`document.getElementById(${JSON.stringify(id)}).scrollIntoView({ block: "center" })`);
    await js(`document.getElementById(${JSON.stringify(id)}).focus()`);
    await presser(poste.send, "Home", 36);
    for (let i = 0; i < rang; i += 1) await presser(poste.send, "ArrowDown", 40);
    verifier(`liste ${id} : ${attendu} choisi`, (await valeur(id)) === attendu, String(await valeur(id)));
  }

  const ligne = async (id, colonnes = "*") => (await sqlite(`SELECT ${colonnes} FROM agenda_elements WHERE id = '${id}'`))[0] ?? null;

  Object.assign(poste, {
    attribut,
    textes,
    valeur,
    saisirDate,
    choisirOption,
    ligne,
    async ouvrir(ecran) {
      await clic(`[data-testid=nav-${ecran}]`);
      await attendre(`écran ${ecran}`, () => present(`[data-testid=ecran-${ecran}]`), 15_000);
    },
    async ouvrirDossier(id) {
      await poste.ouvrir("dossiers");
      await clic(`[data-testid=liste-dossier][data-dossier-id="${id}"]`, { delaiMs: 30_000 });
      await attendre("dossier ouvert", () => present(`[data-testid=ecran-dossier][data-dossier-id="${id}"]`), 20_000);
    },
    /** Agenda, vue Jour, au jour demandé : par le petit calendrier. */
    async allerAuJour(jour) {
      await poste.ouvrir("agenda");
      await clic("[data-testid=agenda-vue-jour]");
      for (let i = 0; i < 24; i += 1) {
        const [premier, dernier] = await js(
          `(() => { const j = [...document.querySelectorAll("[data-testid=agenda-mini-jour][data-dans-mois=true]")].map((b) => b.dataset.jour); return [j[0], j[j.length - 1]]; })()`,
        );
        if (jour >= premier && jour <= dernier) break;
        await clic(`[data-testid=agenda-mini-${jour < premier ? "precedent" : "suivant"}]`);
      }
      await clic(`[data-testid=agenda-mini-jour][data-jour="${jour}"]`);
      await attendre(`journée du ${jour}`, () => present(`[data-testid=agenda-jour][data-jour="${jour}"]`), 5_000);
    },
    async ouvrirFiche(id, jour) {
      await attendre("élément sur le poste", async () => (await ligne(id)) !== null, 60_000);
      await poste.allerAuJour(jour);
      await clic(`[data-testid=agenda-element][data-id="${id}"]`, { delaiMs: 10_000 });
      await poste.ficheOuverte(id);
    },
    ficheOuverte: (id) => attendre("fiche de l'élément ouverte", () => present(`[data-testid=agenda-fiche][data-id="${id}"]`), 10_000),
    fiche: () => texteDe("[data-testid=agenda-apercu]"),
    async nouvelElement({ type, dossier, titre, jour, heure, note }) {
      await poste.ouvrir("agenda");
      await clic("[data-testid=agenda-creer]");
      await choisirOption("agenda-type", type);
      await taper("#agenda-dossier-recherche", dossier);
      await presser(poste.send, "Enter", 13, "\r");
      await taper("#agenda-titre", titre);
      await saisirDate("agenda-date", jour);
      if (heure !== undefined) await saisirDate("agenda-heure", heure);
      if (note !== undefined) await taper("#agenda-note", note);
      await clic("[data-testid=agenda-ajouter]");
      return attendre(`« ${titre} » inscrit`, async () => (await sqlite(`SELECT id FROM agenda_elements WHERE titre = ${lit(titre)}`))[0]?.id, 10_000);
    },
    async lecturesEnEchec(table) {
      await js(`window.__legalosRecette.echouerLecturesDe(${JSON.stringify(table)}).then(() => true)`);
    },
    /** Rouge du jeton `--echeance`, tel que le navigateur le peint. */
    async estRouge(selecteur) {
      const [peinte, jeton] = await js(`(() => {
        const e = document.querySelector(${JSON.stringify(selecteur)});
        const t = document.createElement("i");
        t.style.color = "var(--echeance)";
        document.body.append(t);
        const c = [e ? getComputedStyle(e).color : "absent", getComputedStyle(t).color];
        t.remove();
        return c;
      })()`);
      verifier(`élément à l'écran : ${selecteur}`, peinte !== "absent");
      return peinte === jeton;
    },
  });
  return poste;
}

async function ouvrirCoque(poste, email) {
  if (!poste.enMarche()) await poste.demarrer();
  const ecran = await poste.attendreEcran(["login", "creds", "local"], 60_000, "aucun écran au démarrage");
  if (ecran !== "local") {
    const refus = await poste.connecter({ email, password: COLLAB.password, nomAppareil: `Échéances ${marque}` });
    verifier("connexion au cabinet d'essai", refus === null, refus);
  }
  await poste.attendreCoque();
  await poste.lecturesEnEchec(null);
}

const rappels = (poste, titre) => poste.js(`window.__legalosRecette.lireNotifications().filter((n) => n.titre === ${JSON.stringify(titre)}).length`);

// ---------------------------------------------------------------------------------------------
// A1. Modifier un élément de l'agenda
// ---------------------------------------------------------------------------------------------

const JOUR_CONSIGNE = "2026-12-30";

async function essaiA1(poste) {
  const nom = `Tilleuls ${marque}`;
  const dossier = await creerDossier(nom);
  await poste.attendre("dossier sur le poste", async () => (await poste.sqlite(`SELECT id FROM dossiers WHERE id = '${dossier}'`)).length === 1, 60_000);
  const titre = `Audience de mise en état ${marque}`;
  const jour = dans(40);
  const id = await poste.nouvelElement({ type: "audience", dossier: nom, titre, jour, heure: "10:00" });
  let lu = await poste.ligne(id, "debut, rappel_le");
  verifier("« Nouvel élément » : 10 h à Paris", lu.debut === instantParis(jour, "10:00"), lu.debut);
  verifier("le rappel affiché est enregistré, une heure avant", Date.parse(lu.debut) - Date.parse(lu.rappel_le ?? "") === 3_600_000, String(lu.rappel_le));
  ok("A1 : « Nouvel élément » enregistre un instant, et un rappel qui sonnera");

  await poste.ouvrirFiche(id, jour);
  await poste.clic("[data-testid=agenda-modifier]");
  await poste.attendre("formulaire « Modifier »", () => poste.present("#agenda-mod-date"), 5_000);
  const champs = [await poste.valeur("agenda-mod-date"), await poste.valeur("agenda-mod-heure"), await poste.valeur("agenda-mod-rappel")];
  verifier("« Modifier » : date, heure de Paris et rappel", champs.join() === [jour, "10:00", "60"].join(), champs.join());
  await poste.saisirDate("agenda-mod-date", JOUR_CONSIGNE);
  await poste.saisirDate("agenda-mod-heure", "14:00");
  await poste.clic("[data-testid=agenda-mod-enregistrer]");
  await poste.attendre("audience au 30 décembre à 14 h", async () => (await poste.ligne(id)).debut === instantParis(JOUR_CONSIGNE, "14:00"), 10_000);
  lu = await poste.ligne(id, "debut, rappel_le");
  verifier("le rappel suit la date", lu.rappel_le === instantParis(JOUR_CONSIGNE, "13:00"), String(lu.rappel_le));
  await poste.attendre("l'agenda montre l'audience à son nouveau jour", () => poste.present(`[data-testid=agenda-jour][data-jour="${JOUR_CONSIGNE}"] [data-testid=agenda-element][data-id="${id}"]`), 5_000);
  const fiche = await poste.fiche();
  verifier("la fiche dit le 30 décembre à 14 h", fiche.includes("mercredi 30 décembre") && fiche.includes("14 h 00"), fiche);
  await poste.attendre("le serveur a le nouvel instant", async () => (await champServeur(id, "debut")) === instantParis(JOUR_CONSIGNE, "14:00"), 60_000);
  ctx.audience = { id, dossier, titre };
  ok("A1 : audience déplacée au 30/12/2026 à 14 h, par les champs date et heure");

  // Refus de l'API, à la création et à la modification.
  for (const [champ, valeur] of [["debut", "30/12/2026 14 h"], ["debut", "2026-12-30T14:00:00"], ["rappel_le", "1 heure avant"]]) {
    const corps = { id: randomUUID(), idempotence_cle: randomUUID(), type_element: "audience", titre: "Refusée", debut: instantParis(jour, "10:00"), [champ]: valeur };
    const cree = await apiJson(ctx.jeton, "POST", `/dossiers/${dossier}/agenda`, corps);
    verifier(`création refusée : ${champ} = ${valeur}`, cree.status === 400, String(cree.status));
    const modifie = await apiJson(ctx.jeton, "PATCH", `/agenda/${id}`, { base_revision: Number(await champServeur(id, "revision")), idempotence_cle: randomUUID(), [champ]: valeur });
    verifier(`modification refusée : ${champ} = ${valeur}`, modifie.status === 400, String(modifie.status));
  }
  // Envoi refusé, écrit sous l'interface : la file continue.
  const refuse = await creerElement(dossier, "rendez_vous", `Rendez-vous refusé ${marque}`, dans(12));
  const suivant = await creerElement(dossier, "rendez_vous", `Rendez-vous suivant ${marque}`, dans(13));
  await poste.attendre("les deux rendez-vous sur le poste", async () => (await poste.ligne(refuse)) !== null && (await poste.ligne(suivant)) !== null, 60_000);
  await poste.modifier("agenda_elements", refuse, "debut", "30/12/2026 14 h");
  await poste.modifier("agenda_elements", suivant, "titre", `Rendez-vous renommé ${marque}`);
  await poste.attendre("l'envoi qui suit le refus arrive", async () => (await champServeur(suivant, "titre")) === `Rendez-vous renommé ${marque}`, 60_000);
  await poste.attendre("la file se vide", async () => (await poste.file()) === 0, 30_000);
  const refus = await poste.js("window.__legalosRecette.readRefus()");
  verifier("le refus est consigné sur le poste", refus?.statut === 400 && refus.message.includes("illisible"), JSON.stringify(refus));
  verifier("le serveur garde l'ancienne date", (await champServeur(refuse, "debut")) === instantParis(dans(12), "09:00"));
  ok("A1 : date et rappel illisibles refusés par l'API ; un envoi refusé ne bloque pas la file");

  // Ligne d'avant la validation : illisible, jamais masquée.
  await forcer(refuse, "debut = '30/12/2026 14 h'");
  await poste.attendre("la date illisible est sur le poste", async () => (await poste.ligne(refuse)).debut === "30/12/2026 14 h", 60_000);
  await poste.ouvrir("journee");
  const enTete = `[data-testid=date-illisible][data-id="${refuse}"]`;
  await poste.attendre("La journée : date illisible en tête", () => poste.present(`[data-testid=ecran-journee] ${enTete}`), 10_000);
  const bandeau = await poste.texteDe("[data-testid=dates-illisibles]");
  verifier("elle dit quoi corriger, dans quel dossier", ["Date illisible, à corriger", `Rendez-vous refusé ${marque}`, nom].every((t) => bandeau.includes(t)), bandeau);
  await poste.ouvrir("agenda");
  for (const vue of ["semaine", "echeances", "jour"]) {
    await poste.clic(`[data-testid=agenda-vue-${vue}]`);
    await poste.attendre(`vue ${vue} : date illisible en tête`, () => poste.present(`[data-testid=ecran-agenda] ${enTete}`), 5_000);
  }
  await poste.clic(enTete);
  await poste.ficheOuverte(refuse);
  await poste.clic("[data-testid=agenda-modifier]");
  await poste.attendre("formulaire de correction", () => poste.present("#agenda-mod-date"), 5_000);
  verifier("date et heure proposées vides", (await poste.valeur("agenda-mod-date")) === "" && (await poste.valeur("agenda-mod-heure")) === "");
  await poste.saisirDate("agenda-mod-date", dans(14));
  await poste.saisirDate("agenda-mod-heure", "16:30");
  await poste.clic("[data-testid=agenda-mod-enregistrer]");
  await poste.attendre("date corrigée au serveur", async () => (await champServeur(refuse, "debut")) === instantParis(dans(14), "16:30"), 60_000);
  verifier("plus rien à corriger", !(await poste.present("[data-testid=dates-illisibles]")));
  ok("A1 : date illisible en tête de l'agenda et de La journée, corrigée depuis sa fiche");

  // Un élément déplacé après son rappel sonne de nouveau ; un élément fait ne sonne pas.
  const sonnerie = `Rappel ${marque}`;
  const faite = `Rappel fait ${marque}`;
  const minute = (n) => new Date(Date.now() + n * 60_000).toISOString();
  const r1 = await creerElement(dossier, "tache", sonnerie, dans(1), { rappel_le: minute(-120) });
  await creerElement(dossier, "tache", faite, dans(1), { rappel_le: minute(-120), fait_le: minute(-180) });
  const ancienne = `Rappel ancien ${marque}`;
  await creerElement(dossier, "tache", ancienne, dans(-10), { rappel_le: minute(-10 * 1440) });
  const positif = await creerElement(dossier, "tache", `Témoin ${marque}`, dans(1));
  await poste.attendre("éléments passés sur le poste", async () => (await poste.ligne(positif)) !== null, 60_000);
  await poste.attendre("premier rappel", async () => (await rappels(poste, sonnerie)) === 1, 60_000);
  await poste.modifier("agenda_elements", r1, "rappel_le", minute(-60));
  await poste.attendre("le rappel déplacé sonne", async () => (await rappels(poste, sonnerie)) === 2, 20_000);
  await sleep(5_000);
  verifier("un rappel ne sonne qu'une fois par instant", (await rappels(poste, sonnerie)) === 2);
  verifier("un élément fait ne sonne pas", (await rappels(poste, faite)) === 0);
  verifier("un vieux rappel d'un élément passé ne sonne pas", (await rappels(poste, ancienne)) === 0);
  const corps = await poste.js(`window.__legalosRecette.lireNotifications().find((n) => n.titre === ${JSON.stringify(sonnerie)}).corps`);
  verifier("la notification dit le type et la date", norme(corps) === `Tâche, ${longue(dans(1))}${dans(1).slice(0, 4) === AUJOURDHUI.slice(0, 4) ? "" : ` ${dans(1).slice(0, 4)}`}, 9 h 00`, corps);
  ok("A1 : rappel suivi par élément et par instant");
}

// ---------------------------------------------------------------------------------------------
// A2. Échéance du dossier
// ---------------------------------------------------------------------------------------------

const JAUGE = "[data-testid=jauge-echeance]";

async function essaiA2(poste) {
  const avec = await creerDossier(`Roche ${marque}`, "bleu-classeur");
  const sans = await creerDossier(`Moreau ${marque}`, "lilas");
  await creerElement(avec, "rendez_vous", `Rendez-vous client ${marque}`, dans(2));
  await creerElement(avec, "audience", `Audience passée ${marque}`, dans(-3));
  const loin = await creerElement(avec, "echeance", `Conclusions ${marque}`, dans(30));
  await creerElement(avec, "audience", `Audience de plaidoirie ${marque}`, dans(21));
  await poste.attendre("éléments sur le poste", async () => (await poste.ligne(loin)) !== null, 60_000);
  await poste.ouvrirDossier(avec);
  await poste.attendre("la jauge lit la prochaine audience", async () => (await poste.texteDe(JAUGE)).includes(`Audience de plaidoirie ${marque}`), 15_000);
  const jauge = await poste.texteDe(JAUGE);
  verifier("elle dit 21 jours", jauge.includes("21") && jauge.includes("jours"), jauge);
  await poste.ouvrirDossier(sans);
  await poste.attendre("dossier sans échéance", async () => (await poste.texteDe(JAUGE)) === "Aucune échéance à venir", 15_000);

  await poste.ouvrirDossier(avec);
  await poste.lecturesEnEchec("agenda_elements");
  await poste.attendre("lecture en échec : dite", async () => (await poste.texteDe(JAUGE)).startsWith("Échéances non lues"), 15_000);
  await poste.ouvrir("journee");
  await poste.attendre("La journée : échéances non lues", async () => (await poste.texteDe("[data-testid=section-delais]")).includes("Échéances non lues"), 15_000);
  verifier("La journée ne dit pas « aucun délai »", !(await poste.texteDe("[data-testid=section-delais]")).includes("Aucun délai"));
  await poste.ouvrir("dossiers");
  const listeDossiers = "[data-testid=ecran-dossiers]";
  await poste.attendre("Dossiers : échéances non lues", async () => (await poste.texteDe(listeDossiers)).includes("Échéances non lues"), 15_000);
  verifier("Dossiers ne dit pas « aucune échéance »", !(await poste.texteDe(listeDossiers)).includes("Aucune échéance"));
  await poste.clic(`[data-testid=liste-dossier][data-dossier-id="${avec}"]`);
  // La relecture périodique peut passer entre la remise en marche et le clic, et retirer le bouton : on recommence.
  let recu = false;
  for (let essai = 0; essai < 5 && !recu; essai += 1) {
    await poste.lecturesEnEchec("agenda_elements");
    await poste.attendre("« Réessayer » dans la jauge", () => poste.present(`${JAUGE} [data-testid=reessayer]`), 15_000);
    await poste.lecturesEnEchec(null);
    recu = await poste.clic(`${JAUGE} [data-testid=reessayer]`, { delaiMs: 500 }).then(
      () => true,
      () => false,
    );
  }
  verifier("« Réessayer » reçoit le clic", recu);
  await poste.attendre("la jauge est relue", async () => (await poste.texteDe(JAUGE)).includes(`Audience de plaidoirie ${marque}`), 5_000);
  ok("A2 : jauge, La journée et Dossiers lisent l'agenda ; une lecture en échec est dite, avec « Réessayer »");
}

// ---------------------------------------------------------------------------------------------
// A3. Rouge à deux jours ouvrés ou moins
// ---------------------------------------------------------------------------------------------

async function essaiA3(poste) {
  const cas = [
    ["deux jours ouvrés", jourOuvre(2), true],
    ["trois jours ouvrés", jourOuvre(3), false],
    ["dépassée", dans(-5), true],
  ];
  const dossiers = [];
  for (const [nom, jour, rouge] of cas) {
    const titre = `Délai ${nom} ${marque}`;
    const dossier = await creerDossier(`Dossier ${nom} ${marque}`, "vert-amande");
    dossiers.push({ nom, jour, rouge, titre, dossier, id: await creerElement(dossier, "echeance", titre, jour) });
  }
  await poste.attendre("échéances sur le poste", async () => (await Promise.all(dossiers.map((d) => poste.ligne(d.id)))).every(Boolean), 60_000);
  const attendu = ({ rouge }) => (rouge ? "true" : "false");
  const controler = async (ou, d, zone, texte) => {
    await poste.attendre(`${ou}, ${d.nom} : affichée`, () => poste.present(zone), 15_000);
    verifier(`${ou}, ${d.nom} : urgence`, (await poste.attribut(zone, "data-urgent")) === attendu(d), String(await poste.attribut(zone, "data-urgent")));
    verifier(`${ou}, ${d.nom} : couleur`, (await poste.estRouge(texte)) === d.rouge);
  };
  await poste.ouvrir("journee");
  for (const d of dossiers) {
    const zone = `[data-testid=section-delais] [data-testid=journee-ligne][data-id="${d.id}"]`;
    await controler("La journée", d, zone, `${zone} [data-testid=journee-dans]`);
  }
  verifier("La journée dit depuis quand", (await poste.texteDe("[data-testid=section-delais]")).includes("dépassée depuis 5 jours"));
  await poste.ouvrir("dossiers");
  for (const d of dossiers) {
    const zone = `[data-testid=liste-dossier][data-dossier-id="${d.dossier}"] [data-testid=dossier-echeance]`;
    await controler("Dossiers", d, zone, zone);
  }
  await poste.ouvrir("agenda");
  await poste.clic("[data-testid=agenda-vue-echeances]");
  for (const d of dossiers) {
    const zone = `[data-testid=agenda-echeance][data-id="${d.id}"]`;
    await controler("Agenda", d, zone, `${zone} [data-testid=agenda-echeance-ecart]`);
  }
  for (const d of dossiers) {
    await poste.ouvrirDossier(d.dossier);
    await poste.attendre(`jauge, ${d.nom}`, async () => (await poste.texteDe(JAUGE)).includes(d.titre), 15_000);
    verifier(`jauge, ${d.nom} : urgence`, (await poste.attribut(JAUGE, "data-urgent")) === attendu(d));
    const trait = await poste.js(`[...document.querySelectorAll("${JAUGE} circle")].at(-1)?.getAttribute("stroke") ?? ""`);
    verifier(`jauge, ${d.nom} : anneau`, (trait === "var(--echeance)") === d.rouge, trait);
  }
  ok(`A3 : rouge au ${jourOuvre(2)} et pour une échéance dépassée, pas au ${jourOuvre(3)} ; jauge, La journée, Dossiers, agenda`);
}

// ---------------------------------------------------------------------------------------------
// A4. Échéance calculée : voir le calcul, péremption, recalcul, date changée à la main
// ---------------------------------------------------------------------------------------------

/** Calcule un délai depuis le dossier et l'inscrit : rend l'identifiant de l'échéance. */
async function calculerDepuisLeDossier(poste, dossier, { type, lieu, origine }) {
  await poste.ouvrirDossier(dossier);
  await poste.clic(".barre-actions button", { texte: "Calculer un délai" });
  await poste.attendre("formulaire de délai", () => poste.present("#delai-origine"), 10_000);
  await poste.choisirOption("delai-type", type);
  if (lieu !== undefined) await poste.choisirOption("delai-lieu", lieu);
  await poste.saisirDate("delai-origine", origine);
  await poste.clic("[data-testid=formulaire-delai] button[type=submit]");
  await poste.attendre("échéance calculée", async () => (await poste.attribut("[data-testid=delai-echeance]", "data-echeance")) !== "", 5_000);
  await poste.clic("[data-testid=delai-inscrire]");
  const id = await poste.attendre(
    "échéance inscrite",
    async () => (await poste.sqlite(`SELECT id FROM agenda_elements WHERE dossier_id = '${dossier}' AND origine_calcul = '${origine}'`))[0]?.id,
    10_000,
  );
  await poste.clic(".panneau-modal__carte > button", { texte: "Fermer" });
  return id;
}

async function essaiA4(poste) {
  const dossier = await creerDossier(`Vignal ${marque}`, "gris-perle");
  await poste.attendre("dossier sur le poste", async () => (await poste.sqlite(`SELECT id FROM dossiers WHERE id = '${dossier}'`)).length === 1, 60_000);
  const echeance = (origine, reste) => calculerDelaiComplet({ origine, moisDistance: 0, ...reste }).echeance;
  const origine = dans(-3);
  const id = await calculerDepuisLeDossier(poste, dossier, { type: "appel-538", origine });
  const prevue = echeance(origine, { mois: 1 });
  await poste.ouvrir("agenda");
  await sleep(2_000);
  const cachees = await poste.js(`document.querySelectorAll(".sr-only button, .sr-only input").length`);
  verifier("aucune commande cachée dans l'agenda", cachees === 0, `${String(cachees)} commandes et champs dans la liste cachée`);
  verifier("type et augmentation rangés", JSON.stringify(await poste.ligne(id, "type_element, augmentation_mois")) === JSON.stringify({ type_element: "echeance", augmentation_mois: 0 }));
  await poste.ouvrirFiche(id, prevue);
  verifier("pas périmée", !(await poste.present("[data-testid=echeance-perimee]")));
  await poste.clic("[data-testid=echeance-voir-calcul]");
  const calcul = await poste.texteDe("[data-testid=echeance-calcul]");
  verifier("le calcul en toutes lettres", ["un mois", enLettres(origine), longue(prevue)].every((t) => calcul.includes(t)) && !/\d{4}-\d{2}|0 jours/u.test(calcul), calcul);

  await poste.js(`window.__legalosRecette.decalerOrigineSansRecalcul(${JSON.stringify(id)}, ${JSON.stringify(dans(4))}).then(() => true)`);
  const attendue = echeance(dans(4), { mois: 1 });
  await poste.attendre("échéance périmée signalée", async () => (await poste.texteDe("[data-testid=echeance-perimee]")).includes(longue(attendue)), 10_000);
  await poste.clic("[data-testid=echeance-recalculer]");
  await poste.saisirDate("echeance-origine", dans(6));
  await poste.clic("[data-testid=echeance-recalcul-valider]");
  const nouvelle = echeance(dans(6), { mois: 1 });
  await poste.attendre("échéance recalculée", async () => {
    const l = await poste.ligne(id);
    return l.origine_calcul === dans(6) && parisDe(l.debut).jour === nouvelle;
  }, 10_000);
  await poste.attendre("plus périmée, fiche au nouveau jour", async () => !(await poste.present("[data-testid=echeance-perimee]")) && (await poste.fiche()).includes(longue(nouvelle)), 5_000);
  ok("A4 : calcul en toutes lettres, péremption signalée, recalcul depuis la fiche");

  const loin = await calculerDepuisLeDossier(poste, dossier, { type: "appel-538", lieu: "etranger", origine: dans(-10) });
  const augmentee = echeance(dans(-10), { mois: 1, moisDistance: 2 });
  await poste.ouvrirFiche(loin, augmentee);
  await sleep(2_000);
  verifier("une échéance augmentée pour distance n'est pas périmée", !(await poste.present("[data-testid=echeance-perimee]")));
  await poste.clic("[data-testid=echeance-voir-calcul]");
  verifier("l'augmentation est dite", (await poste.texteDe("[data-testid=echeance-calcul]")).includes("deux mois"));
  await poste.clic("[data-testid=echeance-recalculer]");
  await poste.saisirDate("echeance-origine", dans(-9));
  await poste.clic("[data-testid=echeance-recalcul-valider]");
  await poste.attendre("le recalcul garde l'augmentation", async () => parisDe((await poste.ligne(loin)).debut).jour === echeance(dans(-9), { mois: 1, moisDistance: 2 }), 10_000);
  ok("A4 : augmentation pour distance gardée au recalcul");

  // Date changée à la main : confirmation, puis mention ; revenir à la date du calcul l'efface.
  await poste.ouvrirFiche(id, nouvelle);
  const modifier = async (jour) => {
    await poste.clic("[data-testid=agenda-modifier]");
    await poste.attendre("formulaire", () => poste.present("#agenda-mod-date"), 5_000);
    await poste.saisirDate("agenda-mod-date", jour);
    await poste.clic("[data-testid=agenda-mod-enregistrer]");
  };
  const manuelle = dans(1, nouvelle);
  await modifier(manuelle);
  await poste.attendre("confirmation demandée", () => poste.present("[data-testid=agenda-mod-confirmation]"), 5_000);
  const demande = await poste.texteDe("[data-testid=agenda-mod-confirmation]");
  verifier("elle dit les deux dates", [longue(nouvelle), longue(manuelle), "ne correspondra plus au calcul"].every((t) => demande.includes(t)), demande);
  verifier("rien n'est écrit avant l'accord", parisDe((await poste.ligne(id)).debut).jour === nouvelle);
  await poste.clic("[data-testid=agenda-mod-confirmer]");
  await poste.attendre("mention « Date modifiée »", async () => (await poste.fiche()).includes("Date modifiée, ne correspond plus au calcul"), 10_000);
  await poste.attendre("le serveur la connaît", async () => (await champServeur(id, "debut_manuel")) === "true", 60_000);
  await modifier(nouvelle);
  await poste.attendre("la date du calcul efface la mention", async () => Number((await poste.ligne(id)).debut_manuel) === 0 && !(await poste.fiche()).includes("Date modifiée"), 10_000);

  // Augmentation inconnue et introuvable : demandée, jamais devinée.
  await forcer(id, `augmentation_mois = NULL, debut = '${instantParis(dans(3, nouvelle), "09:00")}'`);
  await poste.attendre("ligne ancienne sur le poste", async () => (await poste.ligne(id)).augmentation_mois === null, 60_000);
  await poste.ouvrirFiche(id, dans(3, nouvelle));
  await poste.clic("[data-testid=echeance-recalculer]");
  await poste.attendre("l'augmentation est demandée", () => poste.present("#echeance-augmentation"), 5_000);
  await poste.choisirOption("echeance-augmentation", "1");
  await poste.clic("[data-testid=echeance-recalcul-valider]");
  await poste.attendre("recalcul avec un mois de plus", async () => parisDe((await poste.ligne(id)).debut).jour === echeance(dans(6), { mois: 1, moisDistance: 1 }), 10_000);
  ok("A4 : date changée à la main confirmée et signalée ; augmentation inconnue demandée");
}

// ---------------------------------------------------------------------------------------------
// A5. Clic sur une échéance
// ---------------------------------------------------------------------------------------------

async function essaiA5(poste) {
  const dossier = await creerDossier(`Albaret ${marque}`);
  const titre = `Projet d'acte ${marque}`;
  const id = await creerElement(dossier, "echeance", titre, dans(1));
  await poste.attendre("échéance sur le poste", async () => (await poste.ligne(id)) !== null, 60_000);
  await poste.ouvrir("journee");
  await poste.clic(`[data-testid=section-delais] [data-testid=journee-ligne][data-id="${id}"] [data-testid=journee-ouvrir]`, { delaiMs: 15_000 });
  await poste.ficheOuverte(id);
  verifier("l'agenda est au bon jour", await poste.present(`[data-testid=agenda-jour][data-jour="${dans(1)}"]`));
  await poste.ouvrir("journee");
  await poste.ouvrir("agenda");
  verifier("l'agenda rouvert par la barre revient à aujourd'hui", await poste.present(`[data-testid=agenda-jour][data-jour="${AUJOURDHUI}"]`));
  await poste.clic(`[data-testid=agenda-prochaine][data-id="${id}"]`, { delaiMs: 10_000 });
  await poste.ficheOuverte(id);
  await poste.ouvrir("journee");
  await poste.clic("[data-testid=section-delais] .lien-action", { texte: "Voir tous les délais" });
  await poste.attendre("liste des échéances ouverte", () => poste.present("[data-testid=agenda-vue-echeances-contenu]"), 10_000);
  const n = await poste.attendre("échéances lues", () => poste.js(`document.querySelectorAll("[data-testid=agenda-echeance]").length`), 10_000);
  const entete = await poste.texteDe("[data-testid=agenda-echeances-titre]");
  verifier("le titre dit le nombre", n > 0 && entete.startsWith(`${String(n)} `), entete);
  await poste.clic(`[data-testid=agenda-echeance][data-id="${id}"]`);
  await poste.ficheOuverte(id);
  ok("A5 : La journée, « Prochaines échéances » et la liste ouvrent la fiche ; « Voir tous les délais » ouvre la liste");
}

// ---------------------------------------------------------------------------------------------
// A6. Échéance saisie à la main
// ---------------------------------------------------------------------------------------------

async function essaiA6(poste) {
  const nom = `Bensaïd ${marque}`;
  const dossier = await creerDossier(nom);
  await poste.attendre("dossier sur le poste", async () => (await poste.sqlite(`SELECT id FROM dossiers WHERE id = '${dossier}'`)).length === 1, 60_000);
  const note = "Calendrier de procédure du 8 septembre 2026";
  const titre = `Conclusions en réplique ${marque}`;
  const id = await poste.nouvelElement({ type: "echeance", dossier: nom, titre, jour: jourOuvre(1), note });
  await poste.attendre("échéance et note au serveur", async () => (await sqlServeur(`SELECT type_element || '|' || note FROM agenda_elements WHERE id = '${id}'`)) === `echeance|${note}`, 60_000);
  await poste.ouvrirFiche(id, jourOuvre(1));
  const fiche = await poste.fiche();
  verifier("« Échéance saisie à la main » et la note", fiche.includes("Échéance saisie à la main") && fiche.includes(note), fiche);
  verifier("ni « Voir le calcul » ni « Recalculer »", !(await poste.present("[data-testid=echeance-voir-calcul]")) && !(await poste.present("[data-testid=echeance-recalculer]")));
  await poste.ouvrirDossier(dossier);
  await poste.attendre("même jauge, même rouge", async () => (await poste.texteDe(JAUGE)).includes(titre) && (await poste.attribut(JAUGE, "data-urgent")) === "true", 15_000);

  await poste.ouvrirFiche(id, jourOuvre(1));
  await poste.clic("[data-testid=agenda-fait]");
  await poste.attendre("faite", async () => (await poste.fiche()).includes("Faite") && (await poste.ligne(id)).fait_le !== null, 10_000);
  verifier("encore dans l'agenda", await poste.present(`[data-testid=agenda-element][data-id="${id}"][data-faite=true]`));
  await poste.ouvrirDossier(dossier);
  await poste.attendre("une échéance faite quitte la jauge", async () => (await poste.texteDe(JAUGE)) === "Aucune échéance à venir", 15_000);
  await poste.ouvrirFiche(id, jourOuvre(1));
  await poste.clic("[data-testid=agenda-fait]");
  await poste.attendre("remise à faire", async () => (await poste.ligne(id)).fait_le === null, 10_000);
  await poste.attendre("le serveur aussi", async () => (await champServeur(id, "fait_le")) === "" && (await poste.file()) === 0, 60_000);

  const tache = await creerElement(dossier, "tache", `Déposer le dossier ${marque}`, dans(9));
  await poste.ouvrirFiche(tache, dans(9));
  await poste.clic("[data-testid=agenda-en-faire-echeance]");
  await poste.taper("#agenda-conversion-note", note);
  await poste.clic("[data-testid=agenda-convertir]");
  await poste.attendre("la tâche devient une échéance, avec sa note", async () => (await poste.fiche()).includes("Échéance saisie à la main") && (await poste.fiche()).includes(note), 10_000);
  await poste.attendre("au serveur aussi", async () => (await sqlServeur(`SELECT type_element || '|' || note FROM agenda_elements WHERE id = '${tache}'`)) === `echeance|${note}`, 60_000);

  // La case de La journée écrit le même champ que la fiche.
  const duJour = await creerElement(dossier, "tache", `Relire le projet ${marque}`, AUJOURDHUI, { heure: "18:00" });
  await poste.ouvrir("journee");
  await poste.clic(`[data-testid=journee-tache][data-id="${duJour}"]`, { delaiMs: 60_000 });
  await poste.attendre("la case est au serveur", async () => (await champServeur(duJour, "fait_le")) !== "", 60_000);
  await poste.attendre("la case reste cochée", async () => (await poste.attribut(`[data-testid=journee-tache][data-id="${duJour}"]`, "aria-checked")) === "true", 5_000);
  ok("A6 : échéance saisie à la main avec sa note, faite puis à refaire ; une tâche devient une échéance");
}

// ---------------------------------------------------------------------------------------------
// A7. Délais de La journée
// ---------------------------------------------------------------------------------------------

async function essaiA7(poste) {
  // Seules les échéances de ce groupe comptent : celles des groupes précédents sont faites.
  await sqlServeur(`UPDATE agenda_elements SET fait_le = '${new Date().toISOString()}', revision = revision + 1 WHERE cabinet_id = '${ctx.cabinet}' AND fait_le IS NULL`);
  const dossier = await creerDossier(`Lenoir ${marque}`);
  // Calculées ou saisies à la main, dans la même liste.
  const creer = (nom, n) =>
    creerElement(dossier, "echeance", `${nom} ${marque}`, dans(n), n % 2 === 0 ? { note: "Calendrier de procédure" } : { origine_calcul: dans(-30), jours_calcul: 30 + n, augmentation_mois: 0 });
  for (let i = 0; i < 12; i += 1) await creer(`Lointaine ${String(i)}`, 60 + i);
  await creer("Dans sept jours", 7);
  await creer("Dans huit jours", 8);
  await creer("Dans cinq jours", 5);
  await creer("Dans trois jours", 3);
  await creer("Dans deux jours", 2);
  const dernier = await creer("Demain, enregistrée en dernier", 1);
  await poste.attendre("échéances sur le poste", async () => (await poste.ligne(dernier)) !== null, 60_000);
  await poste.ouvrir("journee");
  const titres = async () => (await poste.textes("[data-testid=section-delais] [data-testid=journee-titre]")).map((t) => t.replace(` ${marque}`, ""));
  const attendus = ["Demain, enregistrée en dernier", "Dans deux jours", "Dans trois jours", "Dans cinq jours", "Dans sept jours"];
  await poste.attendre("toutes celles des sept prochains jours, dans l'ordre", async () => JSON.stringify(await titres()) === JSON.stringify(attendus), 15_000).catch(async (err) => {
    throw new Error(`${err.message} ; à l'écran : ${await poste.texteDe("[data-testid=section-delais]")}`);
  });
  verifier("« et 13 autres »", (await poste.texteDe("[data-testid=journee-autres]")) === "et 13 autres", await poste.texteDe("[data-testid=journee-autres]"));

  await creer("Dépassée", -2);
  await poste.attendre("la dépassée passe en tête", async () => (await titres())[0] === "Dépassée", 60_000);
  await poste.clic("[data-testid=journee-autres]");
  await poste.attendre("la liste entière s'ouvre", async () => (await poste.js(`document.querySelectorAll("[data-testid=agenda-echeance]").length`)) === 19, 10_000);
  const liste = await poste.textes("[data-testid=agenda-echeance] [data-testid=agenda-echeance-titre]");
  verifier("dépassée d'abord, puis demain", liste[0] === `Dépassée ${marque}` && liste[1].startsWith("Demain"), JSON.stringify(liste.slice(0, 3)));

  // Moins de quatre dans les sept jours : complétées jusqu'aux quatre plus proches.
  await sqlServeur(`UPDATE agenda_elements SET fait_le = '${new Date().toISOString()}', revision = revision + 1 WHERE dossier_id = '${dossier}' AND (titre LIKE 'Dans%' OR titre LIKE 'Dépassée%') AND titre NOT LIKE 'Dans huit%'`);
  await poste.ouvrir("journee");
  await poste.attendre("les quatre plus proches", async () => JSON.stringify(await titres()) === JSON.stringify(["Demain, enregistrée en dernier", "Dans huit jours", "Lointaine 0", "Lointaine 1"]), 60_000);
  ok("A7 : tri par date, dépassées d'abord, sept prochains jours, quatre au moins, « et 13 autres »");
}

// ---------------------------------------------------------------------------------------------
// Un confrère change l'élément pendant la saisie ; ce que l'agenda ne doit pas cacher
// ---------------------------------------------------------------------------------------------

/** Modification faite par un autre poste, directement à l'instance. */
async function parUnAutre(id, champs) {
  const r = await apiJson(ctx.jeton, "PATCH", `/agenda/${id}`, { base_revision: Number(await champServeur(id, "revision")), idempotence_cle: randomUUID(), ...champs });
  verifier("modification par un autre poste", r.status === 200, `${String(r.status)} ${r.texte.slice(0, 160)}`);
}

async function essaiConcurrence(poste) {
  const nom = `Verdier ${marque}`;
  const dossier = await creerDossier(nom);
  const jour = jourOuvre(12);
  const id = await creerElement(dossier, "audience", `Audience partagée ${marque}`, jour, { heure: "10:00" });
  const formulaire = async () => {
    await poste.clic("[data-testid=agenda-modifier]");
    await poste.attendre("formulaire", () => poste.present("#agenda-mod-date"), 5_000);
  };
  const DEVANCE = "[data-testid=agenda-mod-devance]";

  // Titre changé ici, heure changée ailleurs : les deux sont gardés.
  await poste.ouvrirFiche(id, jour);
  await formulaire();
  await poste.taper("#agenda-mod-titre", `Plaidoirie ${marque}`);
  await parUnAutre(id, { debut: instantParis(jour, "09:00") });
  await poste.attendre("le formulaire suit l'heure de l'autre poste", async () => (await poste.valeur("agenda-mod-heure")) === "09:00", 60_000);
  verifier("le titre saisi est toujours là", (await poste.valeur("agenda-mod-titre")) === `Plaidoirie ${marque}`);
  verifier("aucune alerte : pas le même champ", !(await poste.present(DEVANCE)));
  await poste.clic("[data-testid=agenda-mod-enregistrer]");
  await poste.attendre("titre au serveur", async () => (await champServeur(id, "titre")) === `Plaidoirie ${marque}`, 60_000);
  verifier("l'heure de l'autre poste n'est pas écrasée", (await champServeur(id, "debut")) === instantParis(jour, "09:00"), await champServeur(id, "debut"));

  // Même champ des deux côtés, et le jour change : la fiche reste, et le dit.
  await formulaire();
  await poste.saisirDate("agenda-mod-heure", "15:00");
  const reporte = jourOuvre(13);
  await parUnAutre(id, { debut: instantParis(reporte, "08:00") });
  await poste.attendre("la modification de l'autre poste est dite", () => poste.present(DEVANCE), 60_000);
  const alerte = await poste.texteDe(DEVANCE);
  verifier("elle donne la valeur enregistrée", alerte.includes(longue(reporte)) && alerte.includes("8 h 00"), alerte);
  verifier("l'heure saisie est toujours là", (await poste.valeur("agenda-mod-heure")) === "15:00");
  await poste.clic("[data-testid=agenda-mod-reprendre]");
  await poste.attendre("valeurs de l'autre poste reprises", async () => (await poste.valeur("agenda-mod-date")) === reporte && (await poste.valeur("agenda-mod-heure")) === "08:00", 5_000);
  await poste.clic("[data-testid=agenda-mod-enregistrer]");
  await poste.attendre("fiche au nouveau jour", async () => (await poste.fiche()).includes(longue(reporte)), 10_000);
  await poste.attendre("file vide", async () => (await poste.file()) === 0, 30_000);
  verifier("rien d'écrasé", (await champServeur(id, "debut")) === instantParis(reporte, "08:00"));
  ok("A1 : un élément modifié pendant la saisie n'est pas écrasé en silence");

  // Un filtre ne fait jamais dire « aucune échéance ».
  const echeance = await creerElement(dossier, "echeance", `Dires ${marque}`, AUJOURDHUI);
  const audience = await creerElement(dossier, "audience", `Audience du jour ${marque}`, AUJOURDHUI, { heure: "11:00" });
  await poste.attendre("éléments du jour sur le poste", async () => (await poste.ligne(echeance)) !== null && (await poste.ligne(audience)) !== null, 60_000);
  await poste.allerAuJour(AUJOURDHUI);
  await poste.attendre("audience du jour dans la grille", () => poste.present(`[data-testid=agenda-element][data-id="${audience}"] .agenda-bloc__titre`), 10_000);
  verifier("audience du jour en rouge dans la grille", await poste.estRouge(`[data-testid=agenda-element][data-id="${audience}"] .agenda-bloc__titre`));
  await poste.clic("[data-testid=agenda-vue-echeances]");
  for (const type of ["echeance", "audience"]) await poste.clic(`[data-testid=agenda-filtre-${type}]`);
  await poste.attendre("le titre dit ce que le filtre cache", async () => /^Rien d.affiché, \d+ masquées par le filtre$/u.test(await poste.texteDe("[data-testid=agenda-echeances-titre]")), 5_000);
  verifier("« Prochaines échéances » ne suit pas le filtre", await poste.present("[data-testid=agenda-prochaine]"));
  for (const type of ["echeance", "audience"]) await poste.clic(`[data-testid=agenda-filtre-${type}]`);
  await poste.ouvrir("journee");
  const enJournee = `[data-testid=journee-ligne][data-id="${audience}"] .font-bold`;
  await poste.attendre("audience du jour dans La journée", () => poste.present(enJournee), 10_000);
  verifier("La journée : audience du jour en rouge", await poste.estRouge(enJournee));

  // Dossier clos : son échéance non faite reste visible.
  await sqlServeur(`UPDATE dossiers SET etape = 'clos', revision = revision + 1 WHERE id = '${dossier}'`);
  await poste.attendre("dossier clos sur le poste", async () => (await poste.sqlite(`SELECT etape FROM dossiers WHERE id = '${dossier}'`))[0]?.etape === "clos", 60_000);
  await poste.ouvrir("dossiers");
  await poste.clic("[data-testid=dossiers-filtre-clos]");
  const ligne = `[data-testid=liste-dossier][data-dossier-id="${dossier}"]`;
  await poste.attendre("Dossiers : l'échéance du dossier clos", async () => (await poste.texteDe(ligne)).includes(`Dires ${marque}`), 15_000);
  ok("filtre, grille, La journée et dossier clos ne cachent aucune échéance");
}

// ---------------------------------------------------------------------------------------------
// Second poste
// ---------------------------------------------------------------------------------------------

async function essaiSecondPoste(poste) {
  verifier("l'audience de A1 est déplacée", ctx.audience !== undefined, "groupe a1 non joué ou en échec");
  const { id, titre } = ctx.audience;
  await poste.ouvrirFiche(id, JOUR_CONSIGNE);
  const bloc = await poste.texteDe(`[data-testid=agenda-element][data-id="${id}"]`);
  const fiche = await poste.fiche();
  verifier("lue le 30/12/2026 à 14 h", bloc.includes("14 h 00") && fiche.includes(titre) && fiche.includes("mercredi 30 décembre") && fiche.includes("14 h 00"), fiche);
  ok("second poste, autre compte : audience lue le 30/12/2026 à 14 h");
}

// ---------------------------------------------------------------------------------------------
// Captures
// ---------------------------------------------------------------------------------------------

async function prendreCaptures(poste) {
  await sqlServeur(`UPDATE agenda_elements SET fait_le = '${new Date().toISOString()}', revision = revision + 1 WHERE cabinet_id = '${ctx.cabinet}' AND fait_le IS NULL`);
  const dossier = await creerDossier("SCI Les Tilleuls c/ Banque Rhodanienne");
  const succession = await creerDossier("Succession Moreau", "lilas");
  const bensaid = await creerDossier("SARL Bensaïd Bâtiment c/ SAS Logistique du Rhône", "bleu-classeur");
  const origine = dans(-24);
  const calcul = { origine_calcul: origine, jours_calcul: 0, mois_calcul: 1, annees_calcul: 0, augmentation_mois: 0 };
  const prevue = calculerDelaiComplet({ origine, mois: 1, moisDistance: 0 }).echeance;
  const calculee = await creerElement(dossier, "echeance", "Conclusions d'appelant", prevue, calcul);
  const perimee = await creerElement(bensaid, "echeance", "Appel du jugement", dans(9, prevue), calcul);
  const depassee = await creerElement(succession, "echeance", "Projet d'acte de partage", dans(-4), { note: "Date convenue avec le notaire dans la lettre du 21 septembre 2026." });
  const mainForte = await creerElement(bensaid, "echeance", "Conclusions en réplique", jourOuvre(2), { note: "Calendrier de procédure du 8 septembre 2026." });
  const illisible = await creerElement(dossier, "rendez_vous", "Rendez-vous avec la banque", dans(5));
  await creerElement(dossier, "audience", "Audience de mise en état", AUJOURDHUI, { heure: "14:00" });
  await creerElement(succession, "rendez_vous", "Préparer la signature avec Mme Moreau", AUJOURDHUI, { heure: "16:00" });
  await creerElement(bensaid, "tache", "Relire le projet d'assignation", AUJOURDHUI, { heure: "18:00" });
  await creerElement(bensaid, "audience", "Audience d'incident devant le conseiller de la mise en état", dans(16), { heure: "09:30" });
  for (const n of [30, 45, 60]) await creerElement(dossier, "echeance", `Échange de pièces n° ${String(n / 15)}`, dans(n));
  await forcer(illisible, "debut = '30/12/2026 14 h'");
  await poste.attendre("jeu des captures sur le poste", async () => (await poste.ligne(illisible))?.debut === "30/12/2026 14 h", 60_000);

  const repertoire = join(session.root, "design", "captures", "echeances");
  mkdirSync(repertoire, { recursive: true });
  await poste.send("Emulation.setDeviceMetricsOverride", { width: 1240, height: 800, deviceScaleFactor: 1, mobile: false });
  const defauts = [];
  const capturer = async (nom) => {
    await poste.js("(() => { window.scrollTo(0, 0); return true; })()");
    for (const [suffixe, theme] of [["jour", "light"], ["nuit", "dark"]]) {
      await poste.js(`(() => { document.documentElement.dataset.theme = "${theme}"; return true; })()`);
      await sleep(500);
      const vue = await poste.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(repertoire, `${nom}-${suffixe}.png`), Buffer.from(vue.result.data, "base64"));
    }
    // Texte coupé ou bouton recouvert dans la zone de travail, à l'endroit où l'utilisateur le voit.
    const vus = await poste.js(`(() => {
      const sortie = [];
      const fenetre = { h: window.innerHeight, l: window.innerWidth };
      // Un panneau ouvert recouvre à dessein le reste de l'écran : seul son contenu compte.
      const zone = document.querySelector(".panneau-lateral:not([hidden])") ?? document.querySelector(".coque-workspace");
      for (const e of zone.querySelectorAll("*")) {
        const s = getComputedStyle(e);
        if (e.closest(".sr-only") || !e.checkVisibility()) continue;
        if (e.children.length === 0 && s.textOverflow === "ellipsis" && e.scrollWidth > e.clientWidth + 1) sortie.push("coupé : " + e.textContent);
        if (e.tagName !== "BUTTON" || e.disabled) continue;
        // La barre d'actions flotte au-dessus du bas : on amène le bouton au milieu, comme le ferait la molette.
        e.scrollIntoView({ block: "center" });
        const r = e.getBoundingClientRect();
        const [x, y] = [r.left + r.width / 2, r.top + r.height / 2];
        if (r.width <= 1 || x < 0 || y < 0 || x >= fenetre.l || y >= fenetre.h) continue;
        const t = document.elementFromPoint(x, y);
        if (t !== null && t !== e && !e.contains(t)) sortie.push("recouvert : " + e.textContent + " par " + (t.dataset.testid ?? t.className));
      }
      return sortie;
    })()`);
    for (const d of vus) defauts.push(`${nom} : ${norme(d)}`);
  };

  await poste.ouvrir("journee");
  await poste.attendre("La journée peuplée", () => poste.present(`[data-testid=journee-ligne][data-id="${calculee}"]`), 15_000);
  await capturer("journee");
  await poste.ouvrir("agenda");
  await capturer("agenda-jour");
  await poste.clic("[data-testid=agenda-vue-semaine]");
  await capturer("agenda-semaine");
  await poste.clic("[data-testid=agenda-vue-echeances]");
  await capturer("agenda-echeances");
  for (const [nom, id] of [["fiche-calculee", calculee], ["fiche-perimee", perimee], ["fiche-depassee", depassee], ["fiche-saisie-a-la-main", mainForte]]) {
    await poste.clic("[data-testid=agenda-vue-echeances]");
    await poste.clic(`[data-testid=agenda-echeance][data-id="${id}"]`);
    await poste.ficheOuverte(id);
    if (nom === "fiche-calculee") await poste.clic("[data-testid=echeance-voir-calcul]");
    if (nom === "fiche-perimee") await poste.clic("[data-testid=echeance-recalculer]");
    await capturer(nom);
  }
  await poste.clic(`[data-testid=date-illisible][data-id="${illisible}"]`);
  await poste.ficheOuverte(illisible);
  await capturer("fiche-date-illisible");
  await poste.clic("[data-testid=agenda-modifier]");
  await capturer("fiche-modifier");
  await poste.clic("[data-testid=agenda-creer]");
  await poste.choisirOption("agenda-type", "echeance");
  await capturer("nouvel-element");
  await poste.clic(".panneau-lateral:not([hidden]) [data-fermer]");
  await poste.ouvrir("dossiers");
  await capturer("dossiers");
  await poste.ouvrirDossier(succession);
  await poste.attendre("jauge lue", async () => (await poste.texteDe(JAUGE)).includes("Projet d'acte"), 10_000);
  await capturer("dossier-depassee");
  await poste.ouvrirDossier(dossier);
  await poste.attendre("jauge lue", async () => (await poste.texteDe(JAUGE)).includes("Audience de mise en état"), 10_000);
  await capturer("dossier");
  await poste.send("Emulation.clearDeviceMetricsOverride");
  await poste.js(`(() => { document.documentElement.dataset.theme = "light"; return true; })()`);
  for (const d of new Set(defauts)) console.log(`echeances-commandes: à regarder — ${d}`);
  const recouverts = defauts.filter((d) => d.includes("recouvert"));
  verifier("aucun bouton recouvert", recouverts.length === 0, recouverts.join(" ; "));
  ok(`captures : ${repertoire}`);
}

// ---------------------------------------------------------------------------------------------

const GROUPES = [
  ["a1", "premier", essaiA1],
  ["second", "second", essaiSecondPoste],
  ["a2", "premier", essaiA2],
  ["a3", "premier", essaiA3],
  ["a4", "premier", essaiA4],
  ["a5", "premier", essaiA5],
  ["a6", "premier", essaiA6],
  ["a7", "premier", essaiA7],
  // Avant « concurrence », dont les éléments du jour encombreraient les écrans.
  ...(captures ? [["captures", "premier", prendreCaptures]] : []),
  ["concurrence", "premier", essaiConcurrence],
];

async function main() {
  const inconnus = (choix ?? []).filter((nom) => !GROUPES.some(([g]) => g === nom));
  if (inconnus.length > 0) throw new Error(`essais inconnus : ${inconnus.join(", ")}`);
  preparerPosteRecette({ construire: process.argv.includes("--build"), etiquette: "echeances-commandes" });
  await session.assurerInstance();
  const developpement = empreintePosteDeveloppement();
  await creerCabinet();
  const postes = { premier: nouveauPoste("eca", 9401), second: nouveauPoste("ecb", 9403) };
  const comptes = { premier: ctx.titulaire, second: ctx.collab };
  const echecs = [];
  let eprouve = false;
  for (const [nom, cle, essai] of GROUPES) {
    if (choix !== null && !choix.includes(nom)) continue;
    const poste = postes[cle];
    // Une seule application à la fois.
    for (const autre of ctx.postes) if (autre !== poste) await autre.arreter();
    const debut = Date.now();
    console.log(`echeances-commandes: --- ${nom}`);
    try {
      await rafraichirJeton();
      await ouvrirCoque(poste, comptes[cle]);
      if (!eprouve) {
        await eprouverCliquer(poste.send);
        eprouve = true;
      }
      await essai(poste);
    } catch (err) {
      const raison = err instanceof Error ? err.message : String(err);
      echecs.push(nom);
      console.error(`echeances-commandes: ÉCHEC ${nom} — ${raison}`);
      if (poste.enMarche()) await poste.decrire().catch(() => undefined);
      await poste.arreter();
    }
    console.log(`echeances-commandes: --- ${nom} : ${String(Math.round((Date.now() - debut) / 1_000))} s`);
  }
  if (empreintePosteDeveloppement() !== developpement) throw new Error("le poste de développement a été touché");
  if (echecs.length > 0) throw new Error(`groupes en échec : ${echecs.join(", ")}`);
}

async function ranger() {
  for (const poste of ctx.postes) {
    await poste.arreter().catch(() => undefined);
    try {
      effacerPosteLocal(poste.id);
    } catch (err) {
      console.error(`echeances-commandes: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  }
  session.fermer();
}

main()
  .then(() => {
    if (choix === null) return console.log("echeances-commandes: OK");
    process.exitCode = 3;
    return console.log(`echeances-commandes: PARTIEL (${choix.join(", ")}), ne vaut pas preuve (sortie 3)`);
  })
  .catch((err) => {
    process.exitCode = 1;
    console.error(`echeances-commandes: ÉCHEC — ${err instanceof Error ? err.message : String(err)}`);
  })
  .finally(ranger);
