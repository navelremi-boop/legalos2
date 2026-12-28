/**
 * Relais local devant l'instance, et faux serveur : les coupures, refus et redirections que l'instance ne sait pas
 * produire à la demande. Le journal note la méthode, le chemin, le compte et la réponse ; jamais un corps ni un jeton.
 */
import { createServer, request } from "node:http";

const RAFRAICHIR = "/api/auth/rafraichir";
const SCELLER = /^\/api\/documents\/[^/]+\/versions\/\d+\/sceller$/u;

export const MODES = [
  "normal",
  /** Réseau coupé : connexions fermées, flux en cours compris. */
  "coupe",
  /** 401 à toute écriture, hors authentification. */
  "ecritures401",
  "rafraichir401",
  "rafraichir403",
  /** 307 vers `redirection` à toute requête. */
  "redirige307",
  /** Aucune réponse : les requêtes restent en suspens jusqu'au mode suivant. */
  "fige",
  /** L'instance reçoit le scellement et répond, mais sa réponse n'arrive pas au poste. */
  "scellement-perdu",
];

/** Compte porté par le jeton d'accès, seule chose qui en est gardée. */
function compteDe(entetes) {
  const jeton = /^(?:Bearer|Token) (.+)$/u.exec(entetes.authorization ?? "")?.[1];
  if (jeton === undefined) return null;
  try {
    return JSON.parse(Buffer.from(jeton.split(".")[1], "base64url").toString("utf8")).sub ?? null;
  } catch {
    return "illisible";
  }
}

const estEcriture = (methode, chemin) =>
  !["GET", "HEAD", "OPTIONS"].includes(methode) && chemin.startsWith("/api/") && !chemin.startsWith("/api/auth/");

export async function creerRelais(instance) {
  const amont = new URL(instance);
  const journal = [];
  const clients = new Set();
  const suspendues = new Set();
  const retenues = [];
  let mode = "normal";
  let redirection = null;

  const serveur = createServer((requete, reponse) => {
    const chemin = requete.url.split("?")[0];
    const trace = { quand: Date.now(), methode: requete.method, chemin, sub: compteDe(requete.headers), statut: null, mode };
    journal.push(trace);
    requete.on("error", () => {});
    reponse.on("error", () => {});
    const repondre = (statut, entetes = {}) => {
      trace.statut = statut;
      requete.resume();
      reponse.writeHead(statut, { "access-control-allow-origin": requete.headers.origin ?? "*", ...entetes });
      reponse.end();
    };
    const preliminaire = requete.method === "OPTIONS";
    if (mode === "fige") {
      suspendues.add(reponse);
      return;
    }
    if (mode === "redirige307" && !preliminaire) return repondre(307, { location: `${redirection}${requete.url}` });
    if (mode === "ecritures401" && estEcriture(requete.method, chemin)) return repondre(401);
    if (mode === "rafraichir401" && chemin === RAFRAICHIR && !preliminaire) return repondre(401);
    if (mode === "rafraichir403" && chemin === RAFRAICHIR && !preliminaire) return repondre(403);
    const perdre = mode === "scellement-perdu" && !preliminaire && SCELLER.test(chemin);
    const retenue = preliminaire ? undefined : retenues.find((r) => r.motif.test(chemin));
    if (retenue === undefined) return transmettre(requete, reponse, trace, perdre);
    retenue.vues += 1;
    requete.pause();
    void retenue.levee.then(() => transmettre(requete, reponse, trace, perdre));
  });
  serveur.on("connection", (client) => {
    if (mode === "coupe") {
      client.destroy();
      return;
    }
    clients.add(client);
    client.on("error", () => {});
    client.on("close", () => clients.delete(client));
  });

  function transmettre(requete, reponse, trace, perdre) {
    const vers = request(
      {
        host: amont.hostname,
        port: amont.port,
        method: requete.method,
        path: requete.url,
        headers: { ...requete.headers, host: amont.host },
        agent: false,
      },
      (recue) => {
        trace.statut = recue.statusCode;
        recue.on("error", () => reponse.destroy());
        if (perdre) {
          trace.perdue = true;
          recue.resume();
          recue.on("end", () => reponse.destroy());
          return;
        }
        reponse.writeHead(recue.statusCode, recue.headers);
        reponse.flushHeaders();
        recue.pipe(reponse);
      },
    );
    vers.on("error", () => reponse.destroy());
    reponse.on("close", () => vers.destroy());
    requete.pipe(vers);
  }

  await new Promise((resolve) => serveur.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${serveur.address().port}`,
    journal,
    /** Change de mode. `vers` : adresse de destination de `redirige307`. */
    passer(nouveau, { vers = null } = {}) {
      if (!MODES.includes(nouveau)) throw new Error(`mode de relais inconnu : ${nouveau}`);
      if (nouveau === "redirige307" && vers === null) throw new Error("redirige307 sans destination");
      mode = nouveau;
      redirection = vers;
      for (const reponse of suspendues) reponse.destroy();
      suspendues.clear();
      if (nouveau === "coupe") for (const client of clients) client.destroy();
    },
    /** Garde les requêtes dont le chemin répond à `motif`, puis les transmet à `relacher()`. */
    retenir(motif) {
      let lever;
      const retenue = { motif, vues: 0, levee: new Promise((resolve) => (lever = resolve)) };
      retenues.push(retenue);
      return {
        vues: () => retenue.vues,
        relacher() {
          const rang = retenues.indexOf(retenue);
          if (rang >= 0) retenues.splice(rang, 1);
          lever();
        },
      };
    },
    /** Position dans le journal, pour `depuis`. */
    repere: () => journal.length,
    depuis: (repere, filtre = () => true) => journal.slice(repere).filter(filtre),
    fermer() {
      for (const reponse of suspendues) reponse.destroy();
      for (const client of clients) client.destroy();
      serveur.close();
    },
  };
}

/**
 * Essai du relais sans application : chaque mode répond ce qu'il annonce, et le journal ne garde ni corps ni jeton.
 * « scellement-perdu » demande un vrai scellement : la recette l'éprouve avec un document.
 */
export async function eprouverRelais(relais, { jeton, vers }) {
  const corps = "corps-a-ne-pas-noter";
  const appeler = (methode, chemin) =>
    fetch(`${relais.url}${chemin}`, {
      method: methode,
      redirect: "manual",
      headers: { authorization: `Bearer ${jeton}`, "content-type": "application/json" },
      body: methode === "GET" ? undefined : JSON.stringify({ refresh_token: corps }),
      signal: AbortSignal.timeout(1_500),
    }).then(
      (r) => r.status,
      (erreur) => (erreur.name === "TimeoutError" ? "sans réponse" : "coupé"),
    );
  const ECRITURE = ["PATCH", "/api/dossiers/00000000-0000-0000-0000-000000000000"];
  const CAS = [
    ["normal", "GET", "/health", 200],
    ["coupe", "GET", "/health", "coupé"],
    ["ecritures401", ...ECRITURE, 401],
    ["ecritures401", "GET", "/health", 200],
    ["rafraichir401", "POST", RAFRAICHIR, 401],
    ["rafraichir401", "GET", "/health", 200],
    ["rafraichir403", "POST", RAFRAICHIR, 403],
    ["redirige307", "POST", RAFRAICHIR, 307],
    ["fige", "GET", "/health", "sans réponse"],
  ];
  const repere = relais.repere();
  for (const [mode, methode, chemin, attendu] of CAS) {
    relais.passer(mode, { vers });
    const obtenu = await appeler(methode, chemin);
    if (obtenu !== attendu) throw new Error(`relais, mode ${mode}, ${methode} ${chemin} : ${String(obtenu)} au lieu de ${String(attendu)}`);
  }
  relais.passer("normal");
  const note = JSON.stringify(relais.depuis(repere));
  if (note.includes(jeton) || note.includes(jeton.split(".")[2]) || note.includes(corps)) throw new Error("le journal du relais garde un corps ou un jeton");
}

export const estRenouvellement = (t) => t.chemin === RAFRAICHIR && t.methode === "POST";
export const estSynchro = (t) => t.chemin.startsWith("/sync");
export const estEnvoi = (t) => estEcriture(t.methode, t.chemin);

/** Serveur étranger au cabinet. Note le nombre de requêtes, et si l'une portait un jeton de rafraîchissement ou d'accès. */
export async function creerFauxServeur() {
  const vu = { requetes: 0, avecJeton: 0, chemins: [] };
  const serveur = createServer((requete, reponse) => {
    vu.requetes += 1;
    vu.chemins.push(`${requete.method} ${requete.url.split("?")[0]}`);
    let corps = "";
    requete.on("data", (bloc) => (corps += bloc));
    requete.on("end", () => {
      // Le contenu n'est qu'examiné ici : ni gardé, ni écrit.
      if (/refresh|"[\w-]{8,}\.[\w-]{8,}\.[\w-]+"/iu.test(corps) || /[?&][^=]*token=/iu.test(requete.url) || requete.headers.authorization !== undefined) vu.avecJeton += 1;
      reponse.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "*" });
      reponse.end("{}");
    });
  });
  await new Promise((resolve) => serveur.listen(0, "127.0.0.1", resolve));
  return {
    vu,
    url: `http://127.0.0.1:${serveur.address().port}`,
    fermer() {
      serveur.closeAllConnections();
      serveur.close();
    },
  };
}
