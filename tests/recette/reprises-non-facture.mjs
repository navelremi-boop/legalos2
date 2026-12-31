#!/usr/bin/env node
/**
 * Reprises, point 1 (PLAN) : une seule fonction calcule le non facturé pour La journée, Dossiers, Temps, À facturer et
 * le Tableau de bord ; même total partout, égal à une valeur calculée à la main. Rentabilité = facturé HT ÷ valeur de
 * tout le temps passé, sur trois dossiers calculés à la main dont un entièrement facturé, et un quatrième annulé par un
 * avoir total. La validation depuis le formulaire et le temps d'un mail sont joués par s9-poste-tauri et j11-redaction.
 *
 * Prérequis : pile legalos-demo (Caddy 8188). Source et unitaires, puis API et app Tauri.
 * LEGALOS_SKIP_TAURI=1 : saute le poste (ne vaut pas recette).
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cliquer as cliquerDans } from "./lib/cliquer.mjs";
import { creerSession, sleep } from "./lib/poste-session.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const instance = process.env.LEGALOS_INSTANCE_URL ?? "http://127.0.0.1:8188";
process.env.LEGALOS_INSTANCE_URL = instance;
const api = `${instance.replace(/\/$/, "")}/api`;

function fail(message) {
  // Lève sans arrêter Node : l'application lancée est toujours arrêtée.
  console.error(`reprises-non-facture: FAIL — ${message}`);
  throw new Error(message);
}
const ok = (etape) => console.log(`reprises-non-facture: ${etape}`);

// ---------- source : une seule définition ----------

const source = (chemin) => readFileSync(join(root, "apps/poste/src", chemin), "utf8");
for (const fichier of [
  "screens/Journee.tsx",
  "screens/Dossiers.tsx",
  "screens/EcranTemps.tsx",
  "facturation/lireAFacturer.ts",
  "facturation/lireTableauDeBord.ts",
]) {
  if (/FROM\s+temps_saisis/u.test(source(fichier))) fail(`${fichier} lit encore temps_saisis`);
}
for (const fichier of [
  "screens/Journee.tsx",
  "screens/Dossiers.tsx",
  "facturation/listeTemps.ts",
  "facturation/aFacturer.ts",
  "facturation/tableauDeBord.ts",
]) {
  if (!source(fichier).includes("calculerNonFacture")) fail(`${fichier} n'appelle pas la fonction unique`);
}
ok("source : les cinq écrans passent par nonFacture.ts, aucun ne lit temps_saisis");

const unitaires = spawnSync(
  process.execPath,
  [
    "--import",
    "./tests/recette/lib/enregistrer-alias.mjs",
    "--test",
    "apps/poste/src/facturation/nonFacture.test.ts",
    "apps/poste/src/facturation/aFacturer.test.ts",
    "apps/poste/src/facturation/tableauDeBord.test.ts",
    "apps/poste/src/messagerie/tempsMail.test.ts",
  ],
  { cwd: root, encoding: "utf8" },
);
if (unitaires.status !== 0) fail(`unitaires : ${(unitaires.stdout || unitaires.stderr).slice(-800)}`);
ok("unitaires : trois dossiers calculés à la main, temps d'un mail porté au registre");

if (process.env.LEGALOS_SKIP_TAURI === "1") {
  ok("source et unitaires seuls (SKIP_TAURI) : la recette n'est pas jouée en entier");
  process.exit(0);
}

// ---------- API : trois dossiers ----------

const { demoAccessToken, demoEmail, demoPassword, totpSecretB32 } = await import("./lib/demo-auth.mjs");

function sqlDemo(requete) {
  const r = spawnSync(
    "docker",
    ["compose", "-p", "legalos-demo", "--env-file", ".env.demo", "-f", "instance/docker-compose.yml",
      "exec", "-T", "postgres", "psql", "-U", "legalos", "-d", "legalos", "-tAc", requete],
    { cwd: root, encoding: "utf8" },
  );
  if (r.status !== 0) fail(`psql : ${(r.stderr || r.stdout).slice(0, 300)}`);
  return r.stdout.trim();
}

const jeton = await demoAccessToken(api, `rnf-${randomUUID().slice(0, 8)}`);
const suffixe = randomUUID().slice(0, 8);

async function poster(chemin, corps, attendus = [200, 201]) {
  const reponse = await fetch(`${api}${chemin}`, {
    method: "POST",
    headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
    body: corps === undefined ? undefined : JSON.stringify(corps),
    signal: AbortSignal.timeout(60_000),
  });
  const texte = await reponse.text();
  if (!attendus.includes(reponse.status)) fail(`POST ${chemin} → ${reponse.status} ${texte.slice(0, 300)}`);
  return texte ? JSON.parse(texte) : null;
}

const TAUX = 25_000;
const noms = { a: `NonFacture A ${suffixe}`, b: `NonFacture B ${suffixe}`, c: `NonFacture C ${suffixe}`, d: `NonFacture D ${suffixe}` };
const ids = { a: randomUUID(), b: randomUUID(), c: randomUUID(), d: randomUUID() };

async function creerDonnees() {
  const types = Object.fromEntries(
    ["temps_passe", "copies"].map((code) => [
      code,
      sqlDemo(`SELECT id FROM types_diligence WHERE code = '${code}' AND actif AND cabinet_id = (SELECT cabinet_id FROM utilisateurs WHERE email = '${demoEmail}')`),
    ]),
  );
  for (const cle of ["a", "b", "c", "d"]) {
    await poster("/dossiers", {
      id: ids[cle],
      nom: noms[cle],
      chemise: "kraft",
      juridiction: "TJ Paris",
      numero_rg: `RNF-${ids[cle].slice(0, 8)}`,
      type_dossier: "contentieux",
      etape: "instruction",
      restreint: false,
      idempotence_cle: `rnf-d-${ids[cle]}`,
    });
  }
  const contact = randomUUID();
  await poster("/contacts", {
    id: contact,
    idempotence_cle: `rnf-c-${contact}`,
    nature: "morale",
    nom: `Client NonFacture ${suffixe}`,
    siren: "532418902",
    numero_tva: "FR10532418902",
    type_client: "professionnel",
  });
  const adresse = randomUUID();
  await poster(`/contacts/${contact}/coordonnees`, {
    id: adresse,
    idempotence_cle: `${adresse}:coordonnee`,
    genre: "adresse",
    usage: "siege",
    valeur: "1 rue fictive\n75001 Paris",
    principale: true,
  });
  for (const cle of ["a", "b", "d"]) {
    const qualite = sqlDemo(
      `SELECT id FROM qualites WHERE code = 'client' AND cabinet_id = (SELECT cabinet_id FROM dossiers WHERE id = '${ids[cle]}')`,
    );
    const intervenant = randomUUID();
    await poster(`/dossiers/${ids[cle]}/intervenants`, {
      id: intervenant,
      idempotence_cle: `${intervenant}:intervenant`,
      contact_id: contact,
      qualite_id: qualite,
    });
  }

  const diligence = async (cle, type, quantite, prix, extras = {}) => {
    const id = randomUUID();
    await poster("/diligences", {
      id,
      dossier_id: ids[cle],
      date_diligence: "2026-12-01",
      type_id: types[type],
      quantite_milli: quantite,
      prix_unitaire_centimes: prix,
      description: "Diligence fictive",
      idempotence_cle: `rnf-t-${id}`,
      ...extras,
    });
    return id;
  };
  const brouillon = async (cle, diligenceIds) => {
    const id = randomUUID();
    await poster("/diligences/preparer-facture", {
      id,
      dossier_id: ids[cle],
      diligence_ids: diligenceIds,
      idempotence_cle: `rnf-p-${id}`,
    });
    return id;
  };

  // A : 1 h libre et 30 min facturées. B : 2 h, entièrement facturé.
  await diligence("a", "temps_passe", 60_000, TAUX);
  const factureeA = await diligence("a", "temps_passe", 30_000, TAUX);
  const factureeB = await diligence("b", "temps_passe", 120_000, TAUX);
  await poster(`/factures/${await brouillon("a", [factureeA])}/valider`);
  await poster(`/factures/${await brouillon("b", [factureeB])}/valider`);
  // C : 1 h 30 libre, 30 min non facturables, 1 h réservée par un brouillon, 80,00 € de copies.
  await diligence("c", "temps_passe", 90_000, TAUX);
  await diligence("c", "temps_passe", 30_000, TAUX, { facturable: false });
  const reservee = await diligence("c", "temps_passe", 60_000, TAUX);
  await diligence("c", "copies", 1_000, 8_000);
  await brouillon("c", [reservee]);
  // D : 2 h facturées, puis avoir total : le temps est de nouveau à facturer, plus rien n'est facturé.
  const factureD = await brouillon("d", [await diligence("d", "temps_passe", 120_000, TAUX)]);
  await poster(`/factures/${factureD}/valider`);
  await poster(`/factures/${factureD}/avoir`, { id: randomUUID() });
}

/** Calculé à la main : A 1 h et 250,00 € ; B rien ; C 1 h 30 et 455,00 € ; D 2 h et 500,00 €. */
const AJOUT = { minutes: 270, centimes: 120_500 };

// ---------- poste : les cinq écrans ----------

const session = creerSession("reprises-non-facture");
const posteId = "repnonfact";
session.resetPostes([posteId]);
const { child, page } = await session.ouvrirPoste(posteId, "9391", {
  email: demoEmail,
  password: demoPassword,
  secret: totpSecretB32,
  nomAppareil: `Non facture ${session.marque}`,
});
const evaluer = (expression) => session.evaluate(page.send, expression);

const propre = (texte) => String(texte ?? "").replace(/\s+/gu, " ");
function minutesDe(texte) {
  const m = /(\d[\d ]*?) h(?: (\d{1,2}))?(?!\d)/u.exec(propre(texte));
  return m ? Number(m[1].replaceAll(" ", "")) * 60 + Number(m[2] ?? 0) : null;
}
function centimesDe(texte) {
  const m = /(\d[\d ]*),(\d{2}) €/u.exec(propre(texte));
  return m ? Number(m[1].replaceAll(" ", "")) * 100 + Number(m[2]) : null;
}
const texteDe = (selecteur) =>
  evaluer(`document.querySelector(${JSON.stringify(selecteur)})?.textContent ?? null`);
const cliquer = (selecteur, options) => cliquerDans(page.send, selecteur, options);

async function attendre(nom, lire, delaiMs = 90_000) {
  const debut = Date.now();
  let vu;
  while (Date.now() - debut < delaiMs) {
    vu = await lire();
    if (vu === true) return;
    await sleep(500);
  }
  fail(`${nom} : ${JSON.stringify(vu)}`);
}

/** Référence indépendante de l'application : la même somme, écrite ici en SQL sur la base du poste. */
async function reference() {
  const lignes = await evaluer(
    `window.__legalosRecette.lireSqlite("SELECT COALESCE(SUM(CASE WHEN t.code = 'temps_passe' THEN d.quantite_milli ELSE 0 END), 0) / 1000 AS minutes, COALESCE(SUM(d.montant_ht_centimes), 0) AS centimes FROM diligences d LEFT JOIN types_diligence t ON t.id = d.type_id WHERE d.etat = 'libre' AND d.facturable = 1")`,
  );
  return { minutes: Number(lignes[0].minutes), centimes: Number(lignes[0].centimes) };
}

async function allerJournee() {
  await cliquer("[data-testid=nav-journee]");
  await attendre("La journée", async () => (await texteDe("[data-testid=journee-non-facture]")) !== null);
}

async function verifierTotaux(etape, attendu) {
  const egal = (vu) => vu.minutes === attendu.minutes && vu.centimes === attendu.centimes;

  await allerJournee();
  await attendre(`${etape} : La journée, attendu ${JSON.stringify(attendu)}`, async () => {
    const texte = await texteDe("[data-testid=journee-non-facture] span");
    const vu = { minutes: minutesDe(texte), centimes: centimesDe(texte) };
    return egal(vu) || vu;
  });

  await cliquer("[data-testid=ecran-journee] button", { texte: "Ouvrir le temps" });
  await attendre(`${etape} : Temps, attendu ${JSON.stringify(attendu)}`, async () => {
    // Le montant est lu dans son propre paragraphe : collé à la durée, « 45 » et « 8 047,40 » feraient 458 047,40.
    const texte = await texteDe(".temps-volet__total + p");
    const vu = { minutes: minutesDe(await texteDe(".temps-volet__total")), centimes: centimesDe(texte) };
    return egal(vu) || vu;
  });

  await cliquer("[data-testid=nav-facturation]");
  await attendre(`${etape} : Tableau de bord, attendu ${JSON.stringify(attendu)}`, async () => {
    const texte = await texteDe("[data-testid=facturation-kpi-diligences]");
    const vu = {
      minutes: minutesDe(await texteDe("[data-testid=facturation-kpi-diligences] .facturation-kpi-v")),
      centimes: centimesDe(texte),
    };
    return egal(vu) || vu;
  });

  await cliquer("[data-testid=facturation-voir-a-facturer]");
  await attendre(`${etape} : À facturer, attendu ${JSON.stringify(attendu)}`, async () => {
    const vu = centimesDe(await texteDe("[data-testid=facturation-af-totaux] > div:nth-child(2) b"));
    return vu === attendu.centimes || vu;
  });
}

try {
  await attendre("menu", async () => Boolean(await texteDe("[data-testid=menu-compte]")));
  // La synchro initiale est finie quand la référence ne bouge plus.
  let depart = await reference();
  for (let stable = 0; stable < 4; ) {
    await sleep(2_000);
    const suivante = await reference();
    stable = suivante.centimes === depart.centimes && suivante.minutes === depart.minutes ? stable + 1 : 0;
    depart = suivante;
  }
  await verifierTotaux("avant", depart);
  ok(`avant : même total sur La journée, Temps, À facturer et le Tableau de bord (${depart.minutes} min, ${depart.centimes} centimes)`);

  await creerDonnees();
  const liste = Object.values(ids).map((id) => `'${id}'`).join(",");
  await attendre("synchro des quatre dossiers", async () => {
    const [vu] = await evaluer(
      `window.__legalosRecette.lireSqlite("SELECT COUNT(*) AS n, COALESCE(SUM(etat = 'facturee'), 0) AS f, COALESCE(SUM(etat = 'reservee'), 0) AS r, (SELECT COUNT(*) FROM factures WHERE statut = 'validee' AND dossier_id IN (${liste.replaceAll("'", "\\'")})) AS v FROM diligences WHERE dossier_id IN (${liste.replaceAll("'", "\\'")})")`,
    );
    return (vu.n === 8 && vu.f === 2 && vu.r === 1 && vu.v === 4) || vu;
  });

  const apres = { minutes: depart.minutes + AJOUT.minutes, centimes: depart.centimes + AJOUT.centimes };
  const sql = await reference();
  if (sql.minutes !== apres.minutes || sql.centimes !== apres.centimes) {
    fail(`référence SQL ${JSON.stringify(sql)}, calcul à la main ${JSON.stringify(apres)}`);
  }
  await verifierTotaux("après", apres);
  ok(`après : ces quatre écrans affichent le départ + 4 h 30 et 1 205,00 € calculés à la main`);

  // À facturer, par dossier : A 250,00 €, C 455,00 €, B absent.
  const lignes = await evaluer(
    `[...document.querySelectorAll("[data-testid=facturation-af-ligne]")].map((li) => li.textContent)`,
  );
  const ligneDe = (nom) => lignes.find((texte) => texte.includes(nom));
  if (centimesDe(ligneDe(noms.a)) !== 25_000) fail(`À facturer A : ${propre(ligneDe(noms.a))}`);
  if (centimesDe(ligneDe(noms.c)) !== 45_500) fail(`À facturer C : ${propre(ligneDe(noms.c))}`);
  if (ligneDe(noms.b) !== undefined) fail("B, entièrement facturé, est dans « À facturer »");

  // Tableau de bord, rentabilité : facturé HT ÷ valeur de tout le temps passé.
  await cliquer("[data-testid=nav-journee]");
  await cliquer("[data-testid=nav-facturation]");
  const rentabilite = {
    a: "125,00 € / 375,00 € (33 %)",
    b: "500,00 € / 500,00 € (100 %)",
    c: "0,00 € / 750,00 € (0 %)",
    d: "0,00 € / 500,00 € (0 %)",
  };
  for (const [cle, attendu] of Object.entries(rentabilite)) {
    await attendre(`rentabilité ${cle}`, async () => {
      const texte = await evaluer(
        `[...document.querySelectorAll("[data-testid=facturation-rent-dossiers] li")].map((li) => li.textContent).find((t) => t.includes(${JSON.stringify(noms[cle])})) ?? null`,
      );
      return propre(texte).includes(attendu) || propre(texte);
    });
  }
  ok("rentabilité : 33 %, 100 % (entièrement facturé) et 0 % (brouillon non compté ; facture annulée par un avoir)");

  // Dossiers : le volet du dossier survolé.
  await cliquer("[data-testid=nav-dossiers]");
  const volet = {
    a: "1 h non facturées, 125,00 € facturés",
    b: "0 h non facturées, 500,00 € facturés",
    c: "1 h 30 non facturées, 0,00 € facturés",
    d: "2 h non facturées, 0,00 € facturés",
  };
  for (const [cle, attendu] of Object.entries(volet)) {
    await attendre(`Dossiers ${cle}`, async () => {
      const centre = await evaluer(`(() => {
        const champ = document.querySelector("[data-testid=dossiers-recherche]");
        if (!champ) return null;
        if (champ.value !== ${JSON.stringify(noms[cle])}) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(champ, ${JSON.stringify(noms[cle])});
          champ.dispatchEvent(new Event("input", { bubbles: true }));
          return null;
        }
        const r = document.querySelector('[data-testid=liste-dossier][data-dossier-id="${ids[cle]}"]')?.getBoundingClientRect();
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      })()`);
      if (!centre) return "dossier absent de la liste";
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...centre });
      await sleep(300);
      const texte = propre(await texteDe("[data-testid=dossier-temps]"));
      return texte.includes(attendu) || texte;
    });
  }
  ok("Dossiers : temps non facturé et facturé de chacun des quatre dossiers");
} finally {
  page.ws.close();
  await session.stopApp(child);
  session.fermer();
}
console.log("reprises-non-facture: OK");
