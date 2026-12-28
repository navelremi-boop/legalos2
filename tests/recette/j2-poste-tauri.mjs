/**
 * J2 — parcours réel de l'app Tauri : instance, identifiants, TOTP, session au trousseau.
 * La session doit encore être là après fermeture et redémarrage, et ouvrir la coque sans rien ressaisir ; fermée, elle ne
 * laisse rien au trousseau. Poste d'essai à identifiant propre : le poste de développement n'est jamais touché.
 * Ne journalise aucun secret.
 */
import { demoEmail, demoPassword, totpSecretB32 } from "./lib/demo-auth.mjs";
import { entreesPresentes } from "./lib/effacer-poste.mjs";
import { creerPosteEssai } from "./lib/poste-essai.mjs";
import { creerSession } from "./lib/poste-session.mjs";

const session = creerSession("j2-poste");
const { fail, ok, assurerInstance, marque } = session;
const poste = creerPosteEssai(session, {
  id: `jdeux${marque}`,
  port: process.env.LEGALOS_WEBVIEW_PORT ?? "9222",
  instance: session.instanceUrl,
  mode: "dev",
});

/** État que le Rust donne à l'interface : jamais de jeton ni de vérificateur. */
const etatSession = () => poste.js(`window.__TAURI_INTERNALS__.invoke("etat_session")`);

async function main() {
  await assurerInstance();
  poste.remettreAZero();

  await poste.demarrer();
  await poste.attendreEcran(["login"], 60_000, "écran de l'instance absent");
  const avant = await etatSession();
  if (avant.etat !== "absente" || entreesPresentes(poste.id).length > 0) fail(`session présente avant la connexion (${avant.etat})`);

  const refus = await poste.connecter({ email: demoEmail, password: demoPassword, secret: totpSecretB32, nomAppareil: `Poste recette J2 ${marque}` });
  if (refus !== null) fail(`connexion refusée : ${refus}`);
  await poste.attendreCoque();
  const ouverte = await etatSession();
  if (ouverte.etat !== "ouverte" || entreesPresentes(poste.id).join() !== "session") fail(`session absente après la connexion (${ouverte.etat})`);
  const cles = Object.keys(ouverte).sort().join();
  if (/jeton|token|verificateur|refresh/iu.test(cles) || /\$argon2|"eyJ/u.test(JSON.stringify(ouverte))) fail("etat_session rend un secret");
  ok("session enregistrée au trousseau");

  await poste.arreter();
  await poste.demarrer();
  await poste.attendreCoque();
  if ((await etatSession()).etat !== "ouverte") fail("la session a disparu après redémarrage");
  ok("session présente après fermeture et redémarrage, coque ouverte sans rien ressaisir");

  await poste.deconnecter();
  const apres = await etatSession();
  if (apres.etat !== "absente" || entreesPresentes(poste.id).length > 0) fail(`session présente après la déconnexion (${apres.etat})`);
  ok("OK — déconnexion : plus rien au trousseau");
}

try {
  await main();
} catch (err) {
  console.error(`j2-poste: FAIL — ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await poste.arreter();
  poste.remettreAZero();
  session.fermer();
}
