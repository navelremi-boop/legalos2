#!/usr/bin/env node
/**
 * J2 — parcours poste : auth réelle, pas de sync simulée dans FirstLaunchFlow.
 * (Sync PowerSync initiale = J3 ; voir apps/poste/src/sync/initialSync.ts.)
 * L'adresse et les jetons ne sont rangés qu'après l'ouverture de la session par le Rust.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const flowPath = join(root, "apps/poste/src/onboarding/FirstLaunchFlow.tsx");

function fail(msg) {
  console.error(`j2-onboarding-scope: FAIL — ${msg}`);
  process.exit(1);
}

const lire = (chemin) => readFileSync(join(root, "apps/poste/src", chemin), "utf8");
const src = readFileSync(flowPath, "utf8");

/** Écarts du parcours de connexion : ce qu'il doit appeler, et ce qu'il ne doit pas faire lui-même. */
function ecartsParcours(source) {
  const ecarts = [];
  if (/runInitialSync|from\s+["']@\/sync\/initialSync["']/.test(source)) {
    ecarts.push("ne doit pas invoquer runInitialSync (sync = J3)");
  }
  for (const appel of ["connexion(", "verifierTotp(", "onOuvrir("]) {
    if (!source.includes(appel)) ecarts.push(`doit appeler ${appel}) (parcours instance → TOTP → session)`);
  }
  if (/saveInstanceUrl|saveAccessToken|saveAccountEmail|localStorage|keyring_/.test(source)) {
    ecarts.push("range l'adresse ou un jeton avant l'ouverture de la session");
  }
  return ecarts;
}

for (const ecart of ecartsParcours(src)) fail(`FirstLaunchFlow ${ecart}`);
for (const [nom, fautif] of [
  ["adresse rangée à la saisie", `${src}\nsaveInstanceUrl(url);`],
  ["session jamais ouverte", src.replaceAll("onOuvrir(", "ignorer(")],
  ["double authentification sautée", src.replaceAll("verifierTotp(", "ignorer(")],
]) {
  if (ecartsParcours(fautif).length !== 1) fail(`essai négatif muet : ${nom}`);
}

const app = lire("App.tsx");
if (!app.includes("onOuvrir={ouvrirSessionDuPoste}")) fail("App ne branche pas FirstLaunchFlow sur ouvrirSessionDuPoste");
const poste = lire("session/sessionDuPoste.ts");
for (const appel of ["await ouvrirSession({", "demanderOuverture(", "saveInstanceUrl(", "saveAccessToken("]) {
  if (!poste.includes(appel)) fail(`sessionDuPoste doit appeler ${appel}`);
}
if (!/invoke<Ouverture>\("ouvrir_session"/.test(lire("lib/session/commandes.ts"))) {
  fail("la session n'est pas ouverte par la commande ouvrir_session du Rust");
}

console.log("j2-onboarding-scope: OK");
