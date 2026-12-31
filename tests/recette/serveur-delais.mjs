#!/usr/bin/env node
/**
 * Serveur, corrections, point F : les paramètres d'un délai calculé sont enregistrés, synchronisés et relus.
 *
 * 1. API et Postgres réels : paramètres rangés et rendus, rejeu, modification, refus d'un calcul incomplet.
 * 2. Application : des délais calculés à l'écran, puis, après redémarrage, « Voir le calcul » et « Recalculer » au
 *    01/12/2026 pour un délai d'un mois : métropole 04/01/2027, outre-mer 01/02/2027, étranger 01/03/2027. La jauge, La
 *    journée, Dossiers, le titre et le rappel suivent. Une échéance sans paramètres le dit et ne se recalcule pas.
 * 3. Second poste, autre compte : mêmes paramètres, même recalcul.
 *
 * Usage : node tests/recette/serveur-delais.mjs [--build] [--api | --poste]
 * `--api`, `--poste` : une seule partie (sortie 3 : ne vaut pas preuve). Données fictives ; n'écrit aucun secret.
 */
import { randomUUID } from "node:crypto";
import { demoEmail, demoPassword } from "./lib/demo-auth.mjs";
import { empreintePosteDeveloppement } from "./lib/effacer-poste.mjs";
import { creerPosteEssai, norme } from "./lib/poste-essai.mjs";
import { creerSession, sqlServeur } from "./lib/poste-session.mjs";

const ETIQUETTE = "serveur-delais";
const session = creerSession(ETIQUETTE);
const { ok, marque, apiJson } = session;
const partie = ["--api", "--poste"].find((option) => process.argv.includes(option)) ?? null;
const JAUGE = "[data-testid=jauge-echeance]";
const DEPART = "2026-12-01";
const PARAMETRES = [
  "type_delai_calcul",
  "regime_distance_calcul",
  "siege_calcul",
  "departement_siege_calcul",
  "lieu_partie_calcul",
  "departement_partie_calcul",
  "role_partie_calcul",
  "date_expedition_calcul",
  "date_remise_calcul",
];

/** Appel (un mois) calculé d'abord au 2 novembre, puis recalculé au 1er décembre. Dates attendues écrites à la main. */
const CAS = [
  {
    nom: "Métropole",
    champs: { lieu: "metropole" },
    avant: "2026-12-02",
    apres: "2027-01-04",
    titre: "Échéance du lundi 4 janvier",
    court: "4 janv.",
    augmentation: 0,
    parametres: ["appel-538", "oui", "metropole", null, "metropole", null, null, null, null],
    textes: ["France métropolitaine", "Métropole", "aucune augmentation"],
  },
  {
    nom: "Outre-mer",
    champs: { lieu: "outre-mer", departement: "976" },
    avant: "2027-01-04",
    apres: "2027-02-01",
    titre: "Échéance du lundi 1er février",
    court: "1er févr.",
    augmentation: 1,
    parametres: ["appel-538", "oui", "metropole", null, "outre-mer", "976", null, null, null],
    textes: ["France métropolitaine", "Outre-mer, 976", "un mois de plus (art. 643)"],
  },
  {
    nom: "Étranger",
    champs: { lieu: "etranger", role: "destinataire", expedition: "2026-10-20", remise: "2026-11-02", acte: "2026-10-20" },
    avant: "2027-02-02",
    apres: "2027-03-01",
    titre: "Échéance du lundi 1er mars",
    court: "1er mars",
    augmentation: 2,
    parametres: ["appel-538", "oui", "metropole", null, "etranger", null, "destinataire", "2026-10-20", "2026-11-02"],
    apresParametres: { date_remise_calcul: DEPART },
    textes: ["Étranger", "date de remise", "20 octobre 2026", "deux mois de plus (art. 643)"],
  },
  {
    nom: "Guadeloupe et Martinique",
    champs: { siege: "collectivite-644", departementSiege: "971", lieu: "outre-mer", departement: "972" },
    avant: "2027-01-04",
    apres: "2027-02-01",
    titre: "Échéance du lundi 1er février",
    court: "1er févr.",
    augmentation: 1,
    parametres: ["appel-538", "oui", "collectivite-644", "971", "outre-mer", "972", null, null, null],
    textes: ["Collectivité (art. 644), département 971", "Outre-mer, 972", "un mois de plus (art. 644)"],
  },
];

const ctx = { cabinet: randomUUID(), jeton: "", postes: [] };
const email = (role) => `${role}-${marque}@cabinet-fictif.example`;

function verifier(description, condition, detail) {
  if (!condition) session.fail(detail === undefined ? description : `${description} — ${detail}`);
}
const memes = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const parametresDe = (ligne) => PARAMETRES.map((champ) => ligne?.[champ] ?? null);
const ligneServeur = async (id) => JSON.parse((await sqlServeur(`SELECT to_jsonb(a) FROM agenda_elements a WHERE id = '${id}'`)) || "null");
/** Toutes ces échéances sont en heure d'hiver, à 9 h. */
const instant = (jour) => `${jour}T08:00:00.000Z`;

async function monterCabinet() {
  await sqlServeur(
    `WITH c AS (INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ('${ctx.cabinet}', 'delais-${marque}', 'Cabinet Marchal', FALSE) RETURNING id)
     INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, role)
     SELECT v.id::uuid, c.id, v.email, u.password_hash, v.role
     FROM c, utilisateurs u,
          (VALUES ('${randomUUID()}', '${email("titulaire")}', 'administrateur'), ('${randomUUID()}', '${email("associe")}', 'collaborateur')) AS v (id, email, role)
     WHERE u.email = '${demoEmail}'`,
  );
  await sqlServeur(`INSERT INTO cabinet_referentiel_prefs (cabinet_id, maj_le) VALUES ('${ctx.cabinet}', '2999-01-01')`);
}

/** Le jeton expire au bout de 15 minutes : chaque partie en demande un neuf. */
async function rafraichirJeton() {
  const r = await apiJson("", "POST", "/auth/connexion", { email: email("titulaire"), password: demoPassword, nom_appareil: `Recette délais ${marque}` });
  verifier("jeton de la recette", r.status === 200 && typeof r.json?.access_token === "string", String(r.status));
  ctx.jeton = r.json.access_token;
}

async function creerDossier(nom) {
  const id = randomUUID();
  const r = await apiJson(ctx.jeton, "POST", "/dossiers", {
    id,
    idempotence_cle: `delais-dossier-${id}`,
    nom,
    chemise: "kraft",
    juridiction: "Tribunal judiciaire de Lyon",
    numero_rg: `26/${marque.slice(-5)}`,
    restreint: false,
  });
  verifier(`création du dossier ${nom}`, r.status === 200, `${String(r.status)} ${r.texte.slice(0, 160)}`);
  return id;
}

const envoyer = (dossier, id, champs) =>
  apiJson(ctx.jeton, "POST", `/dossiers/${dossier}/agenda`, {
    id,
    idempotence_cle: `delais-${id}`,
    type_element: "echeance",
    titre: `Appel ${marque}`,
    origine_calcul: DEPART,
    jours_calcul: 0,
    mois_calcul: 1,
    annees_calcul: 0,
    ...champs,
  });

// ——— 1. API ———

async function eprouverApi() {
  const dossier = await creerDossier(`Délais par l'API ${marque}`);
  for (const cas of CAS) {
    const id = randomUUID();
    const corps = { debut: instant(cas.apres), augmentation_mois: cas.augmentation, ...Object.fromEntries(PARAMETRES.map((champ, i) => [champ, cas.parametres[i]])) };
    for (const fois of ["création", "rejeu"]) {
      const r = await envoyer(dossier, id, corps);
      verifier(`${cas.nom}, ${fois} : paramètres rendus`, r.status === 200 && memes(parametresDe(r.json), cas.parametres), `${String(r.status)} ${r.texte.slice(0, 300)}`);
    }
    verifier(`${cas.nom} : paramètres en base`, memes(parametresDe(await ligneServeur(id)), cas.parametres));
    const patch = { base_revision: 1, idempotence_cle: `delais-patch-${id}`, origine_calcul: "2026-12-15", date_remise_calcul: "2026-12-15", augmentation_mois: 2 };
    const r = await apiJson(ctx.jeton, "PATCH", `/agenda/${id}`, patch);
    const relue = await ligneServeur(id);
    verifier(
      `${cas.nom} : modification`,
      r.status === 200 && relue.origine_calcul === "2026-12-15" && relue.date_remise_calcul === "2026-12-15" && relue.augmentation_mois === 2 && relue.lieu_partie_calcul === cas.champs.lieu,
      r.texte.slice(0, 200),
    );
  }
  const complet = { debut: instant("2027-02-01"), type_delai_calcul: "appel-538", regime_distance_calcul: "oui", siege_calcul: "metropole", lieu_partie_calcul: "outre-mer" };
  for (const ecart of [{ siege_calcul: null }, { lieu_partie_calcul: null }, { regime_distance_calcul: null }, { lieu_partie_calcul: "lune" }, { origine_calcul: null }, { mois_calcul: 0 }, { date_remise_calcul: "01/12/2026" }]) {
    const id = randomUUID();
    const r = await envoyer(dossier, id, { ...complet, ...ecart });
    verifier(`calcul refusé : ${JSON.stringify(ecart)}`, r.status === 400 && (await ligneServeur(id)) === null, String(r.status));
  }
  const ancien = randomUUID();
  const r = await envoyer(dossier, ancien, { debut: instant("2027-02-01") });
  verifier("un poste non mis à jour envoie sans paramètres : aucun n'est supposé", r.status === 200 && parametresDe(await ligneServeur(ancien)).every((v) => v === null));
  ok("API : paramètres du calcul enregistrés, rendus et modifiés ; calcul incomplet refusé ; rien de supposé sans eux");
}

// ——— 2. Application ———

function nouveauPoste(prefixe, port) {
  const poste = creerPosteEssai(session, { id: `${prefixe}${marque}`, port, instance: session.instanceUrl });
  poste.remettreAZero();
  ctx.postes.push(poste);
  return Object.assign(poste, {
    ligne: async (id) => (await poste.sqlite(`SELECT * FROM agenda_elements WHERE id = '${id}'`))[0] ?? null,
    async ouvrir(ecran) {
      await poste.clic(`[data-testid=nav-${ecran}]`);
      await poste.attendre(`écran ${ecran}`, () => poste.present(`[data-testid=ecran-${ecran}]`), 15_000);
    },
    async ouvrirDossier(id) {
      await poste.ouvrir("dossiers");
      await poste.clic(`[data-testid=liste-dossier][data-dossier-id="${id}"]`, { delaiMs: 60_000 });
      await poste.attendre("dossier ouvert", () => poste.present(`[data-testid=ecran-dossier][data-dossier-id="${id}"]`), 20_000);
    },
    async ouvrirFiche(id) {
      await poste.attendre("échéance sur le poste", async () => (await poste.ligne(id)) !== null, 60_000);
      await poste.ouvrir("agenda");
      await poste.clic("[data-testid=agenda-vue-echeances]");
      await poste.clic(`[data-testid=agenda-echeance][data-id="${id}"]`, { delaiMs: 10_000 });
      await poste.attendre("fiche ouverte", () => poste.present(`[data-testid=agenda-fiche][data-id="${id}"]`), 10_000);
    },
    async calcul() {
      await poste.clic("[data-testid=echeance-voir-calcul]");
      const texte = await poste.texteDe("[data-testid=echeance-calcul]");
      await poste.send("Emulation.setDeviceMetricsOverride", { width: 1240, height: 800, deviceScaleFactor: 1, mobile: false });
      const deborde = await poste.js(`[...document.querySelectorAll("[data-testid=agenda-apercu], [data-testid=agenda-apercu] *")].filter((e) => e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0 && getComputedStyle(e).display !== "inline").length`);
      await poste.send("Emulation.clearDeviceMetricsOverride");
      verifier("le calcul tient dans la fiche à 1240 par 800", deborde === 0, `${String(deborde)} éléments débordent`);
      return texte;
    },
    async recalculer(jour) {
      await poste.clic("[data-testid=echeance-recalculer]");
      await poste.saisirDate("echeance-origine", jour);
      await poste.clic("[data-testid=echeance-recalcul-valider]");
    },
  });
}

async function ouvrirCoque(poste, compte) {
  await poste.demarrer();
  const ecran = await poste.attendreEcran(["login", "creds", "verrou", "local"], 60_000, "aucun écran au démarrage");
  if (ecran === "verrou") verifier("déverrouillage", (await poste.essayerMotDePasse(demoPassword)).ecran === "local");
  if (ecran === "login" || ecran === "creds") {
    const refus = await poste.connecter({ email: compte, password: demoPassword, nomAppareil: `Délais ${marque}` });
    verifier("connexion au cabinet d'essai", refus === null, refus);
  }
  await poste.attendreCoque();
}

/** Calcule le délai depuis le dossier, comme l'utilisateur, et l'inscrit. */
async function calculer(poste, cas) {
  const { siege, departementSiege, lieu, departement, role, expedition, remise, acte } = cas.champs;
  await poste.ouvrirDossier(cas.dossier);
  await poste.clic(".barre-actions button", { texte: "Calculer un délai" });
  await poste.attendre("formulaire de délai", () => poste.present("#delai-origine"), 10_000);
  await poste.choisirOption("delai-type", "appel-538");
  if (siege !== undefined) {
    await poste.choisirOption("delai-siege", siege);
    await poste.taper("#delai-departement-siege", departementSiege);
  }
  await poste.choisirOption("delai-lieu", lieu);
  if (departement !== undefined) await poste.taper("#delai-departement-partie", departement);
  if (role !== undefined) {
    await poste.choisirOption("delai-role", role);
    await poste.saisirDate("delai-expedition", expedition);
    await poste.saisirDate("delai-remise", remise);
  }
  await poste.saisirDate("delai-origine", acte ?? "2026-11-02");
  await poste.clic("[data-testid=formulaire-delai] button[type=submit]");
  await poste.attendre(`${cas.nom} : échéance calculée au ${cas.avant}`, () => poste.present(`[data-testid=delai-echeance][data-echeance="${cas.avant}"]`), 5_000);
  // Une liste changée après le calcul ne change pas ce qui a été calculé, donc rien de ce qui est rangé.
  await poste.choisirOption("delai-lieu", lieu === "metropole" ? "etranger" : "metropole");
  await poste.clic("[data-testid=delai-inscrire]");
  cas.id = await poste.attendre("échéance inscrite", async () => (await poste.sqlite(`SELECT id FROM agenda_elements WHERE dossier_id = '${cas.dossier}'`))[0]?.id, 10_000);
  await poste.clic(".panneau-modal__carte > button", { texte: "Fermer" });
  const vus = parametresDe(await poste.ligne(cas.id));
  verifier(`${cas.nom} : paramètres rangés sur le poste`, memes(vus, cas.parametres), JSON.stringify(vus));
  await poste.attendre(`${cas.nom} : paramètres au serveur`, async () => memes(parametresDe(await ligneServeur(cas.id)), cas.parametres), 60_000);
}

async function relireEtRecalculer(poste, cas) {
  await poste.ouvrirFiche(cas.id);
  const avant = await poste.calcul();
  verifier(`${cas.nom} : le calcul relu`, ["Appel (art. 538, 1 mois)", "2 novembre 2026", "un mois", ...cas.textes].every((t) => avant.includes(t)), avant);
  verifier(`${cas.nom} : ni périmée, ni contredite, ni sans paramètres`, !(await poste.present("[data-testid=echeance-perimee], [data-testid=echeance-contradiction], [data-testid=echeance-sans-parametres]")));
  // Un rappel la veille : il suit la nouvelle date.
  await poste.modifier("agenda_elements", cas.id, "rappel_le", new Date(Date.parse(instant(cas.avant)) - 86_400_000).toISOString());
  await poste.attendre("rappel lu par la fiche", async () => (await poste.texteDe("[data-testid=agenda-rappel-affiche]")) !== "Aucun", 10_000);
  await poste.recalculer(DEPART);
  await poste.attendre(`${cas.nom} : recalculée au ${cas.apres}`, async () => (await poste.ligne(cas.id)).debut === instant(cas.apres), 10_000).catch(async (err) => {
    throw new Error(`${err.message} ; vu ${(await poste.ligne(cas.id)).debut}`);
  });
  const ligne = await poste.ligne(cas.id);
  verifier(`${cas.nom} : titre`, norme(ligne.titre) === cas.titre, ligne.titre);
  verifier(`${cas.nom} : rappel la veille`, Date.parse(ligne.debut) - Date.parse(ligne.rappel_le) === 86_400_000, String(ligne.rappel_le));
  verifier(`${cas.nom} : augmentation`, ligne.augmentation_mois === cas.augmentation, String(ligne.augmentation_mois));
  const attendus = PARAMETRES.map((champ, i) => cas.apresParametres?.[champ] ?? cas.parametres[i]);
  verifier(`${cas.nom} : paramètres gardés`, memes(parametresDe(ligne), attendus), JSON.stringify(parametresDe(ligne)));
  await poste.attendre(`${cas.nom} : recalcul au serveur`, async () => {
    const serveur = await ligneServeur(cas.id);
    return serveur.debut === instant(cas.apres) && serveur.origine_calcul === DEPART && memes(parametresDe(serveur), attendus);
  }, 60_000);
}

/** Aucun autre écran ne la montre à la date métropolitaine. */
async function partoutAilleurs(poste) {
  const jours = (cas) => Math.round((Date.parse(cas.apres) - Date.parse(new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris" }).format(new Date()))) / 86_400_000);
  const ecart = (cas) => (jours(cas) < 0 ? "dépassée depuis" : jours(cas) === 0 ? "aujourd'hui" : `dans ${String(jours(cas))} jour`);
  await poste.ouvrir("journee");
  for (const cas of CAS) {
    const ligne = `[data-testid=section-delais] [data-testid=journee-ligne][data-id="${cas.id}"]`;
    const texte = await poste.attendre(`La journée, ${cas.nom} : ligne`, () => poste.texteDe(ligne), 15_000);
    verifier(`La journée, ${cas.nom}`, texte.includes(cas.titre) && texte.includes(ecart(cas)), texte);
  }
  await poste.ouvrir("dossiers");
  for (const cas of CAS) {
    const zone = `[data-testid=liste-dossier][data-dossier-id="${cas.dossier}"] [data-testid=dossier-echeance]`;
    const texte = await poste.attendre(`Dossiers, ${cas.nom} : échéance`, () => poste.texteDe(zone), 15_000);
    verifier(`Dossiers, ${cas.nom}`, texte.includes(cas.titre) && texte.includes(`échéance le ${cas.court}`), texte);
  }
  for (const cas of CAS) {
    await poste.ouvrirDossier(cas.dossier);
    await poste.attendre(`jauge, ${cas.nom}`, async () => (await poste.texteDe(JAUGE)).includes(cas.titre), 15_000);
    const texte = await poste.texteDe(JAUGE);
    verifier(`jauge, ${cas.nom} : jours`, texte.includes(String(Math.abs(jours(cas)))), texte);
  }
}

/** Échéances d'avant l'enregistrement des paramètres, ou envoyées par un poste non mis à jour. */
async function sansParametres(poste) {
  const dossier = await creerDossier(`Anciennes ${marque}`);
  const [inconnue, connue, contredite] = [randomUUID(), randomUUID(), randomUUID()];
  await envoyer(dossier, inconnue, { debut: instant("2027-02-01") });
  await envoyer(dossier, connue, { debut: instant("2027-02-01"), augmentation_mois: 1 });
  for (const [id, distance] of [[inconnue, "Pour la distance non enregistrée"], [connue, "un mois de plus"]]) {
    await poste.ouvrirFiche(id);
    const fiche = await poste.texteDe("[data-testid=agenda-fiche]");
    verifier("sans paramètres : dit", fiche.includes("Paramètres du calcul non enregistrés"), fiche);
    verifier("sans paramètres : pas de recalcul", !(await poste.present("[data-testid=echeance-recalculer]")));
    verifier("sans paramètres : pas dite périmée", !(await poste.present("[data-testid=echeance-perimee]")));
    const calcul = await poste.calcul();
    verifier("sans paramètres : aucune métropole affichée", !/métropol/iu.test(calcul) && norme(calcul).replace(/(distance)(non)/u, "$1 $2").includes(distance), calcul);
  }
  const { parametres } = CAS[1];
  await envoyer(dossier, contredite, { debut: instant("2027-02-01"), augmentation_mois: 0, ...Object.fromEntries(PARAMETRES.map((champ, i) => [champ, parametres[i]])) });
  await poste.ouvrirFiche(contredite);
  const dit = await poste.texteDe("[data-testid=echeance-contradiction]");
  verifier("contradiction dite", dit === "L'augmentation enregistrée (aucune) ne correspond pas aux paramètres du calcul (un mois).", dit);
  verifier("la date suit les paramètres", !(await poste.present("[data-testid=echeance-perimee]")));
  ok("échéances sans paramètres : dites, jamais recalculées ni supposées métropolitaines ; augmentation contraire aux paramètres : dite");
}

async function eprouverPostes() {
  await rafraichirJeton();
  // Faites, celles de l'API ne prennent plus la place des quatre premiers délais de La journée.
  await sqlServeur(`UPDATE agenda_elements SET fait_le = '${new Date().toISOString()}', revision = revision + 1 WHERE cabinet_id = '${ctx.cabinet}'`);
  for (const cas of CAS) cas.dossier = await creerDossier(`${cas.nom} ${marque}`);
  const premier = nouveauPoste("dla", 9411);
  await ouvrirCoque(premier, email("titulaire"));
  for (const cas of CAS) await calculer(premier, cas);
  await premier.attendre("file vide", async () => (await premier.file()) === 0, 60_000);
  ok("poste : quatre délais calculés à l'écran, paramètres rangés dans SQLite et au serveur");

  await premier.arreter();
  await ouvrirCoque(premier, email("titulaire"));
  for (const cas of CAS) await relireEtRecalculer(premier, cas);
  ok("après redémarrage : un mois au 01/12/2026, métropole 04/01/2027, outre-mer 01/02/2027, étranger 01/03/2027, 971 et 972 01/02/2027");
  await partoutAilleurs(premier);
  ok("La journée, Dossiers et jauge à la même date, titre et rappel compris");
  await rafraichirJeton();
  await sansParametres(premier);
  await premier.arreter();

  // Une seule application à la fois.
  const second = nouveauPoste("dlb", 9413);
  await ouvrirCoque(second, email("associe"));
  const outreMer = CAS[1];
  await second.ouvrirFiche(outreMer.id);
  const calcul = await second.calcul();
  verifier("second poste : le même calcul", ["1er décembre 2026", "1er février", ...outreMer.textes].every((t) => calcul.includes(t)), calcul);
  await second.recalculer("2026-12-15");
  await second.attendre("second poste : outre-mer au 15 février", async () => (await ligneServeur(outreMer.id)).debut === instant("2027-02-15"), 60_000);
  ok("second poste, autre compte : paramètres synchronisés, recalcul d'outre-mer du 15/12/2026 au 15/02/2027");
}

// ——— Déroulé ———

let code = 0;
const developpement = empreintePosteDeveloppement();
try {
  await session.assurerInstance();
  await monterCabinet();
  await rafraichirJeton();
  if (partie !== "--poste") await eprouverApi();
  if (partie !== "--api") await eprouverPostes();
  if (partie === null) console.log(`${ETIQUETTE}: OK`);
  else {
    code = 3;
    console.log(`${ETIQUETTE}: PARTIEL (${partie}), ne vaut pas preuve (sortie 3)`);
  }
} catch (err) {
  code = 1;
  console.error(`${ETIQUETTE}: ÉCHEC — ${err instanceof Error ? err.message : String(err)}`);
  for (const poste of ctx.postes) if (poste.enMarche()) await poste.decrire().catch(() => undefined);
} finally {
  for (const poste of ctx.postes) {
    await poste.arreter().catch(() => undefined);
    try {
      poste.remettreAZero();
    } catch (err) {
      code = 1;
      console.error(`${ETIQUETTE}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (empreintePosteDeveloppement() !== developpement) {
    code = 1;
    console.error(`${ETIQUETTE}: le poste de développement a été touché`);
  }
  session.fermer();
}
process.exitCode = code;
