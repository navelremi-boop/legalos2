import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { operationsEnCours } from "../sync/ecrituresEnCours.ts";
import { conduireEnvoi, type EtapesEnvoi } from "./envoiMessage.ts";

function banc(changements: Partial<EtapesEnvoi> = {}) {
  const journal: string[] = [];
  const ecran = { present: true };
  const etapes: EtapesEnvoi = {
    enregistrer: () => {
      journal.push("enregistrer");
      return Promise.resolve();
    },
    attendreFile: () => Promise.resolve(true),
    assurerSurServeur: () => {
      journal.push("serveur");
      return Promise.resolve(null);
    },
    envoyer: () => {
      journal.push("envoyer");
      return Promise.resolve(null);
    },
    ...changements,
  };
  const envoyer = () =>
    conduireEnvoi({
      objet: "Conclusions",
      etapes,
      ecranPresent: () => ecran.present,
      afficher: (erreur) => journal.push(`écran : ${erreur}`),
      annoncer: (texte) => journal.push(`annonce : ${texte}`),
    });
  return { journal, ecran, envoyer };
}

describe("envoi d'un mail et fermeture de la session", () => {
  it("envoyer, verrouiller pendant l'attente de la file : la base se ferme, l'envoi continue", async () => {
    let fermerBase: (erreur: Error) => void = () => {};
    const { journal, ecran, envoyer } = banc({
      attendreFile: () =>
        new Promise((_, reject) => {
          fermerBase = reject;
        }),
    });
    const envoi = envoyer();
    assert.deepEqual(operationsEnCours(), ["mail"], "annoncé à la déconnexion, et le jeton est gardé");
    await new Promise((r) => setImmediate(r));
    ecran.present = false;
    fermerBase(new Error("base locale fermée"));
    assert.equal(await envoi, null);
    assert.deepEqual(journal, ["enregistrer", "serveur", "envoyer"]);
    assert.deepEqual(operationsEnCours(), []);
  });

  it("envoi manqué, écran parti : l'échec est annoncé au retour, avec l'objet et la cause", async () => {
    const { journal, ecran, envoyer } = banc({
      assurerSurServeur: () => Promise.resolve("La session a expiré. Reconnectez-vous."),
    });
    ecran.present = false;
    assert.notEqual(await envoyer(), null);
    assert.match(journal.at(-1) ?? "", /^annonce : .*« Conclusions » n'a pas été envoyé.*brouillons.*expiré/u);
    assert.ok(!journal.includes("envoyer"));
  });

  it("envoi manqué, écran présent : l'erreur s'y affiche ; une exception a aussi sa phrase", async () => {
    const refus = banc({ envoyer: () => Promise.resolve("Aucun destinataire.") });
    await refus.envoyer();
    assert.equal(refus.journal.at(-1), "écran : Aucun destinataire.");
    const casse = banc({ envoyer: () => Promise.reject(new Error("imprévu")) });
    assert.match((await casse.envoyer()) ?? "", /n'a pas pu se terminer/u);
    assert.deepEqual(operationsEnCours(), []);
  });
});
