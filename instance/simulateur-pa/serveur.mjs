/**
 * Simulateur de plateforme agréée : dépôt idempotent, suite de statuts, encaissements, e-reporting, annuaire.
 * Le dépôt exige le PDF Factur-X figé de la facture (PDF/A-3 portant le CII de cette facture) : voir
 * verification-facturx.mjs. Mémoire seulement. Données fictives.
 *
 * Essais : `PUT /essais/factures/{référence}` règle ce que la plateforme fait d'une facture, avant ou après son dépôt.
 * Le choix ne dépend que de la référence, jamais du hasard ni de l'heure. Sans réglage : reçue, sans avis.
 *   { "scenario": "refuser", "motif": "…" }        422 à toute demande sur cette facture, rien n'est gardé
 *   { "scenario": "accepter" }                     avis « acceptee » dans la suite des statuts
 *   { "scenario": "rejeter", "motif": "…" }        avis « rejetee », une fois le dépôt reçu
 *   { "scenario": "panne", "statut": 503 }         ce statut HTTP à toute demande
 *   { "scenario": "lenteur", "delai_ms": 10000 }   garde la demande, répond après le délai
 *   { "scenario": "coupure" }                      garde la demande, coupe la connexion ; une seule fois
 *   { "scenario": "normal" }                       retour au comportement sans réglage
 * `GET /essais/factures/{référence}` rend les demandes reçues, refusées comprises, et ce qui a été gardé.
 */
import { createServer } from "node:http";
import { motifsDeRefus } from "./verification-facturx.mjs";

const SCENARIOS = ["refuser", "accepter", "rejeter", "panne", "lenteur", "coupure", "normal"];
const AVIS = { accepter: "acceptee", rejeter: "rejetee" };

/** Dépôts par clé d'idempotence, fiches par identifiant et par référence. */
const depots = new Map();
const factures = new Map();
/** Transactions déclarées (e-reporting) : aucun statut, des encaissements. */
const transactions = new Map();
const reglages = new Map();
const demandes = [];

function lireCorps(req) {
  return new Promise((resolve, reject) => {
    const morceaux = [];
    req.on("data", (c) => morceaux.push(c));
    req.on("end", () => {
      const brut = Buffer.concat(morceaux).toString("utf8");
      if (!brut) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(brut));
      } catch (err) {
        reject(err);
      }
    });
  });
}

function envoyer(res, code, corps) {
  const json = JSON.stringify(corps);
  res.writeHead(code, { "content-type": "application/json" });
  res.end(json);
}

function noter(fiche, statut, motif) {
  fiche.statut = statut;
  fiche.evenements.push({ statut, date: new Date().toISOString(), ...(motif ? { motif } : {}) });
}

/** Avis réglé pour cette facture, rendu une fois par dépôt. */
function prononcer(reference) {
  const { scenario, motif } = reglages.get(reference) ?? {};
  const fiche = factures.get(reference);
  if (AVIS[scenario] && fiche && fiche.statut === "deposee") {
    noter(fiche, AVIS[scenario], motif);
  }
}

/** Répond selon le réglage de la facture. `garder` enregistre la demande et rend la réponse normale. */
async function repondre(res, reference, garder) {
  const { scenario, motif, statut, delai_ms } = reglages.get(reference) ?? {};
  if (scenario === "refuser") return envoyer(res, 422, { message: motif ?? "Demande refusée." });
  if (scenario === "panne") return envoyer(res, statut ?? 503, { message: motif ?? "Service indisponible." });
  const [code, corps] = garder();
  if (scenario === "coupure") {
    reglages.delete(reference);
    return res.destroy();
  }
  if (scenario === "lenteur") await new Promise((resolve) => setTimeout(resolve, delai_ms ?? 10_000));
  return envoyer(res, code, corps);
}

function deposer(cle, corps) {
  const reference = String(corps.reference ?? "");
  const deja = depots.get(cle);
  if (deja) return [200, { ...factures.get(deja), reprise: true }];
  // Un dépôt refusé n'est pas enregistré : la clé reste libre pour un nouvel essai avec le bon PDF.
  const motifs = motifsDeRefus(corps);
  if (motifs.length > 0) return [422, { message: `Dépôt refusé : ${motifs.join("; ")}.` }];
  const fiche = {
    id: `pa-${depots.size + 1}`,
    reference,
    statut: "",
    evenements: factures.get(reference)?.evenements ?? [],
    numero: corps.numero ?? null,
    pdf_sha256: corps.pdf_sha256,
    encaissements: factures.get(reference)?.encaissements ?? [],
  };
  noter(fiche, "deposee");
  depots.set(cle, fiche.id);
  factures.set(fiche.id, fiche);
  factures.set(reference, fiche);
  prononcer(reference);
  return [201, { ...fiche, reprise: false }];
}

function dateValide(texte) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(texte))) return false;
  const date = new Date(`${texte}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(texte);
}

function encaisser(cle, corps) {
  const reference = String(corps.reference ?? "");
  const cible = factures.get(reference) ?? transactions.get(reference);
  if (!cible) return [404, { message: "facture inconnue" }];
  const montant = Number(corps.montant_centimes);
  const parts = Array.isArray(corps.ventilation) ? corps.ventilation : [];
  if (!dateValide(corps.date_reglement)) return [422, { message: "Encaissement refusé : date du règlement absente ou invalide." }];
  if (parts.length === 0 || parts.reduce((s, p) => s + Number(p.montant_centimes), 0) !== montant) {
    return [422, { message: "Encaissement refusé : la ventilation par taux ne fait pas le montant." }];
  }
  if (!cible.encaissements.some((e) => e.cle === cle)) {
    cible.encaissements.push({ cle, montant_centimes: montant, date_reglement: corps.date_reglement, ventilation: parts });
    const total = cible.encaissements.reduce((s, e) => s + e.montant_centimes, 0);
    noter(cible, total >= Number(corps.montant_ttc_centimes) ? "encaissee" : "partiellement_encaissee");
  }
  return [200, cible];
}

function declarer(cle, corps) {
  const reference = String(corps.reference ?? "");
  if (!transactions.has(reference)) transactions.set(reference, { reference, statut: "", evenements: [], encaissements: [] });
  return [200, { ok: true, cle }];
}

const ENVOIS = {
  "/v1/factures/deposer": ["depot", deposer],
  "/v1/encaissements": ["encaissement", encaisser],
  "/v1/e-reporting": ["e-reporting", declarer],
};

const serveur = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/health") {
    envoyer(res, 200, { ok: true });
    return;
  }
  try {
    const essai = /^\/essais\/factures\/([^/]+)$/.exec(url.pathname);
    if (essai) {
      const reference = decodeURIComponent(essai[1]);
      if (req.method === "PUT") {
        const reglage = await lireCorps(req);
        if (!SCENARIOS.includes(reglage.scenario)) {
          envoyer(res, 400, { message: `scenario : ${SCENARIOS.join(", ")}` });
          return;
        }
        reglages.set(reference, reglage);
        prononcer(reference);
      }
      envoyer(res, 200, {
        demandes: demandes.filter((d) => d.reference === reference),
        fiche: factures.get(reference) ?? null,
        transaction: transactions.get(reference) ?? null,
      });
      return;
    }
    const envoi = req.method === "POST" ? ENVOIS[url.pathname] : undefined;
    if (envoi) {
      const cle = req.headers["idempotency-key"];
      if (typeof cle !== "string" || cle.length < 8) {
        envoyer(res, 400, { message: "Idempotency-Key requise" });
        return;
      }
      const [route, garder] = envoi;
      const corps = await lireCorps(req);
      const reference = String(corps.reference ?? "");
      demandes.push({ route, reference, cle });
      await repondre(res, reference, () => garder(cle, corps));
      return;
    }
    const statuts = /^\/v1\/factures\/([^/]+)\/statuts$/.exec(url.pathname);
    if (req.method === "GET" && statuts) {
      const reference = decodeURIComponent(statuts[1]);
      demandes.push({ route: "statuts", reference });
      const fiche = factures.get(reference);
      await repondre(res, reference, () => (fiche ? [200, fiche] : [404, { message: "inconnue" }]));
      return;
    }
    const annuaire = /^\/v1\/annuaire\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && annuaire) {
      envoyer(res, 200, {
        siren: decodeURIComponent(annuaire[1]),
        adresse_facturation_electronique: "box-fictive@annuaire.example",
      });
      return;
    }
    envoyer(res, 404, { message: "route inconnue" });
  } catch {
    envoyer(res, 400, { message: "json illisible" });
  }
});

serveur.listen(Number(process.env.PA_PORT ?? 8090), "0.0.0.0");
