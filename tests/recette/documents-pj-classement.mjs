#!/usr/bin/env node
/**
 * Pièces jointes classées depuis un mail : vrais octets dans la sous-chemise du modèle
 * (ou racine si la cible a disparu). Appelé depuis documents-classeur.mjs.
 * GreenMail (SMTP/IMAP) + API réelle. Pas de contenu de mail dans les journaux.
 */
import { createHash, randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { demoAccessToken } from "./lib/demo-auth.mjs";
import { sleep, sqlServeur } from "./lib/poste-session.mjs";

const instance =
  process.env.LEGALOS_CLASSEUR_INSTANCE_URL ??
  process.env.LEGALOS_INSTANCE_URL ??
  "http://127.0.0.1:8088";
const api = `${instance}/api`;
const smtpHost = process.env.LEGALOS_SMTP_HOST ?? "127.0.0.1";
const smtpPort = Number(process.env.LEGALOS_SMTP_PORT ?? "13025");
const boite = "demo@cabinet.example";

function fail(message) {
  console.error(`documents-pj-classement: FAIL — ${message}`);
  process.exit(1);
}

function ok(message) {
  console.log(`documents-pj-classement: ${message}`);
}

function empreinte(octets) {
  return createHash("sha256").update(octets).digest("hex");
}

async function json(chemin, jeton, methode = "GET", corps) {
  const reponse = await fetch(`${api}${chemin}`, {
    method: methode,
    headers: {
      authorization: `Bearer ${jeton}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: corps === undefined ? undefined : JSON.stringify(corps),
    signal: AbortSignal.timeout(120_000),
  });
  const texte = await reponse.text();
  let corpsJson = null;
  if (texte !== "") {
    try {
      corpsJson = JSON.parse(texte);
    } catch {
      corpsJson = null;
    }
  }
  return { status: reponse.status, texte, corps: corpsJson };
}

function envoyerSmtpAvecPieces({ de, a, objet, messageId, texte, pieces }) {
  const boundary = `limite-pj-${randomUUID().slice(0, 8)}`;
  const parties = [
    `From: ${de}`,
    `To: ${a}`,
    `Subject: ${objet}`,
    `Message-ID: ${messageId}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset=utf-8`,
    ``,
    texte,
  ];
  for (const piece of pieces) {
    parties.push(
      `--${boundary}`,
      `Content-Type: ${piece.type}; name="${piece.nom}"`,
      `Content-Disposition: attachment; filename="${piece.nom}"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      piece.octets.toString("base64"),
    );
  }
  parties.push(`--${boundary}--`, ``);
  const brut = parties.join("\r\n");

  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: smtpHost, port: smtpPort });
    socket.setTimeout(20_000, () => {
      socket.destroy();
      reject(new Error("SMTP timeout"));
    });
    socket.on("error", reject);
    let buffer = "";
    const reponses = [];
    /** @type {((ligne: string) => void) | null} */
    let attente = null;
    const livrer = (ligne) => {
      if (attente) {
        const suite = attente;
        attente = null;
        suite(ligne);
      } else {
        reponses.push(ligne);
      }
    };
    const reponseSuivante = () => {
      const deja = reponses.shift();
      if (deja !== undefined) return Promise.resolve(deja);
      return new Promise((res) => {
        attente = res;
      });
    };
    const exiger = async (prefixe) => {
      const ligne = await reponseSuivante();
      if (!ligne.startsWith(prefixe)) {
        socket.destroy();
        throw new Error(`SMTP attendait ${prefixe}, reçu ${ligne}`);
      }
      return ligne;
    };
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      while (buffer.includes("\n")) {
        const nl = buffer.indexOf("\n");
        const ligne = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (ligne.length >= 4 && ligne[3] === "-") continue;
        if (/^\d{3}( |$)/.test(ligne)) livrer(ligne);
      }
    });
    (async () => {
      await exiger("220");
      socket.write("EHLO legalos.test\r\n");
      await exiger("250");
      socket.write(`MAIL FROM:<${de}>\r\n`);
      await exiger("250");
      socket.write(`RCPT TO:<${boite}>\r\n`);
      await exiger("250");
      socket.write("DATA\r\n");
      await exiger("354");
      socket.write(brut);
      socket.write("\r\n.\r\n");
      await exiger("250");
      socket.write("QUIT\r\n");
      socket.end();
      resolve();
    })().catch(reject);
  });
}

async function attendreMessage(messageId, jeton, maxMs = 90_000) {
  const debut = Date.now();
  while (Date.now() - debut < maxMs) {
    await json("/messagerie/classement/relever", jeton, "POST");
    const id = (
      await sqlServeur(
        `SELECT id::text FROM messages WHERE message_id = '${messageId}' LIMIT 1`,
      )
    ).trim();
    if (id !== "") {
      const pieces = (
        await sqlServeur(`SELECT COALESCE(pieces_texte, '') FROM messages WHERE id = '${id}'`)
      ).trim();
      if (pieces.includes("Piece-A") || pieces.includes("Piece-B") || pieces.includes("Piece-C") || pieces.includes("Piece-D")) {
        return id;
      }
      // Relève faite ; pièces parfois un tick plus tard.
      await sleep(800);
      const pieces2 = (
        await sqlServeur(`SELECT COALESCE(pieces_texte, '') FROM messages WHERE id = '${id}'`)
      ).trim();
      if (pieces2 !== "") return id;
    }
    await sleep(1_500);
  }
  fail(`message non relevé (id technique masqué)`);
}

/**
 * @param {{ jeton?: string, dossierId?: string }} [opts]
 */
export async function prouverPiecesJointesClassees(opts = {}) {
  const sante = await fetch(`${instance}/health`).catch(() => null);
  if (!sante?.ok) fail("instance injoignable");

  const jeton = opts.jeton ?? (await demoAccessToken(api, "documents-pj-classement"));

  let dossierId = opts.dossierId;
  if (!dossierId) {
    dossierId = randomUUID();
    const cree = await json("/dossiers", jeton, "POST", {
      id: dossierId,
      idempotence_cle: `${dossierId}:dossier-pj`,
      nom: "Dossier PJ classement fictif",
      chemise: "kraft",
      juridiction: "TJ de Lyon",
      numero_rg: `RG${String(Date.now()).slice(-6)}`,
      restreint: false,
      type_dossier: "contentieux",
    });
    if (cree.status !== 200 && cree.status !== 201) {
      fail(`POST dossier → ${cree.status} ${cree.texte.slice(0, 200)}`);
    }
  }

  const modeles = await json("/modeles-arborescence", jeton, "GET");
  if (modeles.status !== 200) fail(`GET modeles → ${modeles.status}`);
  const contentieux = modeles.corps.find((m) => m.type_dossier === "contentieux");
  if (!contentieux?.repertoire_pieces_jointes_id) {
    fail("modèle Contentieux sans repertoire_pieces_jointes_id");
  }
  const pjModeleId = contentieux.repertoire_pieces_jointes_id;
  const repertoirePj = (
    await sqlServeur(
      `SELECT id::text FROM repertoires
       WHERE dossier_id = '${dossierId}' AND origine_modele_sous_chemise_id = '${pjModeleId}'
         AND supprime_le IS NULL LIMIT 1`,
    )
  ).trim();
  if (repertoirePj === "") fail("sous-chemise PJ absente sur le dossier contentieux");

  const octetsA = Buffer.from("contenu-fictif-piece-a-classement-legalos");
  const octetsB = Buffer.from("contenu-fictif-piece-b-classement-legalos-plus-long");
  const octetsC = Buffer.from("contenu-fictif-piece-c-apres-corbeille");
  const octetsD = Buffer.from("contenu-fictif-piece-d-racine");
  const empA = empreinte(octetsA);
  const empB = empreinte(octetsB);
  const empC = empreinte(octetsC);
  const empD = empreinte(octetsD);
  const mid1 = `<pj-deux-${randomUUID().slice(0, 8)}@legalos.test>`;

  await envoyerSmtpAvecPieces({
    de: "tiers@example.com",
    a: boite,
    objet: `Pieces classees ${dossierId.slice(0, 8)}`,
    messageId: mid1,
    texte: "corps fictif sans donnee personnelle",
    pieces: [
      { nom: "Piece-A.txt", type: "text/plain", octets: octetsA },
      { nom: "Piece-B.txt", type: "text/plain", octets: octetsB },
    ],
  });

  const messageId1 = await attendreMessage(mid1, jeton);
  const classer1 = await json(`/messagerie/messages/${messageId1}/classer`, jeton, "POST", {
    dossier_id: dossierId,
  });
  if (classer1.status !== 200) {
    fail(`classer mail 1 → ${classer1.status} ${classer1.texte.slice(0, 240)}`);
  }

  const docs1 = (
    await sqlServeur(
      `SELECT d.nom || '|' || v.empreinte || '|' || v.taille::text || '|' || COALESCE(d.repertoire_id::text, '')
       FROM documents d
       INNER JOIN document_versions v ON v.document_id = d.id AND v.numero = 1
       WHERE d.dossier_id = '${dossierId}'
         AND d.nom IN ('Piece-A.txt', 'Piece-B.txt')
         AND d.supprime_le IS NULL
       ORDER BY d.nom`,
    )
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  if (docs1.length !== 2) {
    fail(`attendu 2 documents PJ, reçu ${docs1.length}`);
  }
  const parNom = Object.fromEntries(
    docs1.map((l) => {
      const [nom, emp, taille, rep] = l.split("|");
      return [nom, { emp, taille: Number(taille), rep }];
    }),
  );
  if (parNom["Piece-A.txt"]?.emp !== empA || parNom["Piece-A.txt"]?.taille !== octetsA.length) {
    fail(`empreinte Piece-A incorrecte`);
  }
  if (parNom["Piece-B.txt"]?.emp !== empB || parNom["Piece-B.txt"]?.taille !== octetsB.length) {
    fail(`empreinte Piece-B incorrecte`);
  }
  if (parNom["Piece-A.txt"]?.rep !== repertoirePj || parNom["Piece-B.txt"]?.rep !== repertoirePj) {
    fail(`PJ pas dans la sous-chemise modèle`);
  }
  if (parNom["Piece-A.txt"]?.taille === 0 || parNom["Piece-B.txt"]?.taille === 0) {
    fail("document à 0 octet interdit");
  }
  ok(`deux PJ classées dans sous-chemise (empreintes ${empA.slice(0, 8)}… / ${empB.slice(0, 8)}…)`);

  // Renommer, déplacer, mettre à la corbeille → prochain dépôt à la racine.
  let rev = Number(
    (await sqlServeur(`SELECT revision FROM repertoires WHERE id = '${repertoirePj}'`)).trim(),
  );
  const renom = await json(`/repertoires/${repertoirePj}`, jeton, "PATCH", {
    base_revision: rev,
    idempotence_cle: randomUUID(),
    nom: "PJ renommee fictive",
  });
  if (renom.status !== 200) fail(`renommer PJ → ${renom.status} ${renom.texte.slice(0, 160)}`);
  rev = Number(
    (await sqlServeur(`SELECT revision FROM repertoires WHERE id = '${repertoirePj}'`)).trim(),
  );
  const parentCible = (
    await sqlServeur(
      `SELECT id::text FROM repertoires
       WHERE dossier_id = '${dossierId}' AND parent_id IS NULL AND supprime_le IS NULL
         AND id <> '${repertoirePj}'
       ORDER BY ordre LIMIT 1`,
    )
  ).trim();
  if (parentCible !== "") {
    const move = await json(`/repertoires/${repertoirePj}`, jeton, "PATCH", {
      base_revision: rev,
      idempotence_cle: randomUUID(),
      parent_id: parentCible,
    });
    if (move.status !== 200) fail(`déplacer PJ → ${move.status} ${move.texte.slice(0, 160)}`);
  }
  const corbeille = await json(`/repertoires/${repertoirePj}/corbeille`, jeton, "POST", {
    idempotence_cle: randomUUID(),
  });
  if (corbeille.status !== 200) {
    fail(`corbeille PJ → ${corbeille.status} ${corbeille.texte.slice(0, 160)}`);
  }
  ok("sous-chemise PJ renommée, déplacée, mise à la corbeille");

  const mid2 = `<pj-racine-${randomUUID().slice(0, 8)}@legalos.test>`;
  await envoyerSmtpAvecPieces({
    de: "tiers@example.com",
    a: boite,
    objet: `Piece racine ${dossierId.slice(0, 8)}`,
    messageId: mid2,
    texte: "corps fictif 2",
    pieces: [
      { nom: "Piece-C.txt", type: "text/plain", octets: octetsC },
      { nom: "Piece-D.txt", type: "text/plain", octets: octetsD },
    ],
  });
  const messageId2 = await attendreMessage(mid2, jeton);
  const classer2 = await json(`/messagerie/messages/${messageId2}/classer`, jeton, "POST", {
    dossier_id: dossierId,
  });
  if (classer2.status !== 200) {
    fail(`classer mail 2 → ${classer2.status} ${classer2.texte.slice(0, 240)}`);
  }

  const docs2 = (
    await sqlServeur(
      `SELECT d.nom || '|' || v.empreinte || '|' || COALESCE(d.repertoire_id::text, '') || '|' || v.taille::text
       FROM documents d
       INNER JOIN document_versions v ON v.document_id = d.id AND v.numero = 1
       WHERE d.dossier_id = '${dossierId}'
         AND d.nom IN ('Piece-C.txt', 'Piece-D.txt')
         AND d.supprime_le IS NULL
       ORDER BY d.nom`,
    )
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  if (docs2.length !== 2) fail(`attendu 2 docs à la racine, reçu ${docs2.length}`);
  for (const ligne of docs2) {
    const [nom, emp, rep, taille] = ligne.split("|");
    if (rep !== "") fail(`${nom} devrait être à la racine`);
    if (Number(taille) === 0) fail(`${nom} à 0 octet`);
    if (nom === "Piece-C.txt" && emp !== empC) fail(`empreinte Piece-C incorrecte`);
    if (nom === "Piece-D.txt" && emp !== empD) fail(`empreinte Piece-D incorrecte`);
  }
  ok(`deux PJ après corbeille → racine (empreintes ${empC.slice(0, 8)}… / ${empD.slice(0, 8)}…)`);

  return {
    dossierId,
    empreintes: { a: empA, b: empB, c: empC, d: empD },
    repertoirePj,
  };
}

const estPrincipal = process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("documents-pj-classement.mjs");
if (estPrincipal) {
  await prouverPiecesJointesClassees();
  console.log("documents-pj-classement: OK");
}
