import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { assurerJetonAcces, refusSansJeton } from "./rafraichir.ts";
import { loadSessionTokens, oublierJetonAcces, saveAccessToken } from "./storage.ts";
import { installerTauriFictif, type AppelTauri } from "../../__tests__/tauri.ts";

function jeton(exp: number, marque = "a"): string {
  return `e30.${Buffer.from(JSON.stringify({ exp, marque })).toString("base64url")}.sig`;
}

const VALIDE = jeton(4_000_000_000);
const EXPIRE = jeton(1);
const enMemoire = () => loadSessionTokens().accessToken;

describe("renouvellement du jeton d'accès", () => {
  let appels: AppelTauri[] = [];
  let repondre: () => unknown = () => VALIDE;

  beforeEach(() => {
    oublierJetonAcces();
    repondre = () => VALIDE;
    appels = installerTauriFictif(() => repondre());
  });

  it("le Rust renouvelle seul : la commande ne reçoit aucune adresse", async () => {
    assert.equal(await assurerJetonAcces(), VALIDE);
    assert.deepEqual(appels, [{ commande: "rafraichir_acces", args: {} }]);
    assert.equal(enMemoire(), VALIDE);
    assert.equal(await assurerJetonAcces(), VALIDE);
    assert.equal(appels.length, 1, "un jeton valable n'est pas redemandé");
  });

  it("les demandes simultanées partagent le même renouvellement", async () => {
    await Promise.all([assurerJetonAcces(), assurerJetonAcces(true)]);
    assert.equal(appels.length, 1);
  });

  it("sans session (codes du Rust) : le jeton en mémoire est oublié", async () => {
    for (const code of ["jeton_refuse", "session_fermee", "session_verrouillee"]) {
      saveAccessToken(EXPIRE);
      repondre = () => Promise.reject(code);
      assert.equal(await assurerJetonAcces(), null, code);
      assert.equal(enMemoire(), null, code);
    }
  });

  it("sans jeton hors ligne : dit l'instance injoignable, n'invite pas à se reconnecter", async () => {
    repondre = () => Promise.reject("indisponible");
    assert.equal(await assurerJetonAcces(), null);
    assert.deepEqual(refusSansJeton(), { statut: 0, message: "L'instance est injoignable." });
    repondre = () => Promise.reject("jeton_refuse");
    assert.equal(await assurerJetonAcces(), null);
    assert.equal(refusSansJeton().statut, 401);
    assert.match(refusSansJeton().message, /Reconnectez-vous/u);
    repondre = () => VALIDE;
    await assurerJetonAcces();
    assert.equal(refusSansJeton().statut, 0);
  });

  it("essai négatif : une panne n'est pas un refus, le jeton en mémoire reste", async () => {
    for (const code of ["indisponible", "trousseau", "jeton de rafraîchissement révoqué", "absent"]) {
      saveAccessToken(EXPIRE);
      repondre = () => Promise.reject(code);
      assert.equal(await assurerJetonAcces(), EXPIRE, code);
      assert.equal(enMemoire(), EXPIRE, code);
    }
  });

  it("essai négatif : une réponse arrivée après le verrou n'est pas rangée", async () => {
    let livrer: (valeur: string) => void = () => {};
    repondre = () =>
      new Promise<string>((resolve) => {
        livrer = resolve;
      });
    const tardif = assurerJetonAcces();
    await new Promise((r) => setTimeout(r, 0));
    oublierJetonAcces();
    livrer(VALIDE);
    assert.equal(await tardif, null);
    assert.equal(enMemoire(), null);
  });

  it("essai négatif : un refus tardif n'efface pas le jeton de la nouvelle session", async () => {
    let refuser: (code: string) => void = () => {};
    repondre = () =>
      new Promise<string>((_, reject) => {
        refuser = reject;
      });
    const tardif = assurerJetonAcces();
    await new Promise((r) => setTimeout(r, 0));
    oublierJetonAcces();
    saveAccessToken(VALIDE);
    refuser("jeton_refuse");
    assert.equal(await tardif, null);
    assert.equal(enMemoire(), VALIDE);
  });
});
