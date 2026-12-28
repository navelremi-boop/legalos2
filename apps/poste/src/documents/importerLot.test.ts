import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { banc } from "../__tests__/instance.ts";
import { installerStockageFictif } from "../__tests__/tauri.ts";
import { lireAttente } from "../modeles/attenteDepot.ts";
import { importerPlusieursFichiers } from "./importerLot.ts";
import { refusDuPoste } from "./refusDocuments.ts";

const fichiers = (...noms: string[]) => noms.map((nom) => ({ nom, octets: new TextEncoder().encode(`contenu ${nom}`) }));
const lot = (...noms: string[]) => ({
  dossierId: "dossier",
  repertoireId: null,
  fichiers: fichiers(...noms),
  repertoires: [],
  documents: [],
});

describe("import de plusieurs fichiers", () => {
  let poste = banc();
  beforeEach(() => {
    installerStockageFictif();
    poste = banc();
    refusDuPoste.vider();
  });
  afterEach(() => {
    poste.fin();
  });

  it("tous les fichiers sont sur le poste et en attente avant le premier envoi", async () => {
    let auPremierEnvoi: number | null = null;
    poste.pannes.avant = () => {
      auPremierEnvoi ??= lireAttente(localStorage).length;
      return null;
    };
    const bilan = await importerPlusieursFichiers(lot("a.pdf", "b.pdf", "c.pdf"));
    assert.equal(auPremierEnvoi, 3);
    assert.equal(bilan.reussis.length, 3);
    assert.deepEqual(lireAttente(localStorage), []);
    assert.match(bilan.message, /3 fichiers importés/u);
  });

  it("session fermée au milieu des envois : aucun fichier n'est abandonné, les autres restent en attente", async () => {
    poste.pannes.avant = ({ chemin }) => {
      if (chemin === "/documents" && poste.versionsScellees().length === 1) poste.fermerSession();
      return null;
    };
    const bilan = await importerPlusieursFichiers(lot("a.pdf", "b.pdf", "c.pdf", "d.pdf"));
    assert.equal(bilan.echecs.length, 0);
    assert.equal(bilan.reussis.length, 4);
    const enAttente = bilan.reussis.filter((r) => r.enAttente).map((r) => r.documentId);
    assert.equal(enAttente.length, 3);
    assert.deepEqual(new Set(lireAttente(localStorage).map((e) => e.documentId)), new Set(enAttente));
    assert.equal(poste.cache.size, 4);
    assert.match(bilan.message, /3 fichiers en attente d'envoi/u);
  });

  it("session déjà fermée : les fichiers sont quand même gardés sur le poste", async () => {
    poste.fermerSession();
    const bilan = await importerPlusieursFichiers(lot("a.pdf", "b.pdf"));
    assert.equal(bilan.reussis.filter((r) => r.enAttente).length, 2);
    assert.equal(lireAttente(localStorage).length, 2);
  });

  it("un refus porte le nom et la cause, sans arrêter les autres ; un fichier vide n'est pas rangé", async () => {
    poste.pannes.avant = ({ corps }) =>
      corps.nom === "b.pdf" ? Response.json({ message: "nom déjà pris" }, { status: 400 }) : null;
    const params = lot("a.pdf", "b.pdf", "c.pdf");
    const bilan = await importerPlusieursFichiers({
      ...params,
      fichiers: [...params.fichiers, { nom: "vide.pdf", octets: new Uint8Array() }],
    });
    assert.deepEqual(
      bilan.reussis.map((r) => r.nom),
      ["a.pdf", "c.pdf"],
    );
    assert.match(bilan.echecs.find((e) => e.nom === "b.pdf")?.message ?? "", /reste sur ce poste.*Nom déjà pris\./u);
    assert.match(bilan.message, /2 fichiers n'ont pas pu être importés : « vide\.pdf », « b\.pdf »/u);
    assert.equal(refusDuPoste.lire()[0]?.nom, "b.pdf");
  });
});
