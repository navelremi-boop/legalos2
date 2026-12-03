/**
 * Serveur HTTP local qui imite l'API explore/v2.1 de l'Annuaire DILA
 * (dataset api-lannuaire-administration). Utilisé par les recettes :
 * l'instance pointe LEGALOS_DILA_URL ici ; le service public n'est jamais appelé.
 */
import { createServer } from "node:http";

/** Jeu minimal : deux versions pour tester renommage / retrait / nouveau. */
export const FICHES_V1 = [
  ficheJuridiction({
    id: "11111111-1111-4111-8111-111111111101",
    nom: "Tribunal judiciaire de Lyon",
    type: "tgi",
    codeSiege: "69383",
    codesRessort: ["69383", "69001"],
    adresse: adresse("67 RUE SERVIENT", "69003", "Lyon"),
    tel: "04 72 60 70 12",
    mail: "tj-lyon@justice.example",
    horaires: plagesLundiVendredi("08:00:00", "17:00:00"),
  }),
  ficheJuridiction({
    id: "11111111-1111-4111-8111-111111111102",
    nom: "Cour d'appel de Lyon",
    type: "cour_appel",
    codeSiege: "69385",
    codesRessort: ["69383", "69001", "69002", "69385"],
    adresse: adresse("1 RUE DU PALAIS DE JUSTICE", "69005", "Lyon"),
    tel: "04 72 77 30 30",
    horaires: plagesLundiVendredi("08:45:00", "12:00:00", "13:15:00", "17:00:00"),
  }),
  ficheJuridiction({
    id: "11111111-1111-4111-8111-111111111103",
    nom: "Tribunal des activités économiques de Lyon",
    type: "tae",
    codeSiege: "69383",
    codesRessort: ["69383"],
    adresse: adresse("44 RUE DE BONNEL", "69003", "Lyon"),
    tel: "04 72 60 69 80",
  }),
  ficheAdmin({
    id: "22222222-2222-4222-8222-222222222201",
    nom: "Service des impôts des entreprises de Lyon 1",
    type: "sie",
    codeSiege: "69382",
    adresse: adresse("3 RUE DE LA CHARITE", "69002", "Lyon"),
    tel: "0806 807 807",
    departement: "69",
  }),
  ficheAdmin({
    id: "22222222-2222-4222-8222-222222222202",
    nom: "URSSAF Rhône-Alpes",
    type: "urssaf",
    codeSiege: "69383",
    adresse: adresse("10 RUE DU CORDEAU", "69007", "Lyon"),
    tel: "0 806 804 209",
    departement: "69",
  }),
  ficheSansPivot({
    id: "11111111-1111-4111-8111-111111111190",
    nom: "Cour de cassation",
    codeSiege: "75101",
    adresse: adresse("5 QUAI DE L HORLOGE", "75001", "Paris"),
    tel: "01 44 32 50 50",
  }),
  ficheSansPivot({
    id: "11111111-1111-4111-8111-111111111191",
    nom: "Conseil d'État",
    codeSiege: "75107",
    adresse: adresse("1 PLACE DU PALAIS ROYAL", "75001", "Paris"),
    tel: "01 40 20 80 00",
  }),
];

/** V2 : TJ renommé, SIE retiré, préfecture ajoutée. */
export const FICHES_V2 = [
  ...FICHES_V1.filter((f) => f.id !== "22222222-2222-4222-8222-222222222201").map((f) =>
    f.id === "11111111-1111-4111-8111-111111111101"
      ? {
          ...f,
          nom: "Tribunal judiciaire de Lyon Métropole",
        }
      : f,
  ),
  ficheAdmin({
    id: "22222222-2222-4222-8222-222222222203",
    nom: "Préfecture du Rhône",
    type: "prefecture",
    codeSiege: "69381",
    adresse: adresse("1 PLACE DE LA COMMUNE DE PARIS", "69003", "Lyon"),
    tel: "04 72 61 60 60",
    departement: "69",
  }),
];

function adresse(numeroVoie, codePostal, nomCommune) {
  return JSON.stringify([
    {
      type_adresse: "Adresse",
      complement1: "",
      complement2: "",
      numero_voie: numeroVoie,
      service_distribution: "",
      code_postal: codePostal,
      nom_commune: nomCommune,
      pays: "France",
      continent: "Europe",
      longitude: "0",
      latitude: "0",
    },
  ]);
}

function plagesLundiVendredi(h1, f1, h2 = "", f2 = "") {
  return JSON.stringify([
    {
      nom_jour_debut: "Lundi",
      nom_jour_fin: "Vendredi",
      valeur_heure_debut_1: h1,
      valeur_heure_fin_1: f1,
      valeur_heure_debut_2: h2,
      valeur_heure_fin_2: f2,
      commentaire: "",
    },
    {
      nom_jour_debut: "Samedi",
      nom_jour_fin: "Samedi",
      valeur_heure_debut_1: "00:00:00",
      valeur_heure_fin_1: "00:00:00",
      valeur_heure_debut_2: "",
      valeur_heure_fin_2: "",
      commentaire: "",
    },
  ]);
}

function ficheJuridiction({
  id,
  nom,
  type,
  codeSiege,
  codesRessort,
  adresse: adr,
  tel,
  mail,
  horaires,
}) {
  return {
    id,
    nom,
    code_insee_commune: codeSiege,
    pivot: JSON.stringify([
      { type_service_local: type, code_insee_commune: codesRessort },
    ]),
    adresse: adr ?? null,
    telephone: tel ? JSON.stringify([{ valeur: tel, description: "" }]) : null,
    adresse_courriel: mail ?? null,
    site_internet: null,
    plage_ouverture: horaires ?? null,
    copyright:
      "Direction de l'information légale et administrative (Premier ministre)",
  };
}

function ficheAdmin({
  id,
  nom,
  type,
  codeSiege,
  adresse: adr,
  tel,
  mail,
  departement,
}) {
  return {
    ...ficheJuridiction({
      id,
      nom,
      type,
      codeSiege,
      codesRessort: [codeSiege],
      adresse: adr,
      tel,
      mail,
    }),
    _departement: departement,
  };
}

/** Cour de cassation / Conseil d'État : pas de pivot type_service_local. */
function ficheSansPivot({ id, nom, codeSiege, adresse: adr, tel, mail }) {
  return {
    id,
    nom,
    code_insee_commune: codeSiege,
    pivot: "[]",
    adresse: adr ?? null,
    telephone: tel ? JSON.stringify([{ valeur: tel, description: "" }]) : null,
    adresse_courriel: mail ?? null,
    site_internet: null,
    plage_ouverture: null,
    copyright:
      "Direction de l'information légale et administrative (Premier ministre)",
  };
}

/**
 * @param {{ version?: 1 | 2, coupe?: boolean }} opts
 * @returns {Promise<{ url: string, fermer: () => Promise<void>, poserVersion: (v: 1|2) => void, couper: (v: boolean) => void }>}
 */
export function demarrerSimulateurDila(opts = {}) {
  let version = opts.version === 2 ? 2 : 1;
  let coupe = Boolean(opts.coupe);

  const serveur = createServer((req, res) => {
    if (coupe) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "service coupe" }));
      return;
    }
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const fiches = version === 2 ? FICHES_V2 : FICHES_V1;

    if (u.pathname.endsWith("/records") || u.pathname === "/records") {
      const where = u.searchParams.get("where") ?? "";
      const q = u.searchParams.get("q") ?? "";
      const limit = Number(u.searchParams.get("limit") ?? "100");
      const offset = Number(u.searchParams.get("offset") ?? "0");
      let filtrées = fiches;
      const mId = /id\s*=\s*"([^"]+)"/i.exec(where);
      if (mId) {
        filtrées = fiches.filter((f) => f.id === mId[1]);
      }
      const mType = /search\(\s*pivot\s*,\s*"([^"]+)"\s*\)/i.exec(where);
      if (mType) {
        const type = mType[1];
        filtrées = fiches.filter((f) => {
          try {
            const pivots = JSON.parse(f.pivot);
            return pivots.some((p) => p.type_service_local === type);
          } catch {
            return false;
          }
        });
      }
      const mNom = /nom\s*=\s*"([^"]+)"/i.exec(where);
      if (mNom) {
        const attendu = mNom[1].toLowerCase();
        filtrées = fiches.filter((f) => f.nom.toLowerCase() === attendu);
      }
      if (q.trim()) {
        const needle = q.trim().toLowerCase();
        filtrées = fiches.filter((f) => f.nom.toLowerCase().includes(needle));
      }
      const page = filtrées.slice(offset, offset + limit).map((f) => {
        const { _departement, ...rest } = f;
        void _departement;
        return rest;
      });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ total_count: filtrées.length, results: page }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  return new Promise((resolve, reject) => {
    serveur.once("error", reject);
    serveur.listen(0, "127.0.0.1", () => {
      const addr = serveur.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("simulateur DILA : adresse invalide"));
        return;
      }
      const base = `http://127.0.0.1:${addr.port}`;
      resolve({
        url: base,
        poserVersion(v) {
          version = v === 2 ? 2 : 1;
        },
        couper(v) {
          coupe = Boolean(v);
        },
        fermer() {
          return new Promise((resClose, rejClose) => {
            serveur.close((err) => (err ? rejClose(err) : resClose()));
          });
        },
      });
    });
  });
}
