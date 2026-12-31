#!/usr/bin/env node
/**
 * Recette S2 (minimal) — connexion HTTP + TOTP + JWKS, sans UI poste.
 * Prérequis : instance S1 up (`node tests/recette/s1.mjs` ou compose), `.env` avec SECRETS_CHIFFREMENT_KEY.
 */
import { createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const motDePasseRefuse = "mot-de-passe-qui-ne-convient-pas";
const demoEmail = process.env.LEGALOS_DEMO_EMAIL ?? "demo@cabinet-fictif.example";
const demoPassword = process.env.LEGALOS_DEMO_PASSWORD ?? "MotDePasseDemo123!";
const totpSecretB32 =
  process.env.LEGALOS_DEMO_TOTP_SECRET_BASE32 ?? "MFRGG43FMZQXIZLTMVRXG43FNZQXIZLTO";
const apiPort = process.env.API_HOST_PORT ?? "8080";
const baseUrl = process.env.LEGALOS_API_URL ?? `http://127.0.0.1:${apiPort}`;

function base32Decode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = input.replace(/=+$/, "").toUpperCase();
  let bits = "";
  for (const c of cleaned) {
    const val = alphabet.indexOf(c);
    if (val < 0) throw new Error(`base32 invalide: ${c}`);
    bits += val.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

function totpNow(secretBase32, step = 30, digits = 6) {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(Date.now() / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 10 ** digits).padStart(digits, "0");
}

function fail(msg) {
  console.error(`s2: FAIL — ${msg}`);
  process.exit(1);
}

const health = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(15_000) });
if (!health.ok) fail(`GET /health → ${health.status}`);

const connexion = await fetch(`${baseUrl}/auth/connexion`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: demoEmail,
    password: demoPassword,
    nom_appareil: "recette-s2",
  }),
  signal: AbortSignal.timeout(15_000),
});
if (!connexion.ok) fail(`POST /auth/connexion → ${connexion.status}`);
const connexionBody = await connexion.json();
if (!connexionBody.totp_requis || !connexionBody.session_token) {
  fail("réponse connexion sans totp_requis/session_token");
}

const verify = await fetch(`${baseUrl}/auth/totp/verifier`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    session_token: connexionBody.session_token,
    code_totp: totpNow(totpSecretB32),
  }),
  signal: AbortSignal.timeout(15_000),
});
if (!verify.ok) fail(`POST /auth/totp/verifier → ${verify.status}`);
const tokens = await verify.json();
if (!tokens.access_token || !tokens.refresh_token) {
  fail("jetons absents après TOTP");
}

const jwks = await fetch(`${baseUrl}/auth/jwks`, { signal: AbortSignal.timeout(15_000) });
if (!jwks.ok) fail(`GET /auth/jwks → ${jwks.status}`);
const jwksBody = await jwks.json();
if (!Array.isArray(jwksBody.keys) || jwksBody.keys.length === 0) {
  fail("JWKS vide");
}

const accessParts = tokens.access_token.split(".");
if (accessParts.length !== 3) fail("access_token JWT mal formé");
const headerJson = JSON.parse(Buffer.from(accessParts[0], "base64url").toString("utf8"));
if (headerJson.alg !== "RS256") fail(`JWT alg attendu RS256, reçu ${headerJson.alg ?? "?"}`);
const kid = headerJson.kid;
if (!kid) fail("JWT sans kid");
if (!jwksBody.keys.some((k) => k.kid === kid && k.alg === "RS256")) {
  fail("kid du JWT absent du JWKS");
}
const payloadJson = JSON.parse(Buffer.from(accessParts[1], "base64url").toString("utf8"));
const expectedAud = process.env.JWT_AUDIENCE ?? "legalos-powersync";
if (payloadJson.aud !== expectedAud) {
  fail(`JWT aud attendu ${expectedAud}, reçu ${payloadJson.aud ?? "?"}`);
}

const mauvaisMotDePasse = await fetch(`${baseUrl}/auth/connexion`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: demoEmail,
    password: motDePasseRefuse,
    nom_appareil: "recette-s2-refus",
  }),
  signal: AbortSignal.timeout(15_000),
});
if (mauvaisMotDePasse.status !== 401) {
  fail(`un mot de passe faux doit répondre 401, reçu ${mauvaisMotDePasse.status}`);
}
const refus = await mauvaisMotDePasse.json();
if (refus.message !== "Identifiants invalides") {
  fail(`le refus ne doit pas distinguer l'adresse du mot de passe, reçu ${refus.message ?? "?"}`);
}

const codesReponse = await fetch(`${baseUrl}/auth/codes-secours`, {
  method: "POST",
  headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
  body: JSON.stringify({ mot_de_passe: demoPassword, code_totp: totpNow(totpSecretB32) }),
  signal: AbortSignal.timeout(15_000),
});
if (!codesReponse.ok) fail(`POST /auth/codes-secours → ${codesReponse.status}`);
const codesCorps = await codesReponse.json();
if (!Array.isArray(codesCorps.codes) || codesCorps.codes.length !== 10) {
  fail("dix codes de secours attendus, affichés une seule fois");
}

const deuxieme = await fetch(`${baseUrl}/auth/connexion`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: demoEmail,
    password: demoPassword,
    nom_appareil: "recette-s2",
  }),
  signal: AbortSignal.timeout(15_000),
});
if (!deuxieme.ok) fail(`deuxième connexion → ${deuxieme.status}`);
const sessionSecours = (await deuxieme.json()).session_token;
const secours = await fetch(`${baseUrl}/auth/totp/secours`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ session_token: sessionSecours, code: codesCorps.codes[0] }),
  signal: AbortSignal.timeout(15_000),
});
if (!secours.ok) fail(`POST /auth/totp/secours → ${secours.status}`);

const troisieme = await fetch(`${baseUrl}/auth/connexion`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    email: demoEmail,
    password: demoPassword,
    nom_appareil: "recette-s2",
  }),
  signal: AbortSignal.timeout(15_000),
});
if (!troisieme.ok) fail(`troisième connexion → ${troisieme.status}`);
const sessionRejeu = (await troisieme.json()).session_token;
const rejeu = await fetch(`${baseUrl}/auth/totp/secours`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ session_token: sessionRejeu, code: codesCorps.codes[0] }),
  signal: AbortSignal.timeout(15_000),
});
if (rejeu.status !== 401) fail(`un code de secours déjà utilisé doit répondre 401, reçu ${rejeu.status}`);

const journaux = spawnSync("docker", ["logs", "--since", "5m", "legalos-instance-api-1"], {
  encoding: "utf8",
});
const texteJournaux = `${journaux.stdout ?? ""}\n${journaux.stderr ?? ""}`;
if (journaux.status !== 0) fail("journaux de l'instance illisibles");
if (texteJournaux.includes(motDePasseRefuse) || texteJournaux.includes(demoPassword)) {
  fail("un mot de passe apparaît dans les journaux de l'instance");
}

const utilisateurSql = process.env.POSTGRES_USER ?? "legalos";
const baseSql = process.env.POSTGRES_DB ?? "legalos";
const hash = spawnSync(
  "docker",
  [
    "exec",
    "legalos-instance-postgres-1",
    "psql",
    "-U",
    utilisateurSql,
    "-d",
    baseSql,
    "-tAc",
    `SELECT password_hash FROM utilisateurs WHERE email = '${demoEmail.replaceAll("'", "")}'`,
  ],
  { encoding: "utf8" },
);
if (hash.status !== 0) fail("lecture du hash impossible");
const stocke = (hash.stdout ?? "").trim();
if (!stocke.startsWith("$argon2")) fail("le mot de passe n'est pas stocké sous forme de hash");
if (stocke.includes(demoPassword) || stocke.includes(motDePasseRefuse)) {
  fail("le mot de passe en clair est dans la base");
}

const stockage = readFileSync(join(root, "apps/poste/src/lib/session/storage.ts"), "utf8");
if (/password/i.test(stockage)) fail("le stockage de session du poste mentionne un mot de passe");

console.log("s2: OK");
