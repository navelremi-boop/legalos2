/**
 * Cabinet fictif prêt à facturer, plateforme agréée simulée et conduite en groupes, communs à `serveur-plateforme.mjs`
 * et `serveur-encaissements.mjs`. L'instance locale est réelle : API, Postgres, tâche de fond, simulateur.
 */
import { randomUUID } from "node:crypto";
import { demoAccessToken } from "./demo-auth.mjs";
import { effacerPosteLocal, empreintePosteDeveloppement } from "./effacer-poste.mjs";
import { ibanFr, sirenDepuis, tvaFr } from "./essais-facturation.mjs";
import { creerPosteEssai } from "./poste-essai.mjs";
import { sleep, sqlServeur } from "./poste-session.mjs";
import { retirerBoitesDuCabinet } from "./retirer-boites.mjs";

const COMPTE = {
  email: "collab-j5@cabinet-fictif.example",
  password: "MotDePasseCollab123!",
  secret: "NB2W45DFOJXXE4ZAMFXGI2LTORUGS4ZA",
};
const PLATEFORME = process.env.LEGALOS_PA_URL ?? "http://127.0.0.1:8090";

/** Date civile à Paris, `decalage` jours après aujourd'hui. */
export function jourParis(decalage = 0) {
  const jour = new Intl.DateTimeFormat("fr-CA", { timeZone: "Europe/Paris" }).format(new Date());
  return new Date(Date.parse(`${jour}T12:00:00Z`) + decalage * 86_400_000).toISOString().slice(0, 10);
}

export const honoraires = (ht) => [{ libelle: "Honoraires", nature: "honoraires", montant_ht_centimes: ht }];

/** @param {ReturnType<import("./poste-session.mjs").creerSession>} session */
export async function creerCabinetFacturation(session) {
  const { marque, apiJson, fail } = session;
  const cabinet = randomUUID();
  const titulaire = `facturation-${marque}@cabinet-fictif.example`;
  let jeton = "";

  function verifier(description, condition, detail) {
    if (!condition) fail(detail === undefined ? description : `${description} — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }

  async function attendre(description, lire, delaiMs = 60_000) {
    const debut = Date.now();
    for (;;) {
      const valeur = await lire();
      if (valeur) return valeur;
      if (Date.now() - debut > delaiMs) fail(description);
      await sleep(500);
    }
  }

  /** Appel attendu en succès ; rend le corps. */
  async function api(methode, chemin, corps) {
    const r = await apiJson(jeton, methode, chemin, corps);
    verifier(`${methode} ${chemin}`, r.status >= 200 && r.status < 300, `${String(r.status)} ${r.texte.slice(0, 200)}`);
    return r.json;
  }

  /** Le jeton expire au bout de 15 minutes : chaque groupe en demande un neuf. */
  async function rafraichirJeton() {
    const r = await apiJson("", "POST", "/auth/connexion", { email: titulaire, password: COMPTE.password, nom_appareil: `Recette ${marque}` });
    verifier("jeton de la recette", r.status === 200 && typeof r.json?.access_token === "string", String(r.status));
    jeton = r.json.access_token;
  }

  // Le compte de recette partagé donne le mot de passe haché ; rien d'autre ne vient de son cabinet.
  const jetonDemo = await demoAccessToken(session.api, `facturation-${marque}`);
  const reference = await apiJson(jetonDemo, "POST", "/collaborateurs", {
    email: COMPTE.email,
    password: COMPTE.password,
    totp_secret_base32: COMPTE.secret,
  });
  verifier("compte de référence", reference.status === 200, String(reference.status));
  await sqlServeur(
    `WITH c AS (INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ('${cabinet}', 'facturation-${marque}', 'Cabinet Marchal', FALSE) RETURNING id)
     INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, role)
     SELECT '${randomUUID()}', c.id, '${titulaire}', u.password_hash, 'administrateur' FROM c, utilisateurs u WHERE u.id = '${reference.json.id}'`,
  );
  // L'instance ne va pas chercher pour lui le référentiel des juridictions chaque mois.
  await sqlServeur(`INSERT INTO cabinet_referentiel_prefs (cabinet_id, maj_le) VALUES ('${cabinet}', '2999-01-01')`);
  await rafraichirJeton();
  const siren = sirenDepuis(91_000_001);
  await api("PATCH", "/cabinet/identite", {
    base_revision: (await api("GET", "/cabinet/identite")).revision,
    idempotence_cle: `identite-${marque}`,
    denomination: "Cabinet Marchal",
    forme_juridique: "SELARL",
    siren,
    numero_tva: tvaFr(siren),
    adresse_ligne: "10 rue de la Recette",
    code_postal: "75008",
    ville: "Paris",
    pays: "FR",
    iban: ibanFr("98765432109876543210987"),
    bic: "RECEFRPP",
    delai_paiement_jours: 30,
    taux_tva_bp: 2000,
    mentions_paiement: "Pénalités de retard : trois fois le taux d'intérêt légal.",
  });

  async function creerClient(nom, { particulier = false } = {}) {
    const id = randomUUID();
    const sirenClient = sirenDepuis(91_000_501);
    await api("POST", "/contacts", {
      id,
      idempotence_cle: `contact-${id}`,
      nom,
      ...(particulier
        ? { nature: "physique", prenoms: "Camille", type_client: "particulier" }
        : { nature: "morale", siren: sirenClient, numero_tva: tvaFr(sirenClient), type_client: "professionnel" }),
      email: `client-${id}@example.test`,
    });
    await api("POST", `/contacts/${id}/coordonnees`, {
      id: randomUUID(),
      idempotence_cle: `adresse-${id}`,
      genre: "adresse",
      usage: particulier ? "domicile" : "siege",
      valeur: "12 avenue Foch\n69006 Lyon",
      principale: true,
    });
    return id;
  }

  async function creerDossier(nom) {
    const id = randomUUID();
    await api("POST", "/dossiers", {
      id,
      idempotence_cle: `dossier-${id}`,
      nom,
      chemise: "kraft",
      juridiction: "Tribunal judiciaire de Lyon",
      numero_rg: `26/${marque.slice(-5)}`,
      restreint: false,
    });
    return id;
  }

  const client = await creerClient(`Société Cerise ${marque}`);
  const dossier = await creerDossier(`Cerise ${marque}`);

  /** Facture validée ; rend son identifiant. Son objet la désigne seule dans la recherche de l'application. */
  async function facturer(lignes, reste = {}) {
    const id = randomUUID();
    await api("POST", "/factures", { id, dossier_id: dossier, contact_id: client, objet: objetDe(id), lignes, ...reste });
    await api("POST", `/factures/${id}/valider`);
    return id;
  }

  async function avoirDe(origine) {
    const id = randomUUID();
    await api("POST", `/factures/${origine}/avoir`, { id });
    return id;
  }

  const emettre = (id, cle) => apiJson(jeton, "POST", `/factures/${id}/emettre`, { cle_idempotence: cle });
  const encaisser = (id, montant, date, cle) =>
    apiJson(jeton, "POST", `/factures/${id}/encaissements`, { montant_centimes: montant, date_reglement: date, cle_idempotence: cle });

  /** Le simulateur ferme une connexion inactive : une demande qui tombe dessus se refait, elle est sans effet cumulé. */
  async function simulateur(id, options) {
    const demander = () => fetch(`${PLATEFORME}/essais/factures/${id}`, options);
    return demander().catch(demander);
  }

  /** Règle ce que la plateforme fait de cette facture. */
  async function scenario(id, reglage) {
    const r = await simulateur(id, { method: "PUT", body: JSON.stringify(reglage) });
    verifier("réglage de la plateforme simulée", r.ok, `${String(r.status)} ${(await r.text()).slice(0, 120)}`);
  }

  /** Ce que la plateforme a reçu et gardé : `demandes` par route, `fiche`, `transaction`. */
  async function plateforme(id) {
    const r = await simulateur(id);
    verifier("plateforme simulée à jour", r.ok, String(r.status));
    const vu = await r.json();
    return { ...vu, demandes: (route) => vu.demandes.filter((d) => d.route === route) };
  }

  const statut = (id) => sqlServeur(`SELECT COALESCE(statut_pa, 'nul') FROM factures WHERE id = '${id}'`);
  const attendreStatut = (id, attendu, delaiMs) =>
    attendre(`facture ${attendu}`, async () => (await statut(id)) === attendu, delaiMs);

  /** Rend dus, avant ceux des autres factures de l'instance, les envois et relectures de celle-ci : la recette n'attend pas. */
  const hater = (id) =>
    sqlServeur(
      `UPDATE file_plateforme SET prochaine_tentative_le = '2000-01-01', prochaine_lecture_le = CASE WHEN prochaine_lecture_le IS NOT NULL THEN '2000-01-01'::timestamptz END WHERE facture_id = '${id}'`,
    );

  return {
    cabinet,
    titulaire,
    motDePasse: COMPTE.password,
    client,
    dossier,
    verifier,
    attendre,
    api,
    apiBrute: (methode, chemin, corps) => apiJson(jeton, methode, chemin, corps),
    jeton: () => jeton,
    rafraichirJeton,
    creerClient,
    facturer,
    avoirDe,
    emettre,
    encaisser,
    scenario,
    plateforme,
    statut,
    attendreStatut,
    hater,
  };
}

const objetDe = (id) => `Pièce ${id.slice(0, 8)}`;

/** Choisit une facture dans la liste de l'écran Facturation. Un avoir porte l'objet de sa facture : l'état les départage. */
export async function choisirFacture(poste, id, etat) {
  const ligne = `[data-testid=facture-ligne][data-statut="${etat}"]`;
  await poste.taper("[data-testid=facturation-recherche]", objetDe(id));
  await poste.attendre(`facture ${etat} seule dans la liste`, async () => (await poste.js(`document.querySelectorAll('${ligne}').length`)) === 1, 15_000);
  await poste.clic(ligne);
}

/** Application réelle connectée au cabinet d'essai, tous les gestes au vrai clic. */
export async function ouvrirPosteFacturation(session, cabinet, { prefixe, port }) {
  const poste = creerPosteEssai(session, { id: `${prefixe}${session.marque}`, port, instance: session.instanceUrl });
  poste.remettreAZero();
  await poste.demarrer();
  await poste.attendreEcran(["login", "creds"], 60_000, "écran de connexion attendu");
  const refus = await poste.connecter({ email: cabinet.titulaire, password: cabinet.motDePasse, nomAppareil: `Facturation ${session.marque}` });
  cabinet.verifier("connexion au cabinet d'essai", refus === null, String(refus));
  await poste.attendreCoque();
  return poste;
}

/**
 * Joue les groupes l'un après l'autre : un groupe en échec n'arrête pas les suivants, la sortie reste 1.
 * `--essais=a,b` sert à la mise au point (sortie 3 : ne vaut pas preuve).
 */
export async function conduire(session, nom, groupes) {
  const choix = process.argv.find((a) => a.startsWith("--essais="))?.slice("--essais=".length).split(",") ?? null;
  const developpement = empreintePosteDeveloppement();
  const postes = [];
  const echecs = [];
  let cabinet = null;
  try {
    await session.assurerInstance();
    cabinet = await creerCabinetFacturation(session);
    for (const [cle, essai] of groupes) {
      if (choix !== null && !choix.includes(cle)) continue;
      try {
        await cabinet.rafraichirJeton();
        await essai(cabinet, postes);
      } catch (err) {
        echecs.push(cle);
        console.error(`${nom}: ÉCHEC ${cle} — ${err instanceof Error ? err.message : String(err)}`);
        for (const poste of postes) if (poste.enMarche()) await poste.decrire().catch(() => undefined);
      }
      for (const poste of postes) await poste.arreter();
    }
    if (empreintePosteDeveloppement() !== developpement) echecs.push("poste de développement touché");
  } catch (err) {
    echecs.push(err instanceof Error ? err.message : String(err));
  }
  for (const poste of postes) {
    await poste.arreter().catch(() => undefined);
    effacerPosteLocal(poste.id);
  }
  if (cabinet !== null) await retirerBoitesDuCabinet(sqlServeur, cabinet.cabinet);
  session.fermer();
  if (echecs.length > 0) {
    console.error(`${nom}: ÉCHEC — ${echecs.join(", ")}`);
    process.exitCode = 1;
  } else if (choix !== null) {
    console.log(`${nom}: PARTIEL (${choix.join(", ")}), ne vaut pas preuve (sortie 3)`);
    process.exitCode = 3;
  } else {
    console.log(`${nom}: OK`);
  }
}
