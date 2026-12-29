#!/usr/bin/env node
/**
 * Échéances et commandes, parties A et B : l'application réelle, au vrai clic, contre l'instance locale.
 *
 * Un groupe d'essais par ligne A1 à A7 et B1 à B12 du PLAN, chacun sur son dossier, dans un cabinet fictif créé pour cette exécution :
 * les échéances laissées par d'autres recettes ne changent donc ni l'ordre ni les comptes. Un groupe en échec n'arrête pas
 * les suivants ; la sortie reste 1.
 *
 * Usage : node tests/recette/echeances-commandes.mjs [--build] [--essais=a1,a3] [--captures]
 * `--essais` sert à la mise au point (sortie 3 : ne vaut pas preuve). `--captures` enregistre les écrans, jour et nuit, à
 * 1240 par 800, dans `design/captures/echeances/` et `design/captures/commandes/`. Données fictives ; aucun secret n'est écrit.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calculerDelaiComplet, ecrireDate, joursFeriesMetropole } from "../../apps/poste/src/delais/moteur.ts";
import { eprouverCliquer, presser } from "./lib/cliquer.mjs";
import { demoAccessToken } from "./lib/demo-auth.mjs";
import { effacerPosteLocal, empreintePosteDeveloppement } from "./lib/effacer-poste.mjs";
import { creerPosteEssai, norme } from "./lib/poste-essai.mjs";
import { retirerBoitesDuCabinet } from "./lib/retirer-boites.mjs";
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
  // Cabinet d'essai : l'instance ne va pas lui chercher le référentiel des juridictions chaque mois.
  await sqlServeur(`INSERT INTO cabinet_referentiel_prefs (cabinet_id, maj_le) VALUES ('${ctx.cabinet}', '2999-01-01')`);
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
  const ecran = await poste.attendreEcran(["login", "creds", "verrou", "local"], 60_000, "aucun écran au démarrage");
  if (ecran === "verrou") verifier("déverrouillage", (await poste.essayerMotDePasse(COLLAB.password)).ecran === "local");
  if (ecran === "login" || ecran === "creds") {
    const refus = await poste.connecter({ email, password: COLLAB.password, nomAppareil: `Échéances ${marque}` });
    verifier("connexion au cabinet d'essai", refus === null, refus);
  }
  await poste.attendreCoque();
  await poste.lecturesEnEchec(null);
  await poste.js("(() => { window.__decalage = 0; return true; })()");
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
// Partie B : jeux d'essai
// ---------------------------------------------------------------------------------------------

async function creerPar(chemin, corps, quoi) {
  const id = corps.id ?? randomUUID();
  const r = await apiJson(ctx.jeton, "POST", chemin, { id, idempotence_cle: `cmd-${id}`, ...corps });
  verifier(`création : ${quoi}`, r.status === 200 || r.status === 201, `${String(r.status)} ${r.texte.slice(0, 160)}`);
  return id;
}

/** `emails` : la première est la principale. */
async function creerContact(nom, emails = [], { nature = "morale", ...reste } = {}) {
  const id = await creerPar("/contacts", { nature, nom, type_client: "professionnel", ...reste }, `contact ${nom}`);
  for (const [rang, valeur] of emails.entries()) {
    await creerPar(`/contacts/${id}/coordonnees`, { genre: "email", usage: rang === 0 ? "cabinet" : "facturation", valeur, principale: rang === 0 }, "adresse");
  }
  return id;
}

const qualite = (code) => sqlServeur(`SELECT id FROM qualites WHERE cabinet_id = '${ctx.cabinet}' AND code = '${code}'`);
const relier = async (dossier, contact, code, rattache_a) =>
  creerPar(`/dossiers/${dossier}/intervenants`, { contact_id: contact, qualite_id: await qualite(code), rattache_a }, `intervenant ${code}`);
const compterServeur = async (table, condition) => Number(await sqlServeur(`SELECT COUNT(*) FROM ${table} WHERE ${condition}`));

async function creerDocument(dossier, nom, { corbeille = false } = {}) {
  const id = randomUUID();
  await sqlServeur(
    `INSERT INTO documents (id, cabinet_id, dossier_id, nom, visibilite, dossier_texte${corbeille ? ", supprime_le" : ""})
     SELECT '${id}', cabinet_id, id, ${lit(nom)}, visibilite, id::text${corbeille ? ", now()" : ""} FROM dossiers WHERE id = '${dossier}'`,
  );
  return id;
}

/** Mail du cabinet, dans une boîte que le poste ne connaît pas : `dossier` le classe, `suggestion` le propose. */
async function creerMail(objet, { dossier = null, suggestion = null } = {}) {
  if (ctx.boite === undefined) {
    // L'instance crée elle-même cette boîte à son prochain passage.
    await sqlServeur(
      `INSERT INTO comptes_mail (id, cabinet_id, type_compte, adresse, secret_ref) VALUES ('${randomUUID()}', '${ctx.cabinet}', 'classement', 'classement@cabinet-fictif.example', 'essai') ON CONFLICT DO NOTHING`,
    );
    ctx.boite = await sqlServeur(`SELECT id FROM comptes_mail WHERE cabinet_id = '${ctx.cabinet}' AND type_compte = 'classement'`);
  }
  const id = randomUUID();
  ctx.uid = (ctx.uid ?? 0) + 1;
  const ou = (valeur) => (valeur === null ? "NULL" : `'${valeur}'`);
  const etat = dossier !== null ? "classe" : suggestion !== null ? "suggestion" : "a_classer";
  await sqlServeur(
    `INSERT INTO messages (id, cabinet_id, compte_id, dossier_id, suggestion_dossier_id, message_id, uid_validity, uid, objet, expediteur, etat_classement, date_entete)
     VALUES ('${id}', '${ctx.cabinet}', '${ctx.boite}', ${ou(dossier)}, ${ou(suggestion)}, '<${id}@example.com>', 1, ${String(ctx.uid)}, ${lit(objet)}, 'greffe@example.com', '${etat}', '2026-11-03 09:15:00+00')`,
  );
  return id;
}

async function creerFacture(dossier, objet) {
  const id = randomUUID();
  await sqlServeur(
    `INSERT INTO factures (id, cabinet_id, dossier_id, type, statut, objet, montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, taux_tva_bp)
     VALUES ('${id}', '${ctx.cabinet}', '${dossier}', 'facture', 'brouillon', ${lit(objet)}, 10000, 2000, 12000, 2000)`,
  );
  return id;
}

async function creerDiligence(dossier, description) {
  const type = await sqlServeur(`SELECT id FROM types_diligence WHERE cabinet_id = '${ctx.cabinet}' AND code = 'temps_passe'`);
  return creerPar(
    "/diligences",
    { dossier_id: dossier, date_diligence: AUJOURDHUI, type_id: type, quantite_milli: 90_000, prix_unitaire_centimes: 25_000, description },
    `diligence ${description}`,
  );
}

const surLePoste = (poste, table, id) =>
  poste.attendre(`${table} : ligne sur le poste`, async () => (await poste.sqlite(`SELECT id FROM ${table} WHERE id = '${id}'`)).length === 1, 60_000);

const REDACTION = "[data-testid=mails-redaction]";
const ACTIONS = "[data-testid=barre-actions] button";

async function redactionOuverte(poste, depuis) {
  await poste.attendre(`${depuis} : la rédaction s'ouvre`, () => poste.present(REDACTION), 10_000);
}
const puces = (poste) => poste.js(`[...document.querySelectorAll("[data-testid=puce-a]")].map((e) => e.dataset.adresse)`);
const propositions = (poste) => poste.js(`[...document.querySelectorAll("[data-testid=redac-proposition]")].map((e) => e.dataset.adresse)`);

async function ouvrirContact(poste, id, nom) {
  await surLePoste(poste, "contacts", id);
  await poste.ouvrir("contacts");
  await poste.taper("[data-testid=contacts-recherche]", nom);
  await poste.clic(`[data-testid=contacts-ligne][data-contact-id="${id}"]`, { delaiMs: 30_000 });
  await poste.attendre("fiche du contact", async () => (await poste.texteDe(".contacts-etq__nom")).includes(nom), 10_000);
}

const ouvrirIntercalaire = (poste, id) => poste.clic(`[data-testid=intercalaire-${id}]`);

/** L'élément se voit en entier dans la fenêtre, et rien ne le recouvre. */
async function visibleEnEntier(poste, selecteur) {
  return poste.js(`(() => {
    const e = document.querySelector(${JSON.stringify(selecteur)});
    if (e === null) return "absent";
    const r = e.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return "sans taille";
    if (r.top < 0 || r.left < 0 || r.bottom > window.innerHeight || r.right > window.innerWidth) return "hors de la fenêtre : " + Math.round(r.top) + " à " + Math.round(r.bottom);
    const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return t !== null && (t === e || e.contains(t)) ? "" : "recouvert par " + (t?.closest("[data-testid]")?.dataset.testid ?? t?.tagName ?? "rien");
  })()`);
}
const curseur = (poste) => poste.js("document.activeElement?.id ?? ''");

// ---------------------------------------------------------------------------------------------
// B1. « Nouveau mail » ouvre la rédaction
// ---------------------------------------------------------------------------------------------

async function essaiB1(poste) {
  const nom = `Vasseur ${marque}`;
  const dossier = await creerDossier(nom);
  const client = await creerContact(`SAS Vasseur ${marque}`, [`vasseur-${marque}@example.com`, `compta-${marque}@example.com`]);
  const adverse = await creerContact(`SARL Dupuis ${marque}`, [`dupuis-${marque}@example.com`]);
  const confrere = await creerContact(`Perrin ${marque}`, [`perrin-${marque}@example.com`], { nature: "physique" });
  const postulant = await creerContact(`Garnier ${marque}`, [`garnier-${marque}@example.com`], { nature: "physique" });
  const lienClient = await relier(dossier, client, "client");
  const lienAdverse = await relier(dossier, adverse, "adversaire");
  await relier(dossier, confrere, "avocat", lienAdverse);
  const dernier = await relier(dossier, postulant, "avocat_postulant", lienClient);
  const muet = await creerDossier(`Sans adresse ${marque}`, "lilas");
  await relier(muet, await creerContact(`Client muet ${marque}`), "client");
  await surLePoste(poste, "dossier_intervenants", dernier);

  for (const ecran of ["journee", "dossiers", "contacts", "facturation"]) {
    await poste.ouvrir(ecran);
    await poste.clic(ACTIONS, { texte: "Nouveau mail" });
    await redactionOuverte(poste, ecran);
    verifier(`${ecran} : aucun destinataire, aucun dossier d'office`, (await puces(poste)).length === 0 && (await poste.texteDe("[data-testid=redac-dossier-note]")) === "Aucun dossier choisi");
  }
  await poste.ouvrirReglages();
  await poste.clic(ACTIONS, { texte: "Nouveau mail" });
  await redactionOuverte(poste, "Réglages");
  const sansBoite = await poste.texteDe("[data-testid=redac-sans-boite]");
  verifier("aucune boîte connectée : dit, avec le lieu où en connecter une", sansBoite.includes("Réglages"), sansBoite);
  ok("B1 : « Nouveau mail » ouvre la rédaction depuis La journée, Dossiers, Contacts, Facturation et Réglages");

  // Une demande consommée ne rejoue pas ; « Ouvrir les mails » ouvre la boîte.
  await poste.ouvrir("journee");
  await poste.ouvrir("mails");
  await sleep(1_500);
  verifier("de retour dans Mails, la rédaction ne se rouvre pas", !(await poste.present(REDACTION)));
  await poste.ouvrir("journee");
  await poste.clic("[data-testid=section-mails] button", { texte: "Ouvrir les mails" });
  await poste.attendre("Mails", () => poste.present("[data-testid=ecran-mails]"), 10_000);
  await sleep(1_500);
  verifier("« Ouvrir les mails » ouvre la boîte, pas un mail neuf", !(await poste.present(REDACTION)));

  await poste.ouvrirDossier(dossier);
  await poste.clic(ACTIONS, { texte: "Nouveau mail" });
  await redactionOuverte(poste, "dossier");
  const { reference } = (await poste.sqlite(`SELECT reference FROM dossiers WHERE id = '${dossier}'`))[0];
  verifier("dossier choisi", (await poste.texteDe("[data-testid=redac-dossier-note]")).includes(reference));
  verifier("référence dans l'objet", (await poste.valeur("redac-objet")) === `Dossier ${reference}`, String(await poste.valeur("redac-objet")));
  await poste.attendre("client et confrère adverse proposés", async () => (await propositions(poste)).length > 0, 10_000);
  const proposees = await propositions(poste);
  verifier(
    "le client et le confrère adverse, ni l'adversaire ni notre postulant",
    JSON.stringify(proposees) === JSON.stringify([`vasseur-${marque}@example.com`, `perrin-${marque}@example.com`]),
    JSON.stringify(proposees),
  );
  verifier("personne n'est destinataire d'office", (await puces(poste)).length === 0);
  await poste.clic(`[data-testid=redac-proposition][data-adresse="vasseur-${marque}@example.com"]`);
  await poste.attendre("le client est ajouté d'un clic, lui seul", async () => JSON.stringify(await puces(poste)) === JSON.stringify([`vasseur-${marque}@example.com`]), 5_000);
  verifier("le confrère reste proposé", JSON.stringify(await propositions(poste)) === JSON.stringify([`perrin-${marque}@example.com`]));
  await poste.ouvrirDossier(muet);
  await poste.clic(ACTIONS, { texte: "Nouveau mail" });
  await redactionOuverte(poste, "dossier sans adresse");
  await poste.attendre("client sans adresse : dit", async () => (await poste.texteDe("[data-testid=redac-propositions]")).includes(`Client muet ${marque}`), 10_000);
  const dit = await poste.texteDe("[data-testid=redac-propositions]");
  verifier("la phrase dit qu'aucune adresse n'est connue", dit.includes("aucune adresse"), dit);
  ok("B1 : depuis un dossier, dossier et référence posés, client et confrère adverse proposés, jamais d'office");
}

// ---------------------------------------------------------------------------------------------
// B2. Contact, « Écrire »
// ---------------------------------------------------------------------------------------------

async function essaiB2(poste) {
  const avec = `Notaire ${marque}`;
  const sans = `Injoignable ${marque}`;
  const idAvec = await creerContact(avec, [`etude-${marque}@example.com`, `factures-${marque}@example.com`]);
  const idSans = await creerContact(sans);
  await ouvrirContact(poste, idAvec, avec);
  await poste.clic("[data-testid=contacts-ecrire]");
  await redactionOuverte(poste, "Écrire");
  verifier("l'adresse principale est destinataire, elle seule", JSON.stringify(await puces(poste)) === JSON.stringify([`etude-${marque}@example.com`]), JSON.stringify(await puces(poste)));
  verifier("l'autre adresse est proposée", JSON.stringify(await propositions(poste)) === JSON.stringify([`factures-${marque}@example.com`]), JSON.stringify(await propositions(poste)));
  await ouvrirContact(poste, idSans, sans);
  verifier("sans adresse : bouton inactif", (await poste.js(`document.querySelector("[data-testid=contacts-ecrire]").disabled`)) === true);
  verifier("la raison se lit à l'écran", (await visibleEnEntier(poste, "[data-testid=contacts-ecrire-raison]")) === "", await visibleEnEntier(poste, "[data-testid=contacts-ecrire-raison]"));
  ok("B2 : « Écrire » ouvre la rédaction avec l'adresse principale, les autres proposées ; sans adresse, la raison est écrite");
}

// ---------------------------------------------------------------------------------------------
// B3. Contact, « Ajouter à un dossier »
// ---------------------------------------------------------------------------------------------

async function essaiB3(poste) {
  const nom = `Assureur ${marque}`;
  const contact = await creerContact(nom, [`assureur-${marque}@example.com`]);
  const nomDossier = `Sinistre ${marque}`;
  const dossier = await creerDossier(nomDossier, "vert-eau");
  await surLePoste(poste, "dossiers", dossier);
  const contactsAvant = await compterServeur("contacts", `cabinet_id = '${ctx.cabinet}'`);
  const liens = (code) => compterServeur("dossier_intervenants i JOIN qualites q ON q.id = i.qualite_id", `i.dossier_id = '${dossier}' AND i.contact_id = '${contact}' AND q.code = '${code}'`);
  await ouvrirContact(poste, contact, nom);
  await poste.clic("[data-testid=contacts-ajouter-dossier]");
  await sleep(300);
  const message = await poste.texteDe("[data-testid=contacts-fiche]");
  verifier("la commande n'est plus « À venir »", !message.includes("À venir"));

  const ajouter = async (code) => {
    await poste.attendre("choix du dossier", () => poste.present("#contacts-dossier-recherche"), 5_000);
    await poste.taper("#contacts-dossier-recherche", nomDossier);
    await presser(poste.send, "Enter", 13, "\r");
    await poste.choisirOption("contacts-dossier-qualite", await qualite(code));
    await poste.clic("[data-testid=contacts-dossier-ajouter]");
  };
  const reponse = () => poste.texteDe("[data-testid=contacts-dossier-message]");
  await ajouter("assureur");
  await poste.attendre("ajout confirmé", async () => (await reponse()).includes(nomDossier), 5_000);
  await poste.attendre("le contact existant est relié au serveur", async () => (await liens("assureur")) === 1, 60_000);
  verifier("aucun contact recopié", (await compterServeur("contacts", `cabinet_id = '${ctx.cabinet}'`)) === contactsAvant);
  await ajouter("assureur");
  await poste.attendre("déjà relié avec cette qualité : dit", async () => (await reponse()).includes("déjà"), 5_000);
  await poste.attendre("file vide", async () => (await poste.file()) === 0, 30_000);
  verifier("rien d'écrit la seconde fois", (await liens("assureur")) === 1);

  // Hors ligne : relié sur le poste, envoyé au retour du réseau.
  await poste.js("window.__legalosRecette.disconnectSync().then(() => true)");
  await ajouter("caution");
  await poste.attendre("hors ligne : relié sur le poste", async () => (await poste.sqlite(`SELECT i.id FROM dossier_intervenants i JOIN qualites q ON q.id = i.qualite_id WHERE i.contact_id = '${contact}' AND q.code = 'caution'`)).length === 1, 5_000);
  verifier("pas encore au serveur", (await liens("caution")) === 0);
  await poste.js("window.__legalosRecette.reconnectSync().then(() => true)");
  await poste.attendre("au retour du réseau, au serveur", async () => (await liens("caution")) === 1, 60_000);
  await poste.clic(".panneau-lateral:not([hidden]) [data-fermer]");
  await poste.ouvrirDossier(dossier);
  await poste.attendre("le dossier montre l'intervenant", async () => (await poste.texteDe("[data-testid=dossier-intervenants]")).includes(nom), 10_000);
  ok("B3 : contact existant relié avec sa qualité, sans doublon, hors ligne comme en ligne");
}

// ---------------------------------------------------------------------------------------------
// B4. Temps, « Voir ce qui reste à facturer »
// ---------------------------------------------------------------------------------------------

async function ouvrirTemps(poste) {
  await poste.ouvrir("journee");
  await poste.clic("[data-testid=section-temps] button", { texte: "Ouvrir le temps" });
  await poste.attendre("écran Temps", () => poste.present("[data-testid=ecran-temps]"), 10_000);
}

async function essaiB4(poste) {
  const AFFAIRE = "[data-testid=facturation-panel-a-facturer]";
  const commandes = [
    ["Temps, lien", async () => (await ouvrirTemps(poste), poste.clic("[data-testid=temps-volet] button", { texte: "Voir ce qui reste à facturer" }))],
    ["Temps, barre d'actions", async () => (await ouvrirTemps(poste), poste.clic(ACTIONS, { texte: "Facturer" }))],
    ["La journée", async () => (await poste.ouvrir("journee"), poste.clic("[data-testid=journee-non-facture] button"))],
  ];
  for (const [nom, ouvrir] of commandes) {
    await ouvrir();
    await poste.attendre(`${nom} : « À facturer »`, () => poste.present(AFFAIRE), 10_000);
  }
  await poste.ouvrir("journee");
  await poste.ouvrir("facturation");
  verifier("de retour dans Facturation, la demande ne rejoue pas", !(await poste.present(AFFAIRE)));
  ok("B4 : « Voir ce qui reste à facturer » ouvre Facturation, « À facturer »");
}

// ---------------------------------------------------------------------------------------------
// B5. Dossier, « Facturer »
// ---------------------------------------------------------------------------------------------

async function essaiB5(poste) {
  const dossier = await creerDossier(`Facturable ${marque}`, "jaune-paille");
  const vide = await creerDossier(`Rien à facturer ${marque}`, "rose-buvard");
  await creerDiligence(dossier, "Conférence client");
  const derniere = await creerDiligence(dossier, "Projet de conclusions");
  const offerte = await creerDiligence(dossier, "Appel offert");
  await sqlServeur(`UPDATE diligences SET facturable = FALSE, revision = revision + 1 WHERE id = '${offerte}'`);
  await surLePoste(poste, "diligences", derniere);
  await poste.attendre("diligence offerte sur le poste", async () => (await poste.sqlite(`SELECT facturable FROM diligences WHERE id = '${offerte}'`))[0]?.facturable === 0, 60_000);
  const PANNEAU = "[data-testid=diligences-panneau-brouillon]";
  await poste.ouvrirDossier(dossier);
  await poste.clic(ACTIONS, { texte: "Facturer" });
  await poste.attendre("préparation de facture ouverte", () => poste.present(PANNEAU), 10_000);
  verifier("dans ce dossier", await poste.present(`[data-testid=ecran-dossier][data-dossier-id="${dossier}"]`));
  const texte = await poste.texteDe(PANNEAU);
  verifier("les deux diligences libres et facturables", texte.includes("2 diligence") && texte.includes("750,00"), texte);
  verifier("panneau visible, sa commande aussi", (await visibleEnEntier(poste, "[data-testid=diligences-creer-brouillon]")) === "", await visibleEnEntier(poste, "[data-testid=diligences-creer-brouillon]"));
  await poste.clic("[data-testid=diligences-panneau-annuler]");
  await ouvrirIntercalaire(poste, "chrono");
  await ouvrirIntercalaire(poste, "diligences");
  await sleep(2_000);
  verifier("de retour dans les diligences, le panneau ne se rouvre pas", !(await poste.present(PANNEAU)));

  await poste.ouvrirDossier(vide);
  await poste.clic(ACTIONS, { texte: "Facturer" });
  await poste.attendre("rien à facturer : dit", async () => (await poste.texteDe("[data-testid=diligences-message]")).includes("Rien à facturer"), 10_000);
  verifier("sans panneau vide", !(await poste.present(PANNEAU)));
  ok("B5 : « Facturer » ouvre les diligences du dossier, préparation prête ; rien à facturer : dit, sans panneau");
}

// ---------------------------------------------------------------------------------------------
// B6. « Ajouter un élément du chrono »
// ---------------------------------------------------------------------------------------------

async function essaiB6(poste) {
  const dossier = await creerDossier(`Pièces ${marque}`, "kraft");
  const autre = await creerDossier(`Autre ${marque}`, "lilas");
  const piece = await creerDocument(dossier, `Bail commercial ${marque}.pdf`);
  const seconde = await creerDocument(dossier, `État des lieux ${marque}.pdf`);
  const jetee = await creerDocument(dossier, `Brouillon jeté ${marque}.pdf`, { corbeille: true });
  const ailleurs = await creerDocument(autre, `Pièce d'un autre dossier ${marque}.pdf`);
  const mail = await creerMail(`Convocation ${marque}`, { dossier });
  const facture = await creerFacture(dossier, `Provision ${marque}`);
  const nomIntercalaire = `Annexes ${marque}`.slice(0, 24);
  const intercalaire = await creerPar(`/dossiers/${dossier}/intercalaires`, { nom: nomIntercalaire }, "intercalaire");
  const lien = await creerPar(`/intercalaires/${intercalaire}/elements`, { type_element: "piece", element_id: piece }, "rattachement");
  const refuse = await apiJson(ctx.jeton, "POST", `/intercalaires/${intercalaire}/elements`, { id: randomUUID(), idempotence_cle: randomUUID(), type_element: "piece", element_id: ailleurs });
  verifier("l'API refuse un élément d'un autre dossier", refuse.status === 404, String(refuse.status));
  await surLePoste(poste, "intercalaire_elements", lien);
  await surLePoste(poste, "factures", facture);
  await surLePoste(poste, "messages", mail);

  await poste.ouvrirDossier(dossier);
  await poste.clic(`[data-testid=intercalaire-perso-${intercalaire}]`, { delaiMs: 15_000 });
  const ligne = (element) => `[data-testid=intercalaire-element][data-element-id="${element}"]`;
  await poste.attendre("élément rattaché affiché", () => poste.present(ligne(piece)), 10_000);
  const affiche = await poste.texteDe(ligne(piece));
  verifier("titre et date, pas l'identifiant", affiche.includes(`Bail commercial ${marque}.pdf`) && affiche.includes(AUJOURDHUI.slice(0, 4)) && !affiche.includes(piece.slice(0, 8)), affiche);
  verifier("plus de note liée à un identifiant tiré au hasard", !(await poste.present("[data-testid=intercalaire-rattacher-note]")));

  await poste.clic("[data-testid=intercalaire-ajouter-element]");
  const choix = (element) => `[data-testid=choix-element][data-element-id="${element}"]`;
  await poste.attendre("éléments du dossier proposés", () => poste.present(choix(mail)), 10_000);
  const proposes = await poste.js(`[...document.querySelectorAll("[data-testid=choix-element]")].map((e) => e.dataset.elementId)`);
  verifier("mails, documents et factures du dossier, sans la corbeille ni les autres dossiers", JSON.stringify([...proposes].sort()) === JSON.stringify([piece, seconde, mail, facture].sort()) && !proposes.includes(jetee), JSON.stringify(proposes));
  const texteMail = await poste.texteDe(choix(mail));
  verifier("titre et date du mail", texteMail.includes(`Convocation ${marque}`) && texteMail.includes("3 novembre 2026"), texteMail);
  verifier("déjà présent : marqué, sans action", (await poste.texteDe(choix(piece))).includes("Déjà présent") && !(await poste.present(`${choix(piece)} button`)));
  await poste.taper("[data-testid=choix-element-recherche]", "provision");
  await poste.attendre("recherche", async () => (await poste.js(`document.querySelectorAll("[data-testid=choix-element]").length`)) === 1, 5_000);
  await poste.clic(`${choix(facture)} button`);
  await poste.attendre("facture rattachée au serveur", async () => (await compterServeur("intercalaire_elements", `intercalaire_id = '${intercalaire}' AND type_element = 'facture' AND element_id = '${facture}'`)) === 1, 60_000);
  await poste.taper("[data-testid=choix-element-recherche]", "");
  await poste.clic(`${choix(mail)} button`);
  await poste.attendre("mail rattaché au serveur", async () => (await compterServeur("intercalaire_elements", `intercalaire_id = '${intercalaire}' AND type_element = 'mail' AND element_id = '${mail}'`)) === 1, 60_000);
  await poste.clic(".panneau-lateral:not([hidden]) [data-fermer]");
  await poste.attendre("les trois éléments, par leur titre", async () => {
    const liste = await poste.texteDe("[data-testid=intercalaire-elements]");
    return ["Bail commercial", "Provision", "Convocation"].every((t) => liste.includes(t));
  }, 10_000);

  // Audience rattachée par le passé : montrée avec son titre, jamais donnée pour supprimée.
  const audience = await creerElement(dossier, "audience", `Plaidoirie ${marque}`, dans(30));
  await sqlServeur(
    `INSERT INTO intercalaire_elements (id, cabinet_id, intercalaire_id, dossier_id, type_element, element_id, visibilite)
     VALUES ('${randomUUID()}', '${ctx.cabinet}', '${intercalaire}', '${dossier}', 'audience', '${audience}', 'public')`,
  );
  await poste.attendre("audience rattachée : titre affiché", async () => (await poste.texteDe(ligne(audience))).includes(`Plaidoirie ${marque}`), 60_000);

  // Élément supprimé depuis : dit, et retirable.
  await sqlServeur(`UPDATE documents SET supprime_le = now(), revision = revision + 1 WHERE id = '${piece}'`);
  await poste.attendre("élément supprimé : dit", async () => (await poste.texteDe(ligne(piece))).includes("Élément supprimé"), 60_000);
  await poste.clic(`${ligne(piece)} [data-testid=intercalaire-detacher]`);
  await poste.attendre("retiré au serveur", async () => (await compterServeur("intercalaire_elements", `id = '${lien}'`)) === 0, 60_000);
  verifier("le document reste dans le dossier", (await compterServeur("documents", `id = '${piece}'`)) === 1);
  ok("B6 : éléments du chrono choisis par leur titre et leur date ; un élément supprimé est dit et se retire");
}

// ---------------------------------------------------------------------------------------------
// B7. Panneaux au-dessus de la barre du haut
// ---------------------------------------------------------------------------------------------

async function essaiB7(poste) {
  const nom = `Panneaux ${marque}`;
  const contact = await creerContact(nom, []);
  const dossier = await creerDossier(nom, "gris-perle");
  await surLePoste(poste, "dossiers", dossier);
  const OUVERT = ".panneau-lateral:not([hidden])";
  const cas = [
    ["agenda, « Nouvel élément »", async () => (await poste.ouvrir("agenda"), poste.clic("[data-testid=agenda-creer]"))],
    ["agenda, « Calculer un délai »", () => poste.clic("[data-testid=agenda-calculer-delai]")],
    ["dossier, « Parties et dossiers liés »", async () => (await poste.ouvrirDossier(dossier), poste.clic("[data-testid=panneau-parties-ouvrir]"))],
    ["dossier, « Convention d'honoraires »", () => poste.clic("[data-testid=convention-ouvrir]")],
    ["contact, « Modifier »", async () => (await ouvrirContact(poste, contact, nom), poste.clic(".fiche-generale .sec-t button", { texte: "Modifier" }))],
    ["compte, « Mon profil »", async () => (await poste.clic("[data-testid=menu-compte]"), poste.clic("[data-testid=menu-compte-profil]"))],
  ];
  const caches = [];
  for (const [quoi, ouvrir] of cas) {
    await ouvrir();
    await poste.attendre(`${quoi} : panneau ouvert`, () => poste.present(OUVERT), 5_000);
    await sleep(400);
    for (const [partie, selecteur] of [["titre", ".panneau-lateral__titre"], ["Fermer", "[data-fermer]"]]) {
      const defaut = await visibleEnEntier(poste, `${OUVERT} ${selecteur}`);
      if (defaut !== "") caches.push(`${quoi}, ${partie} : ${defaut}`);
    }
    if (caches.length > 0) await presser(poste.send, "Escape", 27);
    else await poste.clic(`${OUVERT} [data-fermer]`);
    await poste.attendre(`${quoi} : panneau fermé`, async () => !(await poste.present(OUVERT)), 5_000);
  }
  verifier("titre et « Fermer » visibles sur chaque panneau", caches.length === 0, caches.join(" ; "));
  ok("B7 : le titre et « Fermer » de chaque panneau latéral sont au-dessus de la barre du haut");
}

// ---------------------------------------------------------------------------------------------
// B8. « Nouveau dossier » avec 40 dossiers
// ---------------------------------------------------------------------------------------------

async function essaiB8(poste) {
  let dernier = "";
  for (let i = 0; i < 40; i += 1) dernier = await creerDossier(`Série ${String(i + 1).padStart(2, "0")} ${marque}`);
  await surLePoste(poste, "dossiers", dernier);
  await poste.ouvrir("dossiers");
  await poste.attendre("40 dossiers à l'écran", async () => (await poste.js(`document.querySelectorAll("[data-testid=liste-dossier]").length`)) >= 40, 15_000);
  for (const position of ["fin", "début"]) {
    await poste.js(`(() => {
      const liste = document.querySelector("[data-testid=dossiers-liste]");
      const y = ${JSON.stringify(position)} === "fin" ? 100_000 : 0;
      for (const zone of [liste, document.querySelector(".dossiers-apercu")]) zone.scrollTop = y;
      window.scrollTo(0, y);
      return true;
    })()`);
    await poste.clic("[data-testid=dossiers-nouveau]");
    await poste.attendre("formulaire", () => poste.present("#dossier-nom"), 5_000);
    await sleep(300);
    const defaut = await visibleEnEntier(poste, "#dossier-nom");
    verifier(`liste à la ${position} : premier champ visible`, defaut === "", defaut);
    verifier(`liste à la ${position} : curseur dedans`, (await curseur(poste)) === "dossier-nom", await curseur(poste));
    await poste.clic("[data-testid=dossiers-annuler]");
  }
  await poste.ouvrir("journee");
  await poste.clic(ACTIONS, { texte: "Nouveau dossier" });
  await poste.attendre("formulaire depuis La journée", () => poste.present("#dossier-nom"), 5_000);
  verifier("depuis La journée : visible, curseur dedans", (await visibleEnEntier(poste, "#dossier-nom")) === "" && (await curseur(poste)) === "dossier-nom", await curseur(poste));
  await poste.clic(".panneau-modal button", { texte: "Fermer" });
  ok("B8 : avec 40 dossiers, « Nouveau dossier » montre le formulaire et y met le curseur");
}

// ---------------------------------------------------------------------------------------------
// B9. Compteurs des intercalaires
// ---------------------------------------------------------------------------------------------

const STANDARDS = ["chrono", "procedure", "documents", "mails", "diligences", "factures"];
/** Nombre affiché par intercalaire ; `null` : rien. */
const compteursAffiches = (poste) =>
  poste.js(`Object.fromEntries(${JSON.stringify(STANDARDS)}.map((id) => [id, document.querySelector("[data-testid=intercalaire-" + id + "] em")?.textContent ?? null]))`);

async function essaiB9(poste) {
  const dossier = await creerDossier(`Compteurs ${marque}`, "bleu-classeur");
  for (const n of [1, 2, 3]) await creerDocument(dossier, `Pièce ${String(n)} ${marque}.pdf`);
  await creerDocument(dossier, `Jetée ${marque}.pdf`, { corbeille: true });
  for (const n of [1, 2]) await creerMail(`Mail ${String(n)} ${marque}`, { dossier });
  await creerDiligence(dossier, "Étude du dossier");
  const facture = await creerFacture(dossier, `Note d'honoraires ${marque}`);
  await surLePoste(poste, "factures", facture);
  await poste.ouvrirDossier(dossier);
  const attendu = { procedure: null, documents: "3", mails: "2", diligences: "1", factures: "1" };
  const egal = (vus, voulus) => Object.entries(voulus).every(([id, n]) => vus[id] === n);
  await poste.attendre("vrais nombres", async () => egal(await compteursAffiches(poste), attendu), 15_000).catch(async (err) => {
    throw new Error(`${err.message} ; à l'écran : ${JSON.stringify(await compteursAffiches(poste))}`);
  });
  for (const [table, id] of [["documents", "documents"], ["factures", "factures"], ["diligences", "diligences"]]) {
    await poste.lecturesEnEchec(table);
    await poste.attendre(`${table} illisibles : aucun nombre`, async () => (await compteursAffiches(poste))[id] === null, 10_000);
  }
  await poste.lecturesEnEchec("messages");
  await poste.attendre("mails illisibles : aucun nombre, les autres restent", async () => egal(await compteursAffiches(poste), { ...attendu, mails: null }), 10_000);
  await poste.lecturesEnEchec(null);
  await poste.attendre("nombres de retour", async () => egal(await compteursAffiches(poste), attendu), 10_000);
  ok("B9 : vrais nombres ; lecture en échec ou intercalaire sans contenu : rien");
}

// ---------------------------------------------------------------------------------------------
// B10. Tout échec d'une commande s'affiche
// ---------------------------------------------------------------------------------------------

/** Répond `statut` aux appels de l'interface dont l'adresse contient `motif`, pendant `geste`. */
async function repondre(poste, methode, motif, statut, geste) {
  let vus = 0;
  const surMessage = (evenement) => {
    const { method, params } = JSON.parse(String(evenement.data));
    if (method !== "Fetch.requestPaused") return;
    const { requestId, request } = params;
    if (request.method !== methode) return void poste.send("Fetch.continueRequest", { requestId });
    vus += 1;
    void poste.send("Fetch.fulfillRequest", { requestId, responseCode: statut, responseHeaders: [{ name: "access-control-allow-origin", value: "*" }], body: Buffer.from("{}").toString("base64") });
  };
  poste.page.ws.addEventListener("message", surMessage);
  await poste.send("Fetch.enable", { patterns: [{ urlPattern: `*${motif}*` }] });
  try {
    await geste();
    verifier(`la commande a appelé l'instance (${motif})`, vus > 0);
  } finally {
    await poste.send("Fetch.disable");
    poste.page.ws.removeEventListener("message", surMessage);
  }
}

async function essaiB10(poste) {
  const nom = `Archivable ${marque}`;
  const contact = await creerContact(nom, []);
  const dossier = await creerDossier(`Échecs ${marque}`, "vert-amande");
  await surLePoste(poste, "dossier_intervenants", await relier(dossier, contact, "adversaire"));
  await creerContact(`Autre ${nom}`, []);
  const mail = await creerMail(`Mail à classer ${marque}`, { suggestion: dossier });
  await surLePoste(poste, "messages", mail);
  const affiche = (texte) => poste.attendre(`« ${texte} » à l'écran`, async () => (await poste.texteAffiche()).includes(texte), 15_000);
  const echecs = [];
  const eprouver = async (quoi, geste) => {
    await geste().catch((err) => echecs.push(`${quoi} (${err.message})`));
    await poste.lecturesEnEchec(null);
    await poste.send("Fetch.disable");
  };

  await eprouver("contact, retrait refusé pour session expirée", async () => {
    await ouvrirContact(poste, contact, nom);
    const RETIRER = "[data-testid=contacts-archiver], [data-testid=contacts-supprimer]";
    await repondre(poste, "DELETE", `/contacts/${contact}`, 401, async () => {
      await poste.clic(RETIRER);
      await affiche("La session a expiré. Reconnectez-vous.");
    });
    verifier("la fiche n'est pas donnée pour archivée", !(await poste.texteDe(`[data-testid=contacts-ligne][data-contact-id="${contact}"]`)).includes("Archivé"));
  });
  await eprouver("La journée, « Classer » refusé", async () => {
    await poste.ouvrir("journee");
    const ligne = `[data-testid=section-mails] [data-id="${mail}"]`;
    await poste.attendre("mail à classer", () => poste.present(ligne), 30_000);
    await repondre(poste, "POST", `/messages/${mail}/classer`, 500, async () => {
      await poste.clic(`${ligne} button`, { texte: "Classer" });
      await affiche("Classement impossible");
    });
    verifier("le mail reste à classer", await poste.present(ligne));
    // Le choix ouvert passe sous la ligne : il n'écrase pas le texte du mail.
    const largeur = () => poste.js(`document.querySelector(${JSON.stringify(`${ligne} .ligne-journee__corps`)})?.getBoundingClientRect().width ?? 0`);
    await poste.clic(`${ligne} [data-testid=journee-autre-dossier]`);
    await poste.attendre("choix du dossier ouvert", () => poste.present(`${ligne} .journee-classement`), 5_000);
    verifier("« Autre dossier » laisse le texte du mail lisible", (await largeur()) >= 200, String(await largeur()));
  });
  await eprouver("dossier, intercalaire impossible à créer", async () => {
    await poste.ouvrirDossier(dossier);
    await poste.clic("[data-testid=intercalaire-ajout]");
    await poste.lecturesEnEchec("restreint, visibilite FROM dossiers");
    await poste.taper("[data-testid=intercalaire-saisie]", "Perdu");
    await presser(poste.send, "Enter", 13, "\r");
    await affiche("L'intercalaire n'a pas pu être créé");
  });
  await eprouver("convention, levée de l'alerte impossible", async () => {
    await poste.ouvrirDossier(dossier);
    await poste.clic("[data-testid=convention-ouvrir]");
    await poste.lecturesEnEchec("visibilite FROM dossiers WHERE id");
    await poste.clic("[data-testid=convention-lever]");
    await affiche("La levée de l'alerte n'a pas pu être enregistrée");
  });
  await presser(poste.send, "Escape", 27);
  verifier("chaque échec se lit à l'écran", echecs.length === 0, echecs.join(" ; "));
  ok("B10 : session expirée, refus de l'instance et écriture impossible sont dits, et rien n'est donné pour fait");
}

// ---------------------------------------------------------------------------------------------
// B11. Réglages, « Se déconnecter (test) »
// ---------------------------------------------------------------------------------------------

async function essaiB11(poste) {
  await poste.ouvrirReglages();
  verifier("la commande d'essai n'existe plus", !(await poste.texteDuDocument()).includes("Se déconnecter (test)"));
  await poste.clic("[data-testid=menu-compte]");
  verifier("« Se déconnecter » reste dans le menu du compte", (await poste.texteAffiche()).includes("Se déconnecter"));
  await presser(poste.send, "Escape", 27);
  ok("B11 : « Se déconnecter (test) » retiré des Réglages");
}

// ---------------------------------------------------------------------------------------------
// B12. Chronomètre, veille, verrouillage, déconnexion
// ---------------------------------------------------------------------------------------------

const CHRONO = "[data-testid=temps-chrono]";
const QUESTION = "[data-testid=chrono-interruption]";
const BOITE = "[data-testid=dialogue-session]";
const MINUTE_MS = 60_000;

/**
 * Décale l'heure lue par la page. D'un battement au suivant l'horloge saute d'autant : ce que voit le chronomètre au
 * réveil d'un poste en veille, dont les minuteries n'ont pas tourné.
 */
const decalerHorloge = (poste, ms) =>
  poste.js(`(() => {
    window.__heureReelle ??= Date.now.bind(Date);
    window.__decalage = (window.__decalage ?? 0) + ${String(ms)};
    Date.now = () => window.__heureReelle() + window.__decalage;
    return true;
  })()`);
const phaseChrono = (poste) => poste.attribut(CHRONO, "data-phase");
const dureeChrono = (poste) => poste.texteDe(".temps-chrono__duree");
/** « 0 h 10 » : une minute de plus est admise, l'essai dure. */
const dureeEst = async (poste, minutes) => {
  const ecrite = (n) => (n % 60 === 0 ? `${String(Math.floor(n / 60))} h` : `${String(Math.floor(n / 60))} h ${String(n % 60)}`);
  return [ecrite(minutes), ecrite(minutes + 1)].includes(await dureeChrono(poste));
};
const attendreDuree = (poste, quoi, minutes) =>
  poste.attendre(`${quoi} : ${String(minutes)} min affichées`, () => dureeEst(poste, minutes), 8_000);

/** Démarre le chronomètre sur un dossier, depuis ce dossier. */
async function demarrerChronometre(poste, dossier) {
  await surLePoste(poste, "dossiers", dossier);
  await poste.ouvrirDossier(dossier);
  await poste.ouvrirMenu("menu-compte-temps");
  await poste.attendre("aucun chronomètre avant l'essai", async () => (await phaseChrono(poste)) === "arrete", 10_000);
  await poste.clic("[data-testid=chrono-demarrer]");
  await poste.attendre("chronomètre en marche", async () => (await phaseChrono(poste)) === "en-cours", 5_000);
}

/** Une minute au chronomètre, sans toucher à l'horloge. */
async function laisserCourir(poste) {
  await poste.attendre("une minute au chronomètre", async () => (await dureeChrono(poste)) === "0 h 1", 75_000);
}

async function ouvrirChronometre(poste) {
  await poste.ouvrirMenu("menu-compte-temps");
  await poste.attendre("écran Temps", () => poste.present(CHRONO), 10_000);
}

/** Arrête et enregistre ce qui reste d'un essai : le suivant part d'un chronomètre arrêté. */
async function enregistrerChronometre(poste, dossier, minutes) {
  const avant = Number((await poste.sqlite(`SELECT COUNT(*) AS n FROM temps_saisis WHERE dossier_id = '${dossier}'`))[0].n);
  await poste.clic("[data-testid=chrono-arreter]");
  await poste.clic("[data-testid=chrono-enregistrer]");
  await poste.attendre("chronomètre arrêté", async () => (await phaseChrono(poste)) === "arrete", 10_000);
  const lignes = await poste.sqlite(
    `SELECT t.minutes, t.intervenant_id, d.id AS diligence FROM temps_saisis t LEFT JOIN diligences d ON d.id = t.id WHERE t.dossier_id = '${dossier}' ORDER BY t.cree_le`,
  );
  verifier("un temps de plus, une seule fois", lignes.length === avant + 1, String(lignes.length));
  const { minutes: lues, diligence } = lignes.at(-1);
  verifier("la durée enregistrée est juste", Number(lues) === minutes || Number(lues) === minutes + 1, `${String(lues)} au lieu de ${String(minutes)}`);
  verifier("la diligence l'accompagne", diligence !== null);
}

/** Demande la déconnexion et attend la boîte prête. */
async function demanderDeconnexion(poste) {
  await poste.demander("menu-compte-deconnexion");
}
async function confirmerDeconnexion(poste) {
  await poste.clic("[data-testid=dialogue-confirmer]");
  await poste.attendreEcran(["login", "creds"], 30_000, "pas d'écran de connexion après la déconnexion");
}
const motDePasseAccepte = async (poste) => {
  verifier("déverrouillage", (await poste.essayerMotDePasse(COLLAB.password)).ecran === "local");
  await poste.attendreCoque();
};

/** Le taux du cabinet, sans quoi aucun temps ne s'enregistre depuis le chronomètre. */
async function assurerTaux(poste) {
  if (ctx.taux === undefined) {
    ctx.taux = randomUUID();
    await sqlServeur(`INSERT INTO taux_horaires (id, cabinet_id, centimes_par_heure) VALUES ('${ctx.taux}', '${ctx.cabinet}', 24000)`);
  }
  await surLePoste(poste, "taux_horaires", ctx.taux);
}

async function essaiB12Veille(poste) {
  await assurerTaux(poste);
  const dossier = await creerDossier(`Veille ${marque}`);
  await demarrerChronometre(poste, dossier);

  const avant = Date.now();
  await decalerHorloge(poste, 10 * MINUTE_MS);
  await attendreDuree(poste, "battements suspendus dix minutes", 10);
  const heures = [0, 1_000, 2_000].map((recul) => {
    const [debut, fin] = [avant - recul, avant - recul + 10 * MINUTE_MS].map((i) => parisDe(i).heure.replace(/^0?(\d+):/u, "$1 h "));
    return `de ${debut} à ${fin}`;
  });
  const question = await poste.texteDe(QUESTION);
  verifier("la question nomme l'interruption", heures.some((h) => question.includes(h)), `${question} / ${heures[0]}`);
  await poste.ouvrir("journee");
  await sleep(2_500);
  verifier("la question suit l'utilisateur et reste", await poste.present(QUESTION));
  await ouvrirChronometre(poste);
  verifier("rien n'est retiré sans réponse", await dureeEst(poste, 10), await dureeChrono(poste));

  await poste.clic("[data-testid=chrono-arreter]");
  await poste.attendre("l'arrêt attend la réponse", async () => (await phaseChrono(poste)) === "confirmation", 5_000);
  verifier("l'arrêt pose la question", await poste.present(QUESTION));
  verifier("rien ne s'enregistre avant la réponse", !(await poste.present("[data-testid=chrono-enregistrer]")));
  await poste.clic("[data-testid=chrono-ne-pas-compter]");
  await attendreDuree(poste, "« Ne pas la compter »", 0);
  verifier("la question a sa réponse", !(await poste.present(QUESTION)));
  await poste.clic("[data-testid=chrono-reprendre]");

  await decalerHorloge(poste, 3 * MINUTE_MS);
  await attendreDuree(poste, "page ralentie trois minutes", 3);
  verifier("trois minutes sans battement : aucune question", !(await poste.present(QUESTION)));

  await decalerHorloge(poste, 10 * MINUTE_MS);
  await poste.attendre("seconde interruption", () => poste.present(QUESTION), 5_000);
  await poste.clic("[data-testid=chrono-compter]");
  await attendreDuree(poste, "« La compter »", 13);

  await decalerHorloge(poste, -60 * MINUTE_MS);
  await sleep(2_500);
  verifier("horloge reculée d'une heure : le temps reste", await dureeEst(poste, 13), await dureeChrono(poste));
  await decalerHorloge(poste, 2 * MINUTE_MS);
  await attendreDuree(poste, "après le recul, le compte reprend", 15);
  await enregistrerChronometre(poste, dossier, 15);
  ok("B12 : dix minutes sans battement comptées, interruption nommée et tranchée, horloge reculée sans perte");
}

async function essaiB12Verrou(poste) {
  const dossier = await creerDossier(`Verrou ${marque}`);
  await assurerTaux(poste);
  await demarrerChronometre(poste, dossier);
  await poste.verrouiller();
  verifier("l'écran de verrou ne dit rien du chronomètre", !(await poste.texteDuDocument()).includes("Chronomètre"));
  await decalerHorloge(poste, 4 * MINUTE_MS);
  await sleep(1_500);
  await motDePasseAccepte(poste);
  await ouvrirChronometre(poste);
  verifier("il a continué", (await phaseChrono(poste)) === "en-cours", await phaseChrono(poste));
  await attendreDuree(poste, "quatre minutes sous le verrou", 4);

  // Relance sous le verrou : retrouvé au bon mot de passe seulement.
  await poste.verrouiller();
  await sleep(6_000);
  await poste.arreter();
  await poste.demarrer();
  await poste.attendreEcran(["verrou"], 60_000, "écran de verrou au démarrage");
  await motDePasseAccepte(poste);
  await ouvrirChronometre(poste);
  verifier("retrouvé après une relance sous le verrou", (await phaseChrono(poste)) === "en-cours", await phaseChrono(poste));
  await enregistrerChronometre(poste, dossier, 4);
  ok("B12 : verrouillé, le chronomètre continue ; relancé sous le verrou, il est retrouvé");
}

async function essaiB12Relance(poste) {
  const dossier = await creerDossier(`Relance ${marque}`);
  await assurerTaux(poste);

  // Fenêtre fermée par sa croix, dix minutes plus tôt à l'horloge de la page : l'interruption part de la fermeture.
  await decalerHorloge(poste, -10 * MINUTE_MS);
  await demarrerChronometre(poste, dossier);
  await sleep(20_000);
  const fermee = (await poste.fermerFenetre()) - 10 * MINUTE_MS;
  await ouvrirCoque(poste, ctx.titulaire);
  await poste.attendre("la question se pose dès l'ouverture", () => poste.present(QUESTION), 10_000);
  const { interruptions } = JSON.parse(await poste.js(`Object.entries(localStorage).find(([c]) => c.startsWith("legalos.chronometre."))[1]`));
  const ecart = fermee - interruptions[0].debut;
  verifier("l'interruption part de la fermeture de la fenêtre", Math.abs(ecart) < 5_000, `${String(ecart)} ms`);
  await ouvrirChronometre(poste);
  await poste.clic("[data-testid=chrono-ne-pas-compter]");
  await attendreDuree(poste, "seul le temps d'avant la fermeture reste", 0);
  await enregistrerChronometre(poste, dossier, 0);

  // Application tuée : même retour.
  await decalerHorloge(poste, -10 * MINUTE_MS);
  await demarrerChronometre(poste, dossier);
  await sleep(7_000);
  await poste.arreter();
  await ouvrirCoque(poste, ctx.titulaire);
  await poste.attendre("la question se pose dès l'ouverture", () => poste.present(QUESTION), 10_000);
  await ouvrirChronometre(poste);
  verifier("il tourne toujours", (await phaseChrono(poste)) === "en-cours", await phaseChrono(poste));
  await attendreDuree(poste, "l'application fermée dix minutes est comptée d'abord", 10);
  await poste.attendre("dossier retrouvé", async () => (await poste.texteDe("[data-testid=chrono-dossier]")) !== "", 10_000);
  await poste.clic("[data-testid=chrono-ne-pas-compter]");
  await attendreDuree(poste, "l'interruption retirée", 0);

  await decalerHorloge(poste, 3 * MINUTE_MS);
  await attendreDuree(poste, "trois minutes de plus", 3);
  await poste.clic("[data-testid=chrono-pause]");
  // Travail commencé deux jours plus tôt : le temps gardé porte ce jour-là.
  const jourTravail = dans(-2);
  await poste.js(`(() => {
    const cle = Object.keys(localStorage).find((c) => c.startsWith("legalos.chronometre."));
    localStorage.setItem(cle, JSON.stringify({ ...JSON.parse(localStorage.getItem(cle)), commenceLe: ${String(Date.parse(instantParis(jourTravail, "10:00")))} }));
    return true;
  })()`);
  await sleep(7_000);
  await poste.arreter();
  await ouvrirCoque(poste, ctx.titulaire);
  await ouvrirChronometre(poste);
  verifier("en pause, il le reste", (await phaseChrono(poste)) === "pause", await phaseChrono(poste));
  await attendreDuree(poste, "le temps d'avant la pause", 3);
  verifier("une pause n'est pas une interruption", !(await poste.present(QUESTION)));
  await enregistrerChronometre(poste, dossier, 3);
  const datees = await poste.sqlite(`SELECT COUNT(*) AS n FROM diligences WHERE dossier_id = '${dossier}' AND date_diligence = '${jourTravail}'`);
  verifier("la diligence porte le jour du travail", Number(datees[0].n) === 1, String(datees[0].n));
  ok("B12 : application arrêtée puis relancée, temps, dossier et phase retrouvés, interruption demandée");
}

async function essaiB12Deconnexion(poste) {
  const dossier = await creerDossier(`Départ ${marque}`);
  await assurerTaux(poste);
  await demarrerChronometre(poste, dossier);
  await decalerHorloge(poste, 10 * MINUTE_MS);
  await poste.attendre("interruption", () => poste.present(QUESTION), 5_000);
  await demanderDeconnexion(poste);
  const annonce = await poste.texteDe("[data-testid=dialogue-chronometre]");
  verifier("la boîte dit le temps en cours", /0 h 1[01]/u.test(annonce), annonce);
  verifier("elle ne parle plus de remise à zéro", !(await poste.texteDe(BOITE)).includes("remis à zéro"));
  verifier("« Le garder » est choisi d'office", (await poste.attribut("[data-testid=dialogue-temps-garder]", "aria-pressed")) === "true");
  await poste.clic("[data-testid=dialogue-temps-enregistrer]");
  verifier("la question se pose avant d'enregistrer", await poste.present(`${BOITE} ${QUESTION}`));
  verifier("rien ne se confirme sans réponse", await poste.js(`document.querySelector("[data-testid=dialogue-confirmer]").disabled`));
  await poste.clic(`${BOITE} [data-testid=chrono-compter]`);
  await confirmerDeconnexion(poste);
  await poste.attendre(
    "le temps est écrit avant la fermeture de la base, une fois",
    () => Number(poste.lireDisque(`SELECT COUNT(*) FROM ps_data__temps_saisis WHERE json_extract(data, '$.dossier_id') = '${dossier}'`)[0][0]) === 1,
    10_000,
  );
  await ouvrirCoque(poste, ctx.titulaire);
  await poste.attendre(
    "le temps arrive au serveur",
    async () => (await sqlServeur(`SELECT string_agg(minutes::text, ',') FROM temps_saisis WHERE dossier_id = '${dossier}'`)).match(/^1[01]$/u) !== null,
    60_000,
  );
  await ouvrirChronometre(poste);
  verifier("enregistré, il n'est pas gardé aussi", (await phaseChrono(poste)) === "arrete", await phaseChrono(poste));

  // Un enregistrement refusé arrête la déconnexion ; « Le garder » passe toujours.
  await demarrerChronometre(poste, dossier);
  await decalerHorloge(poste, 4 * MINUTE_MS);
  await attendreDuree(poste, "avant l'échec", 4);
  await poste.lecturesEnEchec("taux_horaires");
  await demanderDeconnexion(poste);
  await poste.clic("[data-testid=dialogue-temps-enregistrer]");
  await poste.clic("[data-testid=dialogue-confirmer]");
  await poste.attendre("l'échec est dit", () => poste.present("[data-testid=dialogue-erreur]"), 10_000);
  const erreur = await poste.texteDe("[data-testid=dialogue-erreur]");
  verifier("la phrase dit quoi faire", erreur.includes("n'a pas pu être enregistré") && erreur.includes("garder"), erreur);
  verifier("la session tient", (await poste.ecran()) === "local");
  verifier("rien n'a été écrit", (await poste.sqlite(`SELECT id FROM temps_saisis WHERE dossier_id = '${dossier}'`)).length === 1);
  await poste.clic("[data-testid=dialogue-temps-garder]");
  await confirmerDeconnexion(poste);
  verifier("aucune trace du temps à l'écran de connexion", !(await poste.texteDuDocument()).includes("Chronomètre"));
  await sleep(2_000);
  await ouvrirCoque(poste, ctx.titulaire);
  await ouvrirChronometre(poste);
  verifier("gardé, il est en pause", (await phaseChrono(poste)) === "pause", await phaseChrono(poste));
  await attendreDuree(poste, "le temps gardé", 4);
  verifier("la déconnexion n'est pas une interruption", !(await poste.present(QUESTION)));
  await enregistrerChronometre(poste, dossier, 4);
  ok("B12 : déconnexion demandée, temps enregistré ou gardé en pause ; un enregistrement refusé l'arrête et le dit");
}

async function essaiB12Force(poste) {
  const dossier = await creerDossier(`Refus ${marque}`);
  await assurerTaux(poste);
  // Session neuve, sous un nom d'appareil à elle : le poste à révoquer doit être connu.
  await poste.deconnecter();
  const appareil = `Révoqué ${marque}`;
  verifier("connexion", (await poste.connecter({ email: ctx.titulaire, password: COLLAB.password, nomAppareil: appareil })) === null);
  await demarrerChronometre(poste, dossier);
  await laisserCourir(poste);
  // Une saisie en cours ne retient pas une fermeture forcée.
  await poste.ouvrirReglages();
  await poste.clic("[data-testid=reglages-section-cabinet]");
  await poste.taper("#cabinet-nom", `Jamais enregistré ${marque}`);
  await sqlServeur(`UPDATE postes SET revoque_le = NOW() WHERE nom_appareil = ${lit(appareil)}`);
  await poste.clic("[data-testid=se-reconnecter]").catch(() => undefined);
  await poste.attendreEcran(["login", "creds"], 90_000, "jeton refusé : la coque reste affichée");
  const avis = await poste.texteDe("[data-testid=connexion-avis]");
  verifier("l'avis dit que le temps est conservé", /chronomètre \(0 h 0\d\) est conservé/u.test(avis), avis);
  verifier("il ne dit plus « remis à zéro »", !avis.includes("remis à zéro"), avis);
  await sleep(2_000);
  await ouvrirCoque(poste, ctx.titulaire);
  await ouvrirChronometre(poste);
  verifier("mis en pause", (await phaseChrono(poste)) === "pause", await phaseChrono(poste));
  await attendreDuree(poste, "le temps conservé", 1);
  await enregistrerChronometre(poste, dossier, 1);
  ok("B12 : jeton refusé, fermeture sans attendre le formulaire ouvert, temps conservé en pause et annoncé");
}

const clesChrono = (poste) => poste.js(`Object.keys(localStorage).filter((c) => c.startsWith("legalos.chronometre.")).length`);

async function essaiB12Compte(poste) {
  const nom = `Secret ${marque}`;
  const dossier = await creerDossier(nom);
  await assurerTaux(poste);
  await demarrerChronometre(poste, dossier);
  await laisserCourir(poste);
  await poste.attendre("file vide", async () => (await poste.file()) === 0, 60_000);
  await demanderDeconnexion(poste);
  await confirmerDeconnexion(poste);

  await poste.js(`localStorage.setItem("legalos.redaction.essai", "reste")`);

  // Tout est envoyé : la base est refaite pour le second compte. Le temps du premier n'y passe pas.
  verifier("second compte accepté", (await poste.connecter({ email: ctx.collab, password: COLLAB.password, nomAppareil: `Autre ${marque}` })) === null);
  await poste.attendreCoque();
  await ouvrirChronometre(poste);
  verifier("le second compte n'a pas de chronomètre", (await phaseChrono(poste)) === "arrete" && (await dureeChrono(poste)) === "0 h", await dureeChrono(poste));
  verifier("témoin : le reste de la page a bien été effacé", (await poste.js(`localStorage.getItem("legalos.redaction.essai")`)) === null);
  verifier("une seule clé, celle du premier compte", (await clesChrono(poste)) === 1, String(await clesChrono(poste)));
  const sien = await creerDossier(`Second ${marque}`);
  await demarrerChronometre(poste, sien);
  await decalerHorloge(poste, 2 * MINUTE_MS);
  await attendreDuree(poste, "temps du second compte", 2);
  await poste.attendre("file vide du second", async () => (await poste.file()) === 0, 60_000);
  await demanderDeconnexion(poste);
  await confirmerDeconnexion(poste);

  verifier("retour du premier compte", (await poste.connecter({ email: ctx.titulaire, password: COLLAB.password, nomAppareil: `Échéances ${marque}` })) === null);
  await poste.attendreCoque();
  await ouvrirChronometre(poste);
  verifier("le premier compte retrouve le sien, en pause", (await phaseChrono(poste)) === "pause", await phaseChrono(poste));
  await attendreDuree(poste, "le sien, inchangé", 1);
  verifier("les deux sont gardés", (await clesChrono(poste)) === 2, String(await clesChrono(poste)));
  await poste.attendre("son dossier", async () => (await poste.texteDe("[data-testid=chrono-dossier]")) !== "", 30_000);
  await surLePoste(poste, "taux_horaires", ctx.taux);
  await enregistrerChronometre(poste, dossier, 1);
  ok("B12 : deux comptes sur le même poste, chacun son temps, retrouvé après l'effacement des dossiers");
}

async function essaiB12Dossier(poste) {
  const perdu = await creerDossier(`Retiré ${marque}`);
  const autre = await creerDossier(`Repris ${marque}`);
  await assurerTaux(poste);
  await surLePoste(poste, "dossiers", autre);
  await demarrerChronometre(poste, perdu);
  await laisserCourir(poste);
  await sqlServeur(`UPDATE dossiers SET restreint = TRUE, visibilite = 'restreint', revision = revision + 1 WHERE id = '${perdu}'`);
  await poste.attendre("le dossier quitte le poste", async () => (await poste.sqlite(`SELECT id FROM dossiers WHERE id = '${perdu}'`)).length === 0, 60_000);
  await poste.attendre("l'écran le dit", async () => (await poste.texteDe(CHRONO)).includes("n'est plus accessible"), 10_000);
  verifier("le temps reste", (await dureeEst(poste, 1)) && (await phaseChrono(poste)) === "en-cours", await dureeChrono(poste));
  await poste.taper("#chrono-dossier-choix-recherche", `Repris ${marque}`);
  await presser(poste.send, "Enter", 13, "\r");
  await poste.attendre("dossier choisi de nouveau", async () => !(await poste.texteDe(CHRONO)).includes("n'est plus accessible"), 5_000);
  await enregistrerChronometre(poste, autre, 1);
  ok("B12 : dossier devenu inaccessible, temps conservé, dossier choisi de nouveau");
}

async function essaiB12Formulaire(poste) {
  const ouvrirFormulaire = async () => {
    await poste.ouvrir("dossiers");
    await poste.clic("[data-testid=dossiers-nouveau]");
    await poste.attendre("formulaire", () => poste.present("#dossier-nom"), 10_000);
  };
  const demanderVerrou = () => poste.ouvrirMenu("menu-compte-verrouiller");

  await ouvrirFormulaire();
  await poste.verrouiller();
  await motDePasseAccepte(poste);
  ok("B12 : formulaire ouvert mais intact, verrou sans question");

  await ouvrirFormulaire();
  const nom = `Saisie en cours ${marque}`;
  await poste.taper("#dossier-nom", nom);
  await demanderVerrou();
  await poste.attendre("confirmation", () => poste.present(`${BOITE}[data-genre=verrouillage]`), 5_000);
  verifier("« Rester » a le curseur", (await poste.js("document.activeElement?.dataset.testid")) === "dialogue-annuler");
  verifier("libellés", (await poste.texteDe("[data-testid=dialogue-annuler]")) === "Rester" && (await poste.texteDe("[data-testid=dialogue-confirmer]")) === "Verrouiller et perdre la saisie");
  await presser(poste.send, "Enter", 13, "\r");
  await poste.attendre("« Rester » ferme la boîte", async () => !(await poste.present(BOITE)), 5_000);
  verifier("la saisie est intacte", (await poste.ecran()) === "local" && (await poste.valeur("dossier-nom")) === nom);
  await demanderDeconnexion(poste);
  verifier("la déconnexion le signale aussi", await poste.present("[data-testid=dialogue-saisie]"));
  await poste.clic("[data-testid=dialogue-annuler]");
  await demanderVerrou();
  await poste.clic("[data-testid=dialogue-confirmer]");
  await poste.attendreEcran(["verrou"], 10_000, "verrou après confirmation");
  await motDePasseAccepte(poste);
  ok("B12 : saisie non enregistrée, verrou confirmé, « Rester » par défaut");

  // Enregistrée, elle n'est plus à perdre, même si le formulaire reste affiché.
  const dossier = await creerDossier(`Saisi ${marque}`);
  const intercalaire = await creerPar(`/dossiers/${dossier}/intercalaires`, { nom: "Notes" }, "intercalaire");
  await surLePoste(poste, "dossiers", dossier);
  await poste.ouvrirDossier(dossier);
  await poste.clic(`[data-testid=intercalaire-perso-${intercalaire}]`, { delaiMs: 15_000 });
  await poste.taper("[data-testid=intercalaire-renommer]", "Annexes");
  await presser(poste.send, "Enter", 13, "\r");
  await poste.attendre("intercalaire renommé", async () => (await poste.sqlite(`SELECT nom FROM intercalaires_personnalises WHERE id = '${intercalaire}'`))[0]?.nom === "Annexes", 10_000);
  await poste.verrouiller();
  await motDePasseAccepte(poste);
  ok("B12 : intercalaire renommé, verrou sans question");
  await ouvrirChronometre(poste);
  await poste.taper("#temps-dossier-recherche", `Saisi ${marque}`, { delaiMs: 15_000 });
  await presser(poste.send, "Enter", 13, "\r");
  await poste.taper("#temps-libelle", `Lecture des pièces ${marque}`);
  await poste.taper("#temps-minutes", "45 min");
  await poste.taper("#temps-taux", "200");
  await poste.clic(".temps-formulaire button[type=submit]");
  await poste.attendre("temps enregistré", async () => (await poste.texteDe("[data-testid=brouillon-hors-ligne]")) === "sans numéro", 10_000);
  await poste.verrouiller();
  await motDePasseAccepte(poste);
  ok("B12 : formulaire enregistré et encore affiché, verrou sans question");

  await poste.ouvrir("journee");
  await poste.clic(ACTIONS, { texte: "Nouveau mail" });
  await redactionOuverte(poste, "La journée");
  await poste.taper("[data-testid=redac-objet]", `Brouillon ${marque}`);
  await poste.verrouiller();
  await motDePasseAccepte(poste);
  ok("B12 : brouillon de mail, déjà gardé, verrou sans question");
}

async function essaiB12Effacement(poste) {
  const dossier = await creerDossier(`Effacé ${marque}`);
  await assurerTaux(poste);
  await demarrerChronometre(poste, dossier);
  await poste.attendre("file vide", async () => (await poste.file()) === 0, 60_000);
  await poste.ouvrirReglages();
  await poste.clic("[data-testid=effacer-poste]");
  await poste.attendre("nombre lu", () => poste.present("[data-testid=dialogue-compte][data-lu=oui]"), 30_000);
  const annonce = await poste.texteDe("[data-testid=dialogue-chronometre]");
  verifier("la perte du temps est annoncée", annonce.includes("chronomètre") && annonce.includes("perdu"), annonce);
  await poste.clic("[data-testid=dialogue-confirmer]");
  await poste.attendreEcran(["login"], 60_000, "pas de connexion après l'effacement");
  await sleep(2_000);
  verifier("plus aucun temps gardé", (await clesChrono(poste)) === 0, String(await clesChrono(poste)));
  await ouvrirCoque(poste, ctx.titulaire);
  await ouvrirChronometre(poste);
  verifier("chronomètre à zéro", (await phaseChrono(poste)) === "arrete", await phaseChrono(poste));
  ok("B12 : effacement des données du poste, temps compris, comme annoncé");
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

/** Écrans à 1240 par 800, jour et nuit, dans `design/captures/<sousDossier>` ; `conclure` échoue sur un bouton recouvert. */
async function atelier(poste, sousDossier) {
  const repertoire = join(session.root, "design", "captures", sousDossier);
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
      const zone = document.querySelector(".dialogue-session") ?? document.querySelector(".panneau-lateral:not([hidden]), [data-testid=diligences-panneau-brouillon]") ?? document.querySelector(".coque-workspace");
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
  const conclure = async () => {
    await poste.send("Emulation.clearDeviceMetricsOverride");
    await poste.js(`(() => { document.documentElement.dataset.theme = "light"; return true; })()`);
    for (const d of new Set(defauts)) console.log(`echeances-commandes: à regarder — ${d}`);
    const recouverts = defauts.filter((d) => d.includes("recouvert"));
    verifier("aucun bouton recouvert", recouverts.length === 0, recouverts.join(" ; "));
    ok(`captures : ${repertoire}`);
  };
  return { capturer, conclure };
}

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

  const { capturer, conclure } = await atelier(poste, "echeances");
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
  await conclure();
}

async function prendreCapturesCommandes(poste) {
  await sqlServeur(`UPDATE utilisateurs SET prenom = 'Jeanne', nom = 'Marchal', qualite = 'avocat', revision = revision + 1 WHERE email = ${lit(ctx.titulaire)}`);
  const dossier = await creerDossier("SCI Les Tilleuls c/ Banque Rhodanienne");
  const succession = await creerDossier("Succession Moreau", "lilas");
  const sci = await creerContact("SCI Les Tilleuls", ["gerance@tilleuls.example.com", "comptabilite@tilleuls.example.com"]);
  const banque = await creerContact("Banque Rhodanienne", ["contentieux@banque.example.com"]);
  const confrere = await creerContact("Garnier", ["l.garnier@avocats.example.com"], { nature: "physique", civilite: "Monsieur", prenoms: "Lucas" });
  const muette = await creerContact("Moreau", [], { nature: "physique", civilite: "Madame", prenoms: "Claire" });
  await relier(dossier, sci, "client");
  await relier(dossier, confrere, "avocat", await relier(dossier, banque, "adversaire"));
  await relier(succession, muette, "client");
  const bail = await creerDocument(dossier, "Bail commercial du 14 mars 2024.pdf");
  await creerDocument(dossier, "État des lieux de sortie.pdf");
  const mail = await creerMail("Proposition de protocole d'accord", { dossier });
  await creerMail("Convocation à l'audience de conciliation", { suggestion: dossier });
  await creerFacture(dossier, "Provision sur honoraires");
  await creerDiligence(dossier, "Conférence avec le gérant");
  await creerDiligence(dossier, "Projet de conclusions en réplique");
  const intercalaire = await creerPar(`/dossiers/${dossier}/intercalaires`, { nom: "Négociation" }, "intercalaire");
  await creerPar(`/intercalaires/${intercalaire}/elements`, { type_element: "mail", element_id: mail }, "rattachement");
  const lien = await creerPar(`/intercalaires/${intercalaire}/elements`, { type_element: "piece", element_id: bail }, "rattachement");
  await sqlServeur(`UPDATE documents SET supprime_le = now(), revision = revision + 1 WHERE id = '${bail}'`);
  await surLePoste(poste, "intercalaire_elements", lien);
  const { capturer, conclure } = await atelier(poste, "commandes");

  await poste.ouvrir("journee");
  await poste.clic(ACTIONS, { texte: "Nouveau mail" });
  await redactionOuverte(poste, "La journée");
  await capturer("mail-vierge");
  await poste.ouvrirDossier(dossier);
  await poste.attendre("compteurs", async () => (await compteursAffiches(poste)).factures === "1", 15_000);
  await capturer("dossier");
  await poste.clic(ACTIONS, { texte: "Nouveau mail" });
  await redactionOuverte(poste, "dossier");
  await poste.attendre("propositions", async () => (await propositions(poste)).length === 2, 10_000);
  await capturer("mail-depuis-dossier");
  await poste.ouvrirDossier(dossier);
  await poste.clic(ACTIONS, { texte: "Facturer" });
  await poste.attendre("préparation", () => poste.present("[data-testid=diligences-panneau-brouillon]"), 10_000);
  await capturer("dossier-facturer");
  await poste.clic("[data-testid=diligences-panneau-annuler]");
  await poste.clic(`[data-testid=intercalaire-perso-${intercalaire}]`);
  await poste.attendre("éléments", async () => (await poste.texteDe("[data-testid=intercalaire-elements]")).includes("Élément supprimé"), 60_000);
  await capturer("intercalaire");
  await poste.clic("[data-testid=intercalaire-ajouter-element]");
  await poste.attendre("choix", () => poste.present("[data-testid=choix-element]"), 10_000);
  await capturer("intercalaire-ajouter");
  await poste.clic(".panneau-lateral:not([hidden]) [data-fermer]");
  await poste.ouvrirDossier(succession);
  await poste.clic(ACTIONS, { texte: "Facturer" });
  await poste.attendre("rien à facturer", () => poste.present("[data-testid=diligences-message]"), 10_000);
  await capturer("dossier-rien-a-facturer");
  await ouvrirIntercalaire(poste, "chrono");
  await capturer("dossier-vide");
  await ouvrirContact(poste, muette, "Moreau");
  await capturer("contact-sans-adresse");
  await poste.clic("[data-testid=contacts-ajouter-dossier]");
  await poste.taper("#contacts-dossier-recherche", "tilleuls");
  await presser(poste.send, "Enter", 13, "\r");
  await poste.choisirOption("contacts-dossier-qualite", await qualite("caution"));
  await poste.clic("[data-testid=contacts-dossier-ajouter]");
  await poste.attendre("ajout", () => poste.present("[data-testid=contacts-dossier-message]"), 5_000);
  await capturer("contact-ajouter-dossier");
  await poste.clic(".panneau-lateral:not([hidden]) [data-fermer]");
  await poste.clic(".fiche-generale .sec-t button", { texte: "Modifier" });
  await capturer("contact-modifier");
  await poste.clic(".panneau-lateral:not([hidden]) [data-fermer]");
  await ouvrirContact(poste, sci, "SCI Les Tilleuls");
  await repondre(poste, "DELETE", `/contacts/${sci}`, 401, async () => {
    await poste.clic("[data-testid=contacts-archiver], [data-testid=contacts-supprimer]");
    await poste.attendre("échec dit", async () => (await poste.texteAffiche()).includes("La session a expiré"), 10_000);
  });
  await capturer("contact-echec");
  await poste.clic("[data-testid=contacts-ecrire]");
  await redactionOuverte(poste, "contact");
  await capturer("mail-depuis-contact");
  await poste.ouvrir("dossiers");
  await poste.clic("[data-testid=dossiers-nouveau]");
  await capturer("nouveau-dossier");
  await ouvrirTemps(poste);
  await poste.clic("[data-testid=temps-volet] button", { texte: "Voir ce qui reste à facturer" });
  await poste.attendre("À facturer", () => poste.present("[data-testid=facturation-af-ligne]"), 10_000);
  await capturer("facturation-a-facturer");

  await assurerTaux(poste);
  await demarrerChronometre(poste, dossier);
  await decalerHorloge(poste, 34 * MINUTE_MS);
  await poste.attendre("interruption", () => poste.present(QUESTION), 5_000);
  await capturer("temps-interruption");
  await poste.ouvrir("journee");
  await capturer("journee-interruption");
  await demanderDeconnexion(poste);
  await capturer("deconnexion-temps-garde");
  await poste.clic("[data-testid=dialogue-temps-enregistrer]");
  await capturer("deconnexion-temps-enregistre");
  await poste.clic(`${BOITE} [data-testid=chrono-compter]`);
  await poste.clic("[data-testid=dialogue-annuler]");
  await ouvrirChronometre(poste);
  await poste.clic("[data-testid=chrono-arreter]");
  await sqlServeur(`UPDATE dossiers SET restreint = TRUE, visibilite = 'restreint', revision = revision + 1 WHERE id = '${dossier}'`);
  await poste.attendre("dossier perdu", async () => (await poste.texteDe(CHRONO)).includes("n'est plus accessible"), 60_000);
  await capturer("temps-dossier-inaccessible");
  await poste.ouvrirReglages();
  await poste.clic("[data-testid=reglages-section-cabinet]");
  await poste.taper("#cabinet-nom", "Cabinet Marchal et associés");
  await poste.ouvrirMenu("menu-compte-verrouiller");
  await poste.attendre("confirmation du verrou", () => poste.present(BOITE), 5_000);
  await capturer("verrou-saisie");
  await poste.clic("[data-testid=dialogue-annuler]");
  await poste.clic("[data-testid=effacer-poste]");
  await poste.attendre("nombre lu", () => poste.present("[data-testid=dialogue-compte][data-lu=oui]"), 30_000);
  await capturer("effacement-temps");
  await poste.clic("[data-testid=dialogue-annuler]");
  await conclure();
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
  ["b1", "premier", essaiB1],
  ["b2", "premier", essaiB2],
  ["b3", "premier", essaiB3],
  ["b4", "premier", essaiB4],
  ["b5", "premier", essaiB5],
  ["b6", "premier", essaiB6],
  ["b7", "premier", essaiB7],
  ["b8", "premier", essaiB8],
  ["b9", "premier", essaiB9],
  ["b10", "premier", essaiB10],
  ["b11", "premier", essaiB11],
  ["b12-veille", "premier", essaiB12Veille],
  ["b12-verrou", "premier", essaiB12Verrou],
  ["b12-relance", "premier", essaiB12Relance],
  ["b12-deconnexion", "premier", essaiB12Deconnexion],
  ["b12-force", "premier", essaiB12Force],
  ["b12-dossier", "premier", essaiB12Dossier],
  ["b12-formulaire", "premier", essaiB12Formulaire],
  ["b12-compte", "premier", essaiB12Compte],
  ["b12-effacement", "premier", essaiB12Effacement],
  ...(captures ? [["captures-commandes", "premier", prendreCapturesCommandes]] : []),
];

async function main() {
  const inconnus = (choix ?? []).filter((nom) => !GROUPES.some(([g]) => g === nom));
  if (inconnus.length > 0) throw new Error(`essais inconnus : ${inconnus.join(", ")}`);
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
  await retirerBoitesDuCabinet(sqlServeur, ctx.cabinet).catch((err) => {
    console.error(`echeances-commandes: boîtes de la recette non retirées : ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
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
