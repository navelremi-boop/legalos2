import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { banc, empreinte } from "../__tests__/instance.ts";
import { renvoyerModification, renvoyerVersionDepuisCache } from "./renvoyerDocument.ts";

const DOCUMENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("renvoi d'un document modifié", () => {
  let poste = banc();

  beforeEach(() => {
    poste = banc();
    poste.cache.set(DOCUMENT, "modifié");
    poste.references.set(DOCUMENT, { empreinte: empreinte("v1"), numero: 1 });
    poste.versions.set("v1", { empreinte: empreinte("v1"), numero: 1, parent: null });
  });
  afterEach(() => {
    poste.fin();
  });

  const marques = () => poste.appels.filter((a) => a.commande === "marquer_document_scelle");
  const preparations = () => poste.requetes.filter((r) => r.chemin.endsWith("/versions"));

  it("part de la version dont le fichier est issu, et marque le scellement avec l'empreinte et le numéro rendus", async () => {
    assert.equal((await renvoyerModification(DOCUMENT))?.numero, 2);
    assert.deepEqual(preparations()[0]?.corps, { base_numero: 1 });
    assert.deepEqual(marques()[0]?.args, {
      documentId: DOCUMENT,
      empreinte: empreinte("modifié"),
      numero: 2,
    });
  });

  it("deux enregistrements rapprochés ne créent qu'une version", async () => {
    const [premier, second] = await Promise.all([renvoyerModification(DOCUMENT), renvoyerModification(DOCUMENT)]);
    assert.equal(premier?.numero, 2);
    assert.equal(second, null);
    assert.equal(poste.requetes.length, 2);
  });

  it("essai négatif : rien ne part si l'instance a déjà ce contenu, ou si l'origine du fichier est inconnue", async () => {
    poste.cache.set(DOCUMENT, "v1");
    assert.equal(await renvoyerModification(DOCUMENT), null);
    assert.equal(await renvoyerVersionDepuisCache(DOCUMENT, 1), null);
    poste.references.delete(DOCUMENT);
    assert.equal(await renvoyerModification(DOCUMENT), null);
    assert.equal(poste.requetes.length, 0);
  });

  it("essai négatif : un scellement refusé n'est pas marqué, et l'essai suivant repart", async () => {
    poste.pannes.avant = ({ chemin }) => (chemin.endsWith("/sceller") ? new Response(null, { status: 503 }) : null);
    await assert.rejects(renvoyerModification(DOCUMENT), /scellement 503/u);
    assert.equal(marques().length, 0);
    poste.pannes.avant = () => null;
    assert.equal((await renvoyerModification(DOCUMENT))?.numero, 2);
    assert.equal(marques().length, 1);
  });

  it("scellement réussi dont la réponse se perd : la même version est redemandée, aucune autre n'est créée", async () => {
    poste.pannes.reponsePerdue = ({ chemin }) => chemin.endsWith("/sceller");
    await assert.rejects(renvoyerModification(DOCUMENT));
    poste.pannes.reponsePerdue = () => false;
    assert.equal((await renvoyerModification(DOCUMENT))?.numero, 2);
    assert.equal(preparations().length, 1);
    assert.equal(poste.versions.size, 2);
    assert.equal(await renvoyerModification(DOCUMENT), null);
  });

  it("réponse perdue, puis nouvelle modification : elle part de la version confirmée, sans fausse divergence", async () => {
    poste.pannes.reponsePerdue = ({ chemin }) => chemin.endsWith("/sceller");
    await assert.rejects(renvoyerModification(DOCUMENT));
    poste.pannes.reponsePerdue = () => false;
    poste.cache.set(DOCUMENT, "modifié encore");
    assert.equal((await renvoyerModification(DOCUMENT))?.numero, 3);
    assert.deepEqual(
      poste.versionsScellees().map((v) => v.parent),
      [null, 1, 2],
    );
  });

  it("version préparée dont le contenu n'est jamais arrivé : une autre est préparée", async () => {
    poste.pannes.depot = "dépôt : connexion coupée";
    await assert.rejects(renvoyerModification(DOCUMENT));
    poste.pannes.depot = null;
    assert.notEqual(await renvoyerModification(DOCUMENT), null);
    assert.equal(poste.versions.size, 2);
  });

  it("chaque requête est bornée dans le temps", async () => {
    const signaux: unknown[] = [];
    const suivant = globalThis.fetch;
    globalThis.fetch = ((url: string, init: RequestInit) => {
      signaux.push(init.signal);
      return suivant(url, init);
    }) as typeof fetch;
    await renvoyerModification(DOCUMENT);
    assert.equal(signaux.length, 2);
    assert.ok(signaux.every((signal) => signal instanceof AbortSignal));
  });
});
