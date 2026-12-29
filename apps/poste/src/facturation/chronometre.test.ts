import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { CompteSession } from "../lib/session/utilisateurCourant.ts";
import {
  basculerPause,
  demanderArret,
  demarrerChrono,
  repondreInterruption,
  secondesChrono,
} from "./chronoTemps.ts";
import { creerChronometre } from "./chronometre.ts";
import { compterTempsGardes, effacerSaufTempsGardes } from "./tempsGardes.ts";

const MINUTE = 60_000;
const compte = (utilisateurId: string, instance = "https://a.example"): CompteSession => ({
  instance,
  cabinetId: "cabinet",
  utilisateurId,
});
const ALICE = compte("alice");
const BRUNO = compte("bruno");

function creerStockage(): Storage {
  const lignes = new Map<string, string>();
  return {
    get length() {
      return lignes.size;
    },
    key: (rang) => [...lignes.keys()][rang] ?? null,
    getItem: (cle) => lignes.get(cle) ?? null,
    setItem: (cle, valeur) => {
      lignes.set(cle, valeur);
    },
    removeItem: (cle) => {
      lignes.delete(cle);
    },
    clear: () => {
      lignes.clear();
    },
  };
}

/** Un poste : son horloge, son stockage, et un chronomètre neuf à chaque lancement de l'application. */
function creerPoste() {
  const poste = {
    heure: Date.parse("2026-12-29T13:02:00Z"),
    stockage: creerStockage(),
    lancer: () =>
      creerChronometre(
        () => poste.stockage,
        () => poste.heure,
      ),
    /** L'application vit : l'horloge et les battements avancent ensemble. */
    vivre(ms: number) {
      for (let passe = 0; passe < ms; passe += 1_000) {
        poste.heure += 1_000;
        mock.timers.tick(1_000);
      }
    },
  };
  return poste;
}

describe("chronomètre du poste", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setInterval"] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it("continue sans aucun écran abonné : le verrou démonte la coque, pas le chronomètre", () => {
    const poste = creerPoste();
    const chronometre = poste.lancer();
    chronometre.charger(ALICE);
    let rappels = 0;
    chronometre.agir(demarrerChrono("dossier-1"));
    const desabonner = chronometre.abonner(() => {
      rappels += 1;
    });
    poste.vivre(3_000);
    assert.equal(secondesChrono(chronometre.lire()), 3);
    assert.equal(rappels, 3);
    desabonner();
    poste.vivre(5_000);
    assert.equal(secondesChrono(chronometre.lire()), 8);
    assert.equal(chronometre.lire().phase, "en-cours");
    assert.equal(rappels, 3);
  });

  it("dix minutes sans battement : la durée est juste au premier battement, et l'interruption demandée", () => {
    const poste = creerPoste();
    const chronometre = poste.lancer();
    chronometre.charger(ALICE);
    chronometre.agir(demarrerChrono("d"));
    poste.vivre(2_000);
    poste.heure += 10 * MINUTE;
    poste.vivre(1_000);
    assert.equal(secondesChrono(chronometre.lire()), 603);
    assert.equal(chronometre.lire().interruptions.length, 1);
  });

  it("la pause arrête le compte, la reprise le poursuit sans le doubler", () => {
    const poste = creerPoste();
    const chronometre = poste.lancer();
    chronometre.charger(ALICE);
    chronometre.agir(demarrerChrono("d"));
    poste.vivre(2_000);
    chronometre.agir(basculerPause);
    poste.vivre(10_000);
    assert.equal(secondesChrono(chronometre.lire()), 2);
    chronometre.agir(basculerPause);
    poste.vivre(2_000);
    assert.equal(secondesChrono(chronometre.lire()), 4);
  });

  it("relancé, il est retrouvé avec son dossier ; le temps d'arrêt est compté, puis demandé", () => {
    const poste = creerPoste();
    const avant = poste.lancer();
    avant.charger(ALICE);
    avant.agir(demarrerChrono("dossier-1"));
    poste.vivre(4 * MINUTE);
    poste.heure += 30 * MINUTE;
    const apres = poste.lancer();
    apres.charger(ALICE);
    const etat = apres.lire();
    assert.equal(etat.phase, "en-cours");
    assert.equal(etat.dossierId, "dossier-1");
    assert.equal(secondesChrono(etat), 34 * 60);
    assert.equal(etat.interruptions.length, 1);
    apres.agir(repondreInterruption(false));
    // L'heure de dernière activité s'écrit toutes les deux minutes : l'interruption peut commencer un peu trop tôt.
    assert.ok(Math.abs(secondesChrono(apres.lire()) - 4 * 60) <= 120);
  });

  it("relancé en pause ou à confirmer : même temps, aucune question", () => {
    for (const arret of [basculerPause, demanderArret]) {
      const poste = creerPoste();
      const avant = poste.lancer();
      avant.charger(ALICE);
      avant.agir(demarrerChrono("d"));
      poste.vivre(MINUTE);
      avant.agir(arret);
      poste.heure += 60 * MINUTE;
      const apres = poste.lancer();
      apres.charger(ALICE);
      assert.deepEqual(apres.lire(), avant.lire());
    }
  });

  it("la fermeture de la session le met en pause à cette heure, le garde et l'oublie en mémoire", () => {
    const poste = creerPoste();
    const chronometre = poste.lancer();
    chronometre.charger(ALICE);
    chronometre.agir(demarrerChrono("dossier-1"));
    poste.vivre(2_000);
    assert.deepEqual(chronometre.fermer(), { secondes: 2, garde: true }, "le temps gardé est rendu, pour être annoncé");
    assert.equal(chronometre.lire().phase, "arrete");
    assert.equal(chronometre.lire().dossierId, null);
    poste.vivre(20 * MINUTE);
    chronometre.charger(ALICE);
    assert.equal(chronometre.lire().phase, "pause");
    assert.equal(chronometre.lire().dossierId, "dossier-1");
    assert.equal(secondesChrono(chronometre.lire()), 2);
    assert.equal(chronometre.lire().interruptions.length, 0);
  });

  it("chaque compte a le sien, instance comprise ; un autre n'y touche pas", () => {
    const poste = creerPoste();
    const chronometre = poste.lancer();
    chronometre.charger(ALICE);
    chronometre.agir(demarrerChrono("dossier-alice"));
    poste.vivre(5_000);
    chronometre.fermer();
    for (const autre of [BRUNO, compte("alice", "https://b.example")]) {
      chronometre.charger(autre);
      assert.equal(chronometre.lire().phase, "arrete");
      assert.equal(chronometre.lire().dossierId, null);
      chronometre.agir(demarrerChrono("dossier-autre"));
      chronometre.oublier();
    }
    chronometre.charger(ALICE);
    assert.equal(chronometre.lire().dossierId, "dossier-alice");
    assert.equal(secondesChrono(chronometre.lire()), 5);
  });

  it("oublié : plus rien en mémoire ni sur le poste, et il ne repart pas", () => {
    const poste = creerPoste();
    const chronometre = poste.lancer();
    chronometre.charger(ALICE);
    chronometre.agir(demarrerChrono("d"));
    chronometre.oublier();
    poste.vivre(5 * MINUTE);
    assert.equal(chronometre.lire().phase, "arrete");
    assert.equal(compterTempsGardes(poste.stockage), 0);
  });

  it("stockage refusé : la fermeture ne dit pas le temps gardé", () => {
    const poste = creerPoste();
    const chronometre = poste.lancer();
    chronometre.charger(ALICE);
    poste.stockage.setItem = () => {
      throw new Error("plein");
    };
    chronometre.agir(demarrerChrono("d"));
    poste.vivre(3_000);
    assert.equal(chronometre.garder(), false);
    assert.deepEqual(chronometre.fermer(), { secondes: 3, garde: false });
  });

  it("contenu illisible dans le stockage : chronomètre arrêté, sans erreur", () => {
    for (const contenu of ["{", "null", "[]", '{"phase":"en-cours"}', '{"phase":"autre"}']) {
      const poste = creerPoste();
      poste.stockage.setItem("legalos.chronometre.https://a.example|alice", contenu);
      const chronometre = poste.lancer();
      chronometre.charger(ALICE);
      assert.equal(chronometre.lire().phase, "arrete", contenu);
    }
  });
});

describe("enregistrement du temps", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ["setInterval"] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  const demarre = () => {
    const poste = creerPoste();
    const chronometre = poste.lancer();
    chronometre.charger(ALICE);
    chronometre.agir(demarrerChrono("dossier-1"));
    return { poste, chronometre };
  };

  it("écrit une seule fois, même demandé deux fois ou redemandé ensuite, puis repart de zéro", async () => {
    const { poste, chronometre } = demarre();
    let ecritures = 0;
    const ecrire = async () => {
      ecritures += 1;
      await new Promise((resolve) => setImmediate(resolve));
      return { ok: true } as const;
    };
    await Promise.all([chronometre.enregistrer(ecrire), chronometre.enregistrer(ecrire)]);
    await chronometre.enregistrer(ecrire);
    assert.equal(ecritures, 1);
    assert.equal(chronometre.lire().phase, "arrete");
    assert.equal(compterTempsGardes(poste.stockage), 0);
  });

  it("écriture lente : le temps qui court pendant ce temps-là reste au chronomètre", async () => {
    const { poste, chronometre } = demarre();
    poste.vivre(MINUTE);
    await chronometre.enregistrer((ecrit) => {
      assert.equal(secondesChrono(ecrit), 60);
      poste.vivre(4 * MINUTE);
      return Promise.resolve({ ok: true });
    });
    assert.equal(chronometre.lire().phase, "en-cours");
    assert.equal(secondesChrono(chronometre.lire()), 240);
    poste.vivre(MINUTE);
    assert.equal(secondesChrono(chronometre.lire()), 300);
    assert.equal(compterTempsGardes(poste.stockage), 1);
    chronometre.oublier();
  });

  it("écriture lente, chronomètre reparti de zéro entre-temps : le nouveau temps n'est pas entamé", async () => {
    const { poste, chronometre } = demarre();
    poste.vivre(MINUTE);
    await chronometre.enregistrer(() => {
      poste.vivre(1_000);
      chronometre.agir(demarrerChrono("dossier-2"));
      poste.vivre(30_000);
      return Promise.resolve({ ok: true });
    });
    assert.equal(chronometre.lire().dossierId, "dossier-2");
    assert.equal(secondesChrono(chronometre.lire()), 30);
    chronometre.oublier();
  });

  it("gardé puis repris un autre jour : il porte le jour du premier départ", () => {
    const poste = creerPoste();
    const depart = poste.heure;
    const avant = poste.lancer();
    avant.charger(ALICE);
    avant.agir(demarrerChrono("d"));
    poste.vivre(MINUTE);
    avant.fermer();
    poste.heure += 48 * 60 * MINUTE;
    const apres = poste.lancer();
    apres.charger(ALICE);
    apres.agir(basculerPause);
    poste.vivre(MINUTE);
    assert.equal(apres.lire().commenceLe, depart);
    assert.equal(secondesChrono(apres.lire()), 120);
    apres.oublier();
  });

  it("refusé ou interrompu : le temps reste", async () => {
    const { poste, chronometre } = demarre();
    await chronometre.enregistrer(() => Promise.resolve({ ok: false, message: "non" }));
    await assert.rejects(chronometre.enregistrer(() => Promise.reject(new Error("base"))));
    assert.equal(chronometre.lire().phase, "en-cours");
    assert.equal(compterTempsGardes(poste.stockage), 1);
    chronometre.oublier();
  });

  it("session fermée pendant l'écriture : le temps enregistré n'est pas gardé une seconde fois", async () => {
    const { poste, chronometre } = demarre();
    await chronometre.enregistrer(() => {
      chronometre.fermer();
      assert.equal(compterTempsGardes(poste.stockage), 1);
      return Promise.resolve({ ok: true });
    });
    assert.equal(compterTempsGardes(poste.stockage), 0);
  });
});

describe("changement de compte : les données du poste sont effacées, pas le temps du compte précédent", () => {
  it("remis en place une fois le stockage vraiment vidé, même après la réponse du Rust", async () => {
    const stockage = creerStockage();
    stockage.setItem("legalos.chronometre.a", "temps");
    stockage.setItem("legalos.redaction", "texte");
    await effacerSaufTempsGardes(() => {
      setTimeout(() => {
        stockage.clear();
      }, 120);
      return Promise.resolve();
    }, stockage);
    assert.equal(stockage.getItem("legalos.chronometre.a"), "temps");
    assert.equal(stockage.length, 1, "rien d'autre ne revient");
  });

  it("effacement refusé : l'erreur passe, le temps reste", async () => {
    const stockage = creerStockage();
    stockage.setItem("legalos.chronometre.a", "temps");
    await assert.rejects(
      effacerSaufTempsGardes(() => {
        stockage.clear();
        return Promise.reject(new Error("refus"));
      }, stockage),
      /refus/u,
    );
    assert.equal(stockage.getItem("legalos.chronometre.a"), "temps");
    assert.equal(stockage.length, 1);
  });
});
