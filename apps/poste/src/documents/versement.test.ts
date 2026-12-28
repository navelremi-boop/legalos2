import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { banc, empreinte } from "../__tests__/instance.ts";
import { installerStockageFictif } from "../__tests__/tauri.ts";
import { lireAttente } from "../modeles/attenteDepot.ts";
import { definirLectureFile } from "../sync/fileEcritures.ts";
import { installerProgramme } from "./programmeRejeu.ts";
import { creerRegistreRefus, refusDuPoste } from "./refusDocuments.ts";
import { renvoyerModification } from "./renvoyerDocument.ts";
import {
  mettreEnAttente,
  renommerEnAttente,
  reprendreDepots,
  retirerAttenteSansFichier,
  verserEnAttente,
} from "./versement.ts";

const ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const AUTRE = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("versement des documents en attente", () => {
  let poste = banc();
  let programmees = 0;
  let retirer = () => {};

  beforeEach(() => {
    installerStockageFictif();
    poste = banc();
    programmees = 0;
    retirer = installerProgramme({
      planifier: () => {
        programmees += 1;
      },
      lancer: () => {},
    });
    refusDuPoste.vider();
  });
  afterEach(() => {
    retirer();
    poste.fin();
  });

  const attendre = (id = ID, contenu = "origine", repertoireId: string | null = null) => {
    poste.cache.set(id, contenu);
    mettreEnAttente({
      documentId: id,
      dossierId: "dossier",
      nom: "Pièce 1.docx",
      empreinte: empreinte(contenu),
      chemin: "C:/cache/x",
      repertoireId,
    });
  };

  it("dépose, scelle, marque la version rendue, puis oublie l'attente", async () => {
    attendre();
    assert.equal(programmees, 1, "toute mise en attente programme une reprise");
    assert.deepEqual(await verserEnAttente(ID), { etat: "verse" });
    assert.deepEqual(poste.references.get(ID), { empreinte: empreinte("origine"), numero: 1 });
    assert.deepEqual(lireAttente(localStorage), []);
  });

  it("version 1 déjà scellée, réponse perdue, puis fichier modifié : la modification part en version 2", async () => {
    attendre();
    poste.pannes.reponsePerdue = ({ chemin }) => chemin.endsWith("/sceller");
    assert.deepEqual(await verserEnAttente(ID), { etat: "differe" });
    poste.pannes.reponsePerdue = () => false;
    poste.cache.set(ID, "modifié dans Word");

    assert.equal(await reprendreDepots(), 1);
    assert.deepEqual(poste.references.get(ID), { empreinte: empreinte("origine"), numero: 1 }, "pas le contenu modifié");
    assert.equal((await renvoyerModification(ID))?.numero, 2);
    assert.deepEqual(
      poste.versionsScellees().map((v) => [v.empreinte, v.parent]),
      [
        [empreinte("origine"), null],
        [empreinte("modifié dans Word"), 1],
      ],
    );
  });

  it("objet déposé mais pas scellé, puis fichier modifié : le contenu déposé est scellé, la modification suit", async () => {
    attendre();
    poste.pannes.avant = ({ chemin }) => (chemin.endsWith("/sceller") ? "coupure" : null);
    assert.deepEqual(await verserEnAttente(ID), { etat: "differe" });
    poste.pannes.avant = () => null;
    poste.cache.set(ID, "modifié dans Word");

    assert.deepEqual(await verserEnAttente(ID), { etat: "verse" });
    assert.equal(poste.versionsScellees()[0]?.empreinte, empreinte("origine"));
    assert.equal((await renvoyerModification(ID))?.numero, 2);
  });

  it("jamais déposé, puis modifié : c'est le contenu actuel qui part, et son empreinte est retenue avant le dépôt", async () => {
    attendre();
    poste.cache.set(ID, "modifié avant tout envoi");
    poste.pannes.avant = ({ chemin }) => (chemin.endsWith("/sceller") ? "coupure" : null);
    await verserEnAttente(ID);
    assert.equal(lireAttente(localStorage)[0]?.empreinte, empreinte("modifié avant tout envoi"));
    poste.pannes.avant = () => null;
    assert.deepEqual(await verserEnAttente(ID), { etat: "verse" });
    assert.equal(poste.versionsScellees().length, 1);
  });

  it("refus définitif : le nom et la cause sont tenus, l'attente reste, un autre nom la fait partir", async () => {
    attendre();
    const cause = "Nom déjà pris dans la même sous-chemise.";
    poste.pannes.avant = ({ corps }) =>
      corps.nom === "Pièce 1.docx" ? Response.json({ code: "x", message: "nom déjà pris dans la même sous-chemise" }, { status: 400 }) : null;
    assert.deepEqual(await verserEnAttente(ID), { etat: "refuse", cause });
    assert.deepEqual(refusDuPoste.lire(), [{ documentId: ID, nom: "Pièce 1.docx", cause, genre: "creation" }]);
    assert.equal(lireAttente(localStorage).length, 1);
    const avant = poste.requetes.length;
    assert.equal(await reprendreDepots(), 0);
    assert.equal(poste.requetes.length, avant, "pas retenté de lui-même");

    renommerEnAttente(ID, "Pièce 1 bis.docx");
    refusDuPoste.oublier(ID);
    assert.equal(await reprendreDepots(), 1);
    assert.deepEqual(refusDuPoste.lire(), []);
  });

  it("essai négatif : une panne n'est pas un refus", async () => {
    attendre();
    for (const statut of [401, 408, 429, 500, 503]) {
      poste.pannes.avant = () => new Response(null, { status: statut });
      assert.deepEqual(await verserEnAttente(ID), { etat: "differe" }, String(statut));
    }
    poste.pannes.avant = () => null;
    poste.pannes.depot = "dépôt : le stockage ne répond plus";
    assert.deepEqual(await verserEnAttente(ID), { etat: "differe" });
    poste.pannes.depot = "dépôt HTTP 413 Payload Too Large";
    const issue = await verserEnAttente(ID);
    assert.match(issue.etat === "refuse" ? issue.cause : "", /stockage.*413/u);
  });

  it("sous-chemise créée hors ligne : tant que la file n'est pas partie, l'instance l'ignore, ce n'est pas un refus", async () => {
    attendre(ID, "origine", "sous-chemise");
    poste.pannes.avant = () => Response.json({ message: "Répertoire hors dossier" }, { status: 400 });
    let enFile = 1;
    definirLectureFile(() => Promise.resolve(enFile));
    assert.deepEqual(await verserEnAttente(ID), { etat: "differe" });
    enFile = 0;
    assert.equal((await verserEnAttente(ID)).etat, "refuse");
  });

  it("session fermée : rien ne part, l'attente reste", async () => {
    attendre();
    poste.fermerSession();
    assert.deepEqual(await verserEnAttente(ID), { etat: "differe" });
    assert.equal(poste.requetes.length, 0);
    assert.equal(lireAttente(localStorage).length, 1);
  });

  it("fichier disparu : c'est dit, et seule cette attente peut être retirée", async () => {
    attendre();
    attendre(AUTRE);
    poste.cache.delete(ID);
    assert.equal((await verserEnAttente(ID)).etat, "refuse");
    assert.equal(refusDuPoste.lire()[0]?.genre, "absent");
    retirerAttenteSansFichier(AUTRE);
    retirerAttenteSansFichier(ID);
    assert.deepEqual(
      lireAttente(localStorage).map((e) => e.documentId),
      [AUTRE],
    );
  });

  it("deux versements du même document ne se croisent pas", async () => {
    attendre();
    await Promise.all([verserEnAttente(ID), verserEnAttente(ID), reprendreDepots(localStorage, creerRegistreRefus())]);
    assert.equal(poste.requetes.filter((r) => r.chemin === "/documents").length, 1);
  });
});
