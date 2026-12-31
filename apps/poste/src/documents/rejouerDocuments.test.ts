import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { reprendreMaintenant, reprendrePlusTard } from "./programmeRejeu.ts";
import { VersionRefusee, type DocumentNonRenvoye } from "./referencesDocuments.ts";
import { creerRegistreRefus } from "./refusDocuments.ts";
import { demarrerRejeu } from "./rejeuDocuments.ts";
import { rejouerDocuments, type DependancesRejeu } from "./rejouerDocuments.ts";

const document = (id: string, base: number | null): DocumentNonRenvoye => ({
  document_id: id,
  nom: `${id}.docx`,
  base_numero: base,
  envoi: null,
});

function banc(documents: DocumentNonRenvoye[], attente: string[] = [], echecs: Record<string, Error> = {}) {
  const journal: string[] = [];
  const etat = { importEnCours: false, documents, attente, fermes: [] as string[], retraits: [] as string[] };
  const deps: DependancesRejeu = {
    reprendreDepots: () => {
      journal.push("dépôts");
      return Promise.resolve();
    },
    enAttenteDeCreation: () => etat.attente,
    importEnCours: () => etat.importEnCours,
    nonRenvoyes: () => Promise.resolve(etat.documents),
    renvoyer: (id) => {
      journal.push(id);
      const echec = echecs[id];
      return echec === undefined ? Promise.resolve() : Promise.reject(echec);
    },
    retirerSiFerme: (id) => {
      etat.retraits.push(id);
      return Promise.resolve(etat.fermes.includes(id));
    },
  };
  return { deps, journal, etat, refus: creerRegistreRefus() };
}

describe("rejeu des documents non renvoyés", () => {
  it("les créations d'abord, puis chaque document modifié, une fois", async () => {
    const { deps, journal, refus } = banc([document("a", 1), document("b", 4)]);
    assert.equal(await rejouerDocuments(deps, refus), false);
    assert.deepEqual(journal, ["dépôts", "a", "b"]);
  });

  it("essai négatif : ni un document à créer, ni un document sans version d'origine ne part comme une version", async () => {
    const { deps, journal, refus } = banc(
      [document("cree", null), document("inconnu", null), document("attente", 1)],
      ["attente"],
    );
    assert.equal(await rejouerDocuments(deps, refus), true, "la création reste à reprendre");
    assert.deepEqual(journal, ["dépôts"]);
  });

  it("un document dont le dossier est fermé quitte le poste : ni refus gardé, ni nouvel essai", async () => {
    const refuse = new VersionRefusee("préparation version", 404, "Document introuvable");
    const { deps, journal, refus, etat } = banc([document("ferme", 2), document("tenu", 1), document("plein", 1)], [], {
      ferme: refuse,
      tenu: refuse,
      plein: new VersionRefusee("dépôt", 413, "Trop gros"),
    });
    etat.fermes = ["ferme"];
    assert.equal(await rejouerDocuments(deps, refus), false);
    assert.deepEqual(journal, ["dépôts", "ferme", "tenu", "plein"]);
    assert.deepEqual(etat.retraits, ["ferme", "tenu"]);
    assert.deepEqual(refus.lire().map(({ documentId }) => documentId), ["tenu", "plein"]);
  });

  it("une panne laisse le document à reprendre, sans arrêter les suivants", async () => {
    const { deps, journal, refus } = banc([document("a", 1), document("b", 1), document("c", 1)], [], {
      a: new Error("réseau coupé"),
      b: new VersionRefusee("scellement", 503, ""),
    });
    assert.equal(await rejouerDocuments(deps, refus), true);
    assert.deepEqual(journal, ["dépôts", "a", "b", "c"]);
    assert.equal(refus.lire().length, 0);
  });

  it("un refus définitif est tenu avec le nom et la cause, et n'est pas retenté pendant cette ouverture", async () => {
    const { deps, journal, refus } = banc([document("a", 1)], [], {
      a: new VersionRefusee("préparation version", 404, "Document introuvable"),
    });
    assert.equal(await rejouerDocuments(deps, refus), false);
    assert.equal(await rejouerDocuments(deps, refus), false);
    assert.deepEqual(journal, ["dépôts", "a", "dépôts"]);
    assert.deepEqual(refus.lire(), [
      { documentId: "a", nom: "a.docx", cause: "Document introuvable.", genre: "version" },
    ]);
  });

  it("une version d'origine inconnue est dite ; pendant un import, ses fichiers ne le sont pas encore", async () => {
    const { deps, etat, refus } = banc([document("a", null)]);
    etat.importEnCours = true;
    assert.equal(await rejouerDocuments(deps, refus), true, "une passe suivra");
    assert.equal(refus.lire().length, 0);
    etat.importEnCours = false;
    assert.equal(await rejouerDocuments(deps, refus), false);
    assert.equal(refus.lire()[0]?.genre, "origine");
    etat.documents = [];
    await rejouerDocuments(deps, refus);
    assert.equal(refus.lire().length, 0, "le document est parti ou retiré : plus rien à dire");
  });

  it("essai négatif : une session expirée n'est pas un refus définitif", () => {
    for (const statut of [401, 408, 429, 500, 502, 503]) {
      assert.equal(new VersionRefusee("x", statut, "").definitive, false, String(statut));
    }
    for (const statut of [400, 403, 404, 409, 413, 422]) {
      assert.equal(new VersionRefusee("x", statut, "").definitive, true, String(statut));
    }
  });
});

describe("rejeu tenu par la coque", () => {
  const cible = globalThis as unknown as { window?: object };
  const avant = cible.window;
  let enLigne: () => void = () => {};

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] });
    cible.window = {
      setTimeout: (travail: () => void, delai: number) => globalThis.setTimeout(travail, delai),
      clearTimeout: (minuterie: NodeJS.Timeout | undefined) => {
        globalThis.clearTimeout(minuterie);
      },
      addEventListener: (_nom: string, rappel: () => void) => {
        enLigne = rappel;
      },
      removeEventListener: () => {},
    };
  });
  afterEach(() => {
    mock.timers.reset();
    cible.window = avant;
  });
  const tours = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  it("un document mis en attente après une passe vide part à la passe suivante, sans évènement réseau", async () => {
    const { deps, journal, etat, refus } = banc([]);
    const arreter = demarrerRejeu(deps, refus, () => {});
    await tours();
    assert.deepEqual(journal, ["dépôts"]);
    mock.timers.tick(120_000);
    await tours();
    assert.deepEqual(journal, ["dépôts"], "rien en attente : aucune passe de plus");

    etat.documents = [document("a", 1)];
    reprendrePlusTard();
    mock.timers.tick(50_000);
    reprendrePlusTard();
    mock.timers.tick(10_000);
    await tours();
    assert.deepEqual(journal, ["dépôts", "dépôts", "a"], "une seconde demande ne repousse pas la passe");
    arreter();
    reprendrePlusTard();
    mock.timers.tick(120_000);
    await tours();
    assert.equal(journal.length, 3);
  });

  it("« Réessayer » pendant une passe en lance une autre à sa fin", async () => {
    const { deps, journal, refus } = banc([]);
    const arreter = demarrerRejeu(deps, refus, () => {});
    reprendreMaintenant();
    enLigne();
    await tours();
    assert.deepEqual(journal, ["dépôts", "dépôts"]);
    arreter();
  });

  it("chaque refus est annoncé une fois, avec le nom et la cause", async () => {
    const annonces: string[] = [];
    const { deps, refus } = banc([document("a", 1)], [], {
      a: new VersionRefusee("préparation version", 404, "Document introuvable"),
    });
    const arreter = demarrerRejeu(deps, refus, (texte) => annonces.push(texte));
    await tours();
    enLigne();
    await tours();
    assert.equal(annonces.length, 1);
    assert.match(annonces[0] ?? "", /« a\.docx » n'a pas été envoyé.*Document introuvable/u);
    arreter();
  });
});
