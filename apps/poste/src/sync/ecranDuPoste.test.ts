import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ecranDuPoste, litLaBase, type EcranPoste } from "./ecranDuPoste.ts";

type Entree = Parameters<typeof ecranDuPoste>[0];

const FERMEES = ["absente", "illisible", "effacement_inacheve"] as const;
const LECTURES = [null, false, true] as const;

function ecran(session: Entree["session"], baseSynchronisee: boolean | null, baseSuspendue = false): EcranPoste {
  return ecranDuPoste({ session, baseSynchronisee, baseSuspendue });
}

describe("écran du poste", () => {
  it("session ouverte et cabinet dans la base : la coque, sans attendre le seau ni le réseau", () => {
    assert.equal(ecran("ouverte", true), "coque");
  });

  it("session ouverte, cabinet pas encore reçu : la première synchronisation", () => {
    assert.equal(ecran("ouverte", false), "sync-initiale");
  });

  it("état ou base pas encore lus, ou base demandée par un effacement : rien n'est affiché", () => {
    for (const lue of LECTURES) assert.equal(ecran(null, lue), "attente");
    assert.equal(ecran("ouverte", null), "attente");
    for (const lue of LECTURES) assert.equal(ecran("ouverte", lue, true), "attente");
  });

  it("essai négatif : aucun autre état n'ouvre la coque, même avec des données locales", () => {
    for (const suspendue of [false, true]) {
      for (const lue of LECTURES) {
        for (const session of FERMEES) assert.equal(ecran(session, lue, suspendue), "connexion", session);
        assert.equal(ecran("verrouillee", lue, suspendue), "verrou");
      }
    }
  });

  it("essai négatif : un état inconnu demande la connexion", () => {
    assert.equal(ecran("autre" as Entree["session"], true), "connexion");
  });

  it("seules la coque et la première synchronisation lisent la base", () => {
    const tous: EcranPoste[] = ["attente", "connexion", "verrou", "sync-initiale", "coque"];
    assert.deepEqual(tous.filter(litLaBase), ["sync-initiale", "coque"]);
  });
});
