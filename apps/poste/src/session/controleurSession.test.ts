import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Deverrouillage, EtatSession } from "../lib/session/commandes.ts";
import type { CompteSession } from "../lib/session/utilisateurCourant.ts";
import type { ResultatEnregistrement } from "../facturation/chronometre.ts";
import type { Operation } from "../sync/ecrituresEnCours.ts";
import { creerControleurSession, type DependancesSession } from "./controleurSession.ts";

const OUVERTE: EtatSession = {
  etat: "ouverte",
  motif: null,
  message: null,
  instance: "https://instance.example",
  cabinet_id: "cabinet-a",
  utilisateur_id: "alice",
  base_presente: true,
};
const ferme = (changements: Partial<EtatSession> = {}): EtatSession => ({
  ...OUVERTE,
  etat: "absente",
  cabinet_id: null,
  utilisateur_id: null,
  ...changements,
});

const tours = async (nombre = 20): Promise<void> => {
  for (let i = 0; i < nombre; i += 1) await new Promise((r) => setImmediate(r));
};

/**
 * Poste fictif : `rust` est ce que le Rust répond, `journal` l'ordre des actions. L'écran est « monté » au tour
 * suivant, comme par React ; `monter = false` retient ce montage.
 */
function banc(initial: EtatSession = OUVERTE) {
  const journal: string[] = [];
  const rust = {
    etat: initial,
    lecture: null as Promise<EtatSession> | null,
    verrou: null as string | null,
    deverrouillage: { resultat: "ouverte" } as Deverrouillage,
    fermeture: null as string | null,
    effacement: (): Promise<void> => Promise.resolve(),
    connexion: null as string | null,
    nonEnvoyees: (): Promise<number> => Promise.resolve(0),
    annexes: (): Promise<number> => Promise.resolve(0),
    synchronisee: true,
    fermetureBase: null as string | null,
    fermetureFigee: null as Promise<void> | null,
    baseIllisible: false,
  };
  const etat = {
    monter: true,
    compte: null as CompteSession | null,
    operations: [] as Operation[],
    finOperations: Promise.resolve(true),
    secondesChrono: 0,
    chronoGarde: true,
    chronoDe: null as string | null,
    enregistrement: (): Promise<ResultatEnregistrement> => Promise.resolve({ ok: true }),
    chronoOublie: false,
    saisie: false,
    memoirePerimee: false,
  };
  const agir = (nom: string, refus: string | null = null): Promise<void> => {
    journal.push(nom);
    return refus === null ? Promise.resolve() : Promise.reject(refus);
  };
  const plusTard: (() => void)[] = [];
  /** Échéances de l'attente de la base. */
  const attentes: (() => void)[] = [];
  const deps: DependancesSession = {
    lireEtat: () => {
      journal.push("etat");
      return rust.lecture ?? Promise.resolve(rust.etat);
    },
    verrouiller: () => agir("verrouiller", rust.verrou),
    deverrouiller: () => {
      journal.push("deverrouiller");
      return Promise.resolve(rust.deverrouillage);
    },
    fermer: () => agir("fermer", rust.fermeture),
    effacer: () => {
      journal.push("effacer");
      return rust.effacement();
    },
    accuserBaseFermee: (demande) => agir(`accuser ${String(demande)}`),
    compterNonEnvoyees: () => rust.nonEnvoyees(),
    compterAnnexes: () => rust.annexes(),
    autoriserBase: () => journal.push("autoriser"),
    fermerBase: async () => {
      await agir("fermerBase", rust.fermetureBase);
      await rust.fermetureFigee;
    },
    viderEcritures: () => {
      journal.push(`vider (${etat.compte?.utilisateurId ?? "personne"})`);
      return Promise.resolve(true);
    },
    operationsEnCours: () => etat.operations,
    attendreOperations: () => etat.finOperations,
    baseSynchronisee: () =>
      rust.baseIllisible ? Promise.reject(new Error("malformed")) : Promise.resolve(rust.synchronisee),
    connecterSynchro: () => agir("connecter", rust.connexion),
    arreterSynchro: () => agir("arreter"),
    definirCompte: (compte) => {
      etat.compte = compte;
    },
    oublierJeton: () => journal.push("oublierJeton"),
    chargerChrono: (compte) => {
      etat.chronoDe = compte.utilisateurId;
    },
    enregistrerChrono: () => {
      journal.push("enregistrerChrono");
      return etat.enregistrement();
    },
    garderChrono: () => etat.chronoGarde,
    fermerChrono: () => {
      journal.push("fermerChrono");
      return { secondes: etat.secondesChrono, garde: etat.chronoGarde };
    },
    oublierChrono: () => {
      etat.chronoOublie = !journal.includes("recharger");
    },
    saisieNonEnregistree: () => etat.saisie,
    memoriserInstance: (instance) => journal.push(`memoriser ${instance}`),
    memoirePerimee: () => etat.memoirePerimee,
    recharger: () => journal.push("recharger"),
    plusTard: (travail, delaiMs) => (delaiMs === 8_000 ? attentes : plusTard).push(travail),
  };
  const session = creerControleurSession(deps, "https://derniere.example");
  const ecrans: string[] = [];
  const monter = () => {
    const { ecran } = session.vue();
    if (ecrans.at(-1) === ecran) return;
    ecrans.push(ecran);
    journal.push(`écran ${ecran}`);
    session.ecranAffiche(ecran);
  };
  session.abonner(() => {
    setImmediate(() => {
      if (etat.monter) monter();
    });
  });
  const ouvrir = async () => {
    await session.lire();
    await tours();
    assert.equal(session.vue().ecran, "coque");
    journal.length = 0;
  };
  return { session, rust, etat, journal, ecrans, plusTard, attentes, monter, ouvrir };
}

/** Vérifie que `attendues` apparaissent dans cet ordre dans le journal. */
function dansLOrdre(journal: readonly string[], attendues: readonly string[]): void {
  let depuis = 0;
  for (const attendue of attendues) {
    const rang = journal.indexOf(attendue, depuis);
    assert.notEqual(rang, -1, `« ${attendue} » absent ou trop tôt dans ${JSON.stringify(journal)}`);
    depuis = rang + 1;
  }
}

describe("démarrage", () => {
  it("session ouverte : la base est autorisée, le compte connu, la coque s'ouvre et la synchro démarre", async () => {
    const { session, journal, etat, ecrans } = banc();
    assert.equal(session.vue().ecran, "attente");
    await session.lire();
    await tours();
    assert.equal(session.vue().ecran, "coque");
    assert.equal(etat.compte?.utilisateurId, "alice");
    assert.equal(session.vue().instance, OUVERTE.instance);
    dansLOrdre(journal, ["etat", "autoriser", "connecter"]);
    assert.ok(!ecrans.includes("connexion"));
  });

  it("cabinet absent de la base : première synchronisation, puis la coque", async () => {
    const { session, rust } = banc();
    rust.synchronisee = false;
    await session.lire();
    assert.equal(session.vue().ecran, "sync-initiale");
    session.syncInitialeTerminee();
    assert.equal(session.vue().ecran, "coque");
  });

  it("essai négatif : tout autre état demande la connexion ou le mot de passe, la base reste fermée", async () => {
    const cas: [EtatSession, string, RegExp | null][] = [
      [ferme(), "connexion", null],
      [ferme({ etat: "illisible" }), "connexion", /trousseau.*n'ont pas été modifiées/u],
      [ferme({ etat: "effacement_inacheve", message: "Reste « a.docx »." }), "connexion", /a\.docx/u],
      [ferme({ motif: "trop_d_echecs" }), "connexion", /Cinq essais/u],
      [ferme({ motif: "identite_differente" }), "connexion", /ne correspond plus/u],
      [{ ...OUVERTE, etat: "verrouillee" }, "verrou", null],
      [{ ...OUVERTE, utilisateur_id: null }, "connexion", /ne correspond plus/u],
    ];
    for (const [lu, ecran, avis] of cas) {
      const { session, journal, etat } = banc(lu);
      await session.lire();
      await tours();
      assert.equal(session.vue().ecran, ecran, lu.etat);
      if (avis === null) assert.equal(session.vue().avis, null, lu.etat);
      else assert.match(session.vue().avis ?? "", avis);
      assert.ok(!journal.includes("autoriser") && !journal.includes("connecter"), lu.etat);
      assert.equal(etat.compte, null);
    }
  });

  it("commande en échec : la connexion, avec une phrase", async () => {
    const { session, rust } = banc();
    rust.lecture = Promise.reject("fichiers");
    await session.lire();
    assert.equal(session.vue().ecran, "connexion");
    assert.match(session.vue().avis ?? "", /fichiers de LEGAL OS/u);
  });

  it("effacement interrompu puis achevé : l'adresse est gardée et la page rechargée une seule fois", async () => {
    const { session, journal } = banc(ferme({ motif: "effacement_acheve" }));
    await session.lire();
    assert.deepEqual(journal, ["etat", "memoriser https://derniere.example", "recharger"]);
  });
});

describe("panne et refus de l'instance", () => {
  it("une panne de la synchro ne ferme rien : la coque reste et la connexion est retentée", async () => {
    const { session, rust, journal, plusTard } = banc();
    rust.connexion = "Failed to connect";
    await session.lire();
    await tours();
    assert.equal(session.vue().ecran, "coque");
    assert.equal(plusTard.length, 1);
    rust.connexion = null;
    journal.length = 0;
    plusTard[0]?.();
    await tours();
    assert.deepEqual(journal, ["connecter"]);
  });

  it("jeton refusé : la coque est démontée, puis la base fermée ; la file n'est pas touchée", async () => {
    const { session, rust, journal, ouvrir } = banc();
    await ouvrir();
    rust.etat = ferme();
    await session.lire();
    await tours();
    assert.equal(session.vue().ecran, "connexion");
    assert.match(session.vue().avis ?? "", /refusé la session.*conservées/u);
    dansLOrdre(journal, ["oublierJeton", "fermerChrono", "écran connexion", "vider (alice)", "fermerBase"]);
    assert.ok(!journal.includes("effacer"));
  });

  it("essai négatif : un signal alors que la session tient encore ne change rien", async () => {
    const { session, journal, ouvrir } = banc();
    await ouvrir();
    await session.lire();
    await tours();
    assert.equal(session.vue().ecran, "coque");
    assert.deepEqual(journal, ["etat"]);
  });

  it("essai négatif : une lecture lancée avant le verrou ne rouvre pas la coque", async () => {
    const { session, rust, ouvrir } = banc();
    await ouvrir();
    let livrer: (lu: EtatSession) => void = () => {};
    rust.lecture = new Promise((resolve) => {
      livrer = resolve;
    });
    const lecture = session.lire();
    await session.verrouiller();
    livrer(OUVERTE);
    await lecture;
    await tours();
    assert.equal(session.vue().ecran, "verrou");
  });
});

describe("verrou", () => {
  it("le verrou s'écrit d'abord ; la coque part sans attendre ; la base se ferme après les saisies en cours", async () => {
    const { session, journal, etat, ouvrir } = banc();
    await ouvrir();
    const fin = session.verrouiller();
    assert.equal(session.vue().ecran, "verrou", "sans attendre le Rust");
    await fin;
    await tours();
    dansLOrdre(journal, ["verrouiller", "oublierJeton", "écran verrou", "vider (alice)", "fermerBase"]);
    assert.ok(!journal.includes("fermerChrono"), "le chronomètre continue");
    assert.equal(etat.compte, null, "oublié après les dernières écritures");
  });

  it("essai négatif : tant que la coque est montée, la base n'est pas fermée", async () => {
    const { session, journal, etat, monter, ouvrir } = banc();
    await ouvrir();
    etat.monter = false;
    await session.verrouiller();
    await tours();
    assert.ok(!journal.includes("fermerBase"));
    monter();
    await tours();
    assert.ok(journal.includes("fermerBase"));
  });

  it("bon mot de passe : l'état est relu, la base rouverte après sa fermeture", async () => {
    const { session, journal, ouvrir } = banc();
    await ouvrir();
    void session.verrouiller();
    await session.deverrouiller("secret");
    await tours();
    assert.equal(session.vue().ecran, "coque");
    dansLOrdre(journal, ["verrouiller", "deverrouiller", "etat", "fermerBase", "autoriser", "connecter"]);
  });

  it("essai négatif : champ vide et mauvais mot de passe gardent le verrou, avec leur phrase", async () => {
    const { session, rust, journal } = banc({ ...OUVERTE, etat: "verrouillee" });
    await session.lire();
    const cas: [Deverrouillage, RegExp][] = [
      [{ resultat: "vide" }, /Saisissez votre mot de passe/u],
      [{ resultat: "refus", restants: 3 }, /incorrect. Il reste 3 essais/u],
    ];
    for (const [reponse, phrase] of cas) {
      rust.deverrouillage = reponse;
      await session.deverrouiller("x");
      assert.equal(session.vue().ecran, "verrou");
      assert.match(session.vue().verrou.erreur ?? "", phrase);
      assert.equal(session.vue().verrou.enCours, false);
    }
    assert.ok(!journal.includes("autoriser"));
  });

  it("cinquième échec : la connexion en ligne est demandée, le chronomètre mis en pause et gardé", async () => {
    const { session, rust, journal } = banc({ ...OUVERTE, etat: "verrouillee" });
    await session.lire();
    rust.deverrouillage = { resultat: "fermee" };
    await session.deverrouiller("x");
    assert.equal(session.vue().ecran, "connexion");
    assert.match(session.vue().avis ?? "", /Cinq essais/u);
    assert.ok(journal.includes("fermerChrono"));
  });

  it("verrou refusé par le trousseau : la coque part quand même et l'échec s'affiche", async () => {
    const { session, rust, ouvrir } = banc();
    await ouvrir();
    rust.verrou = "trousseau";
    await session.verrouiller();
    assert.equal(session.vue().ecran, "verrou");
    assert.match(session.vue().verrou.erreur ?? "", /n'a pas pu être enregistré.*trousseau/u);
  });
});

describe("déconnexion", () => {
  it("annonce le nombre exact, saisies en cours comprises, puis ferme la session et la base", async () => {
    const { session, rust, journal, ouvrir } = banc();
    await ouvrir();
    rust.nonEnvoyees = () => {
      journal.push("compter");
      return Promise.resolve(3);
    };
    await session.demanderDeconnexion();
    assert.deepEqual(session.vue().dialogue?.comptage, { nonEnvoyees: 3, annexes: 0, operations: [] });
    assert.deepEqual(journal, ["vider (alice)", "compter"]);
    await session.confirmerDialogue();
    await tours();
    assert.equal(session.vue().ecran, "connexion");
    assert.equal(session.vue().dialogue, null);
    assert.equal(session.vue().avis, null);
    dansLOrdre(journal, ["fermer", "fermerChrono", "écran connexion", "fermerBase"]);
    assert.ok(!journal.includes("effacer"));
  });

  it("essai négatif : rien ne se confirme avant que le nombre soit lu ; annuler ne change rien", async () => {
    const { session, rust, journal, ouvrir } = banc();
    await ouvrir();
    let livrer: (nombre: number) => void = () => {};
    rust.nonEnvoyees = () =>
      new Promise((resolve) => {
        livrer = resolve;
      });
    const demande = session.demanderDeconnexion();
    await tours();
    await session.confirmerDialogue();
    assert.ok(!journal.includes("fermer"));
    session.annulerDialogue();
    livrer(1);
    await demande;
    assert.equal(session.vue().dialogue, null, "une lecture tardive ne rouvre pas la boîte");
    assert.equal(session.vue().ecran, "coque");
  });

  it("un nombre illisible est annoncé comme tel, jamais zéro", async () => {
    const { session, rust, ouvrir } = banc();
    await ouvrir();
    rust.nonEnvoyees = () => Promise.reject("base illisible");
    await session.demanderDeconnexion();
    assert.deepEqual(session.vue().dialogue?.comptage, { nonEnvoyees: null, annexes: 0, operations: [] });
  });

  it("trousseau qui refuse : la session reste, l'échec s'affiche, la synchro reprend", async () => {
    const { session, rust, journal, ouvrir } = banc();
    await ouvrir();
    rust.fermeture = "trousseau";
    await session.demanderDeconnexion();
    await session.confirmerDialogue();
    assert.equal(session.vue().ecran, "coque");
    assert.match(session.vue().dialogue?.erreur ?? "", /trousseau/u);
    assert.equal(session.vue().dialogue?.enCours, false);
    dansLOrdre(journal, ["fermer", "connecter"]);
  });

  it("se demande aussi depuis le verrou, base fermée", async () => {
    const { session, rust } = banc({ ...OUVERTE, etat: "verrouillee" });
    await session.lire();
    rust.nonEnvoyees = () => Promise.resolve(2);
    await session.demanderDeconnexion();
    assert.equal(session.vue().dialogue?.comptage?.nonEnvoyees, 2);
    await session.confirmerDialogue();
    assert.equal(session.vue().ecran, "connexion");
  });
});

describe("effacement", () => {
  it("la base est fermée et accusée pendant que le Rust attend, puis la page est rechargée, en dernier", async () => {
    const { session, rust, journal, ouvrir } = banc();
    await ouvrir();
    rust.effacement = () => session.fermetureDemandee(7);
    await session.demanderEffacement();
    await session.confirmerDialogue();
    dansLOrdre(journal, [
      "effacer",
      "écran attente",
      "vider (alice)",
      "fermerBase",
      "accuser 7",
      "memoriser https://instance.example",
      "recharger",
    ]);
    assert.equal(journal.filter((action) => action === "recharger").length, 1);
    assert.equal(journal.at(-1), "recharger");
  });

  it("l'accusé n'attend ni comptage, ni lecture de l'état : ils attendent eux-mêmes l'effacement", async () => {
    const { session, rust, journal, ouvrir } = banc();
    await ouvrir();
    rust.nonEnvoyees = () => new Promise(() => {});
    rust.lecture = new Promise(() => {});
    void session.demanderEffacement();
    void session.lire();
    await session.fermetureDemandee(1);
    assert.ok(journal.includes("accuser 1"));
  });

  it("base jamais ouverte : l'accusé part tout de suite et l'écran de connexion reste, sa saisie avec", async () => {
    const { session, journal } = banc(ferme());
    await session.lire();
    await tours();
    await session.fermetureDemandee(2);
    assert.ok(journal.includes("accuser 2"));
    assert.equal(session.vue().ecran, "connexion");
  });

  it("essai négatif : une base qui n'a pas pu être fermée n'est pas accusée", async () => {
    const { session, rust, journal, ouvrir } = banc();
    await ouvrir();
    rust.fermetureBase = "base occupée";
    await session.fermetureDemandee(3);
    assert.ok(journal.includes("fermerBase"));
    assert.ok(!journal.includes("accuser 3"));
  });

  it("refus avant la fermeture (document ouvert) : la coque reste, la phrase du Rust s'affiche", async () => {
    const { session, rust, ecrans, journal, ouvrir } = banc();
    await ouvrir();
    const phrase = "Rien n'a été effacé : « Conclusions.docx » est encore ouvert. Fermez-le, puis recommencez.";
    rust.effacement = () => Promise.reject(phrase);
    await session.demanderEffacement();
    await session.confirmerDialogue();
    await tours();
    assert.equal(session.vue().dialogue?.erreur, phrase);
    assert.equal(session.vue().dialogue?.enCours, false);
    assert.equal(ecrans.at(-1), "coque");
    assert.ok(!journal.includes("fermerBase") && !journal.includes("recharger"));
  });

  it("refus après la fermeture : la base et la synchro reprennent, la phrase reste affichée", async () => {
    const { session, rust, journal, ouvrir } = banc();
    await ouvrir();
    rust.effacement = async () => {
      await session.fermetureDemandee(4);
      throw "Rien n'a été effacé : la base locale est encore utilisée.";
    };
    await session.demanderEffacement();
    await session.confirmerDialogue();
    await tours();
    assert.equal(session.vue().ecran, "coque");
    assert.match(session.vue().dialogue?.erreur ?? "", /encore utilisée/u);
    dansLOrdre(journal, ["fermerBase", "accuser 4", "etat", "autoriser", "connecter"]);
    assert.ok(!journal.includes("recharger"));
  });
});

describe("« Se reconnecter »", () => {
  it("relance la synchro sans fermer la session", async () => {
    const { session, journal, ouvrir } = banc();
    await ouvrir();
    assert.match(await session.relancerSynchro(), /relancée/u);
    assert.deepEqual(journal, ["arreter", "connecter"]);
    assert.equal(session.vue().ecran, "coque");
  });

  it("un échec s'affiche, et la connexion est retentée", async () => {
    const { session, rust, plusTard, ouvrir } = banc();
    await ouvrir();
    rust.connexion = "trousseau";
    assert.match(await session.relancerSynchro(), /trousseau/u);
    await tours();
    assert.equal(plusTard.length, 1);
    assert.equal(session.vue().ecran, "coque");
  });
});

describe("envoi en cours au moment du verrou ou de la déconnexion", () => {
  it("le jeton est gardé jusqu'à la fin de l'envoi ; la coque et la base partent sans l'attendre", async () => {
    const { session, etat, journal, ouvrir } = banc();
    await ouvrir();
    let finir: (fini: boolean) => void = () => {};
    etat.operations = ["mail"];
    etat.finOperations = new Promise((resolve) => {
      finir = resolve;
    });
    await session.verrouiller();
    await tours();
    assert.equal(session.vue().ecran, "verrou");
    assert.ok(journal.includes("fermerBase"));
    assert.ok(!journal.includes("oublierJeton"));
    finir(true);
    await tours();
    assert.ok(journal.includes("oublierJeton"));
  });

  it("session rouverte avant la fin de l'envoi : le jeton reste", async () => {
    const { session, etat, journal, ouvrir } = banc();
    await ouvrir();
    let finir: (fini: boolean) => void = () => {};
    etat.operations = ["import"];
    etat.finOperations = new Promise((resolve) => {
      finir = resolve;
    });
    await session.verrouiller();
    await session.deverrouiller("secret");
    await tours();
    finir(true);
    await tours();
    assert.equal(session.vue().ecran, "coque");
    assert.ok(!journal.includes("oublierJeton"));
  });

  it("essai négatif : un jeton refusé par l'instance est oublié tout de suite", async () => {
    const { session, rust, etat, journal, ouvrir } = banc();
    await ouvrir();
    etat.operations = ["mail"];
    etat.finOperations = new Promise(() => {});
    rust.etat = ferme();
    await session.lire();
    assert.ok(journal.includes("oublierJeton"));
  });

  it("la boîte de déconnexion annonce l'opération en cours", async () => {
    const { session, etat, ouvrir } = banc();
    await ouvrir();
    etat.operations = ["mail"];
    await session.demanderDeconnexion();
    assert.deepEqual(session.vue().dialogue?.comptage?.operations, ["mail"]);
  });
});

describe("base locale abîmée", () => {
  it("la synchro initiale s'affiche, l'effacement y est possible avec un nombre annoncé illisible, puis la page est rechargée", async () => {
    const { session, rust, journal } = banc();
    rust.baseIllisible = true;
    rust.nonEnvoyees = () => Promise.reject("base illisible");
    await session.lire();
    await tours();
    assert.equal(session.vue().ecran, "sync-initiale");
    rust.effacement = () => session.fermetureDemandee(1);
    await session.demanderEffacement();
    assert.equal(session.vue().dialogue?.comptage?.nonEnvoyees, null);
    await session.confirmerDialogue();
    dansLOrdre(journal, ["effacer", "fermerBase", "accuser 1", "recharger"]);
  });
});

describe("effacement que le trousseau n'a pas fini", () => {
  const reste = ferme({
    motif: "effacement_reste_trousseau",
    message: "Les données de ce poste sont effacées, mais le trousseau du système a refusé.",
  });

  it("la page qui a connu les données est rechargée ; la suivante dit la vraie cause, sans se recharger encore", async () => {
    const { session, rust, etat, journal, ouvrir } = banc();
    await ouvrir();
    rust.effacement = async () => {
      etat.memoirePerimee = true;
      await session.fermetureDemandee(1);
      rust.etat = reste;
      throw reste.message;
    };
    await session.demanderEffacement();
    await session.confirmerDialogue();
    await tours();
    assert.equal(journal.filter((action) => action === "recharger").length, 1);

    const suivante = banc(reste);
    await suivante.session.lire();
    assert.equal(suivante.session.vue().ecran, "connexion");
    assert.equal(suivante.session.vue().avis, reste.message);
    assert.ok(!suivante.journal.includes("recharger"));
  });

  it("essai négatif : même trousseau illisible, l'avis ne dit jamais que les données sont conservées", async () => {
    const { session } = banc({ ...reste, etat: "illisible" });
    await session.lire();
    assert.doesNotMatch(session.vue().avis ?? "", /conservées|modifiées/u);
  });

  it("effacement demandé depuis l'écran de connexion : la page est rechargée aussi", async () => {
    const { session, rust, etat, journal } = banc(ferme());
    await session.lire();
    rust.effacement = () => {
      etat.memoirePerimee = true;
      rust.etat = reste;
      return Promise.reject(reste.message);
    };
    await session.demanderEffacement();
    await session.confirmerDialogue();
    assert.equal(journal.filter((action) => action === "recharger").length, 1);
  });
});

describe("attente de la base", () => {
  it("un arrêt qui dure montre l'attente, puis une issue ; la coque s'ouvre dès qu'il finit", async () => {
    const { session, rust, attentes, ouvrir } = banc();
    await ouvrir();
    let liberer: () => void = () => {};
    rust.fermetureFigee = new Promise((resolve) => {
      liberer = resolve;
    });
    await session.verrouiller();
    await tours();
    const ouverture = session.deverrouiller("secret");
    await tours();
    assert.equal(session.vue().ecran, "attente");
    assert.equal(session.vue().phase, "ouverture");
    assert.equal(session.vue().attenteLongue, false);
    attentes.at(-1)?.();
    assert.equal(session.vue().attenteLongue, true);
    liberer();
    await ouverture;
    await tours();
    assert.equal(session.vue().ecran, "coque");
    assert.equal(session.vue().attenteLongue, false);
  });

  it("essai négatif : l'échéance d'une ouverture finie ne dit plus rien", async () => {
    const { session, attentes, ouvrir } = banc();
    await ouvrir();
    attentes[0]?.();
    assert.equal(session.vue().attenteLongue, false);
  });
});

describe("chronomètre à la fermeture", () => {
  it("fermeture subie : l'avis dit la durée conservée ; fermeture demandée : la boîte l'a déjà dit", async () => {
    const subie = banc();
    await subie.ouvrir();
    subie.etat.secondesChrono = 7_500;
    subie.rust.etat = ferme({ motif: "jeton_refuse" });
    await subie.session.lire();
    assert.match(subie.session.vue().avis ?? "", /refusé la session.*chronomètre \(2 h 05\) est conservé/u);

    const demandee = banc();
    await demandee.ouvrir();
    demandee.etat.secondesChrono = 7_500;
    await demandee.session.demanderDeconnexion();
    await demandee.session.confirmerDialogue();
    assert.equal(demandee.session.vue().avis, null);
  });

  it("essai négatif : sans chronomètre en cours, rien n'est ajouté", async () => {
    const { session, rust, ouvrir } = banc();
    await ouvrir();
    rust.etat = ferme();
    await session.lire();
    assert.doesNotMatch(session.vue().avis ?? "", /chronomètre/u);
  });

  it("essai négatif : un temps que le poste n'a pas pu garder n'est pas dit conservé", async () => {
    const { session, rust, etat, ouvrir } = banc();
    await ouvrir();
    etat.secondesChrono = 7_500;
    etat.chronoGarde = false;
    rust.etat = ferme();
    await session.lire();
    assert.match(session.vue().avis ?? "", /chronomètre \(2 h 05\) n'a pas pu être conservé/u);
  });

  it("le temps gardé est repris à l'ouverture, et dès une relance sous le verrou", async () => {
    const ouverte = banc();
    await ouverte.ouvrir();
    assert.equal(ouverte.etat.chronoDe, "alice");
    const verrouillee = banc({ ...OUVERTE, etat: "verrouillee" });
    await verrouillee.session.lire();
    assert.equal(verrouillee.etat.chronoDe, "alice");
    const absente = banc(ferme());
    await absente.session.lire();
    assert.equal(absente.etat.chronoDe, null);
  });

  it("« Enregistrer ce temps » : écrit base ouverte, avant la fermeture de la session", async () => {
    const { session, journal, ouvrir } = banc();
    await ouvrir();
    await session.demanderDeconnexion();
    await session.confirmerDialogue(true);
    await tours();
    assert.equal(session.vue().ecran, "connexion");
    dansLOrdre(journal, ["enregistrerChrono", "fermer", "fermerChrono", "écran connexion", "vider (alice)", "fermerBase"]);
  });

  it("enregistrement refusé ou impossible : la déconnexion s'arrête, le dit, et peut reprendre en gardant le temps", async () => {
    const { session, etat, journal, ouvrir } = banc();
    await ouvrir();
    etat.enregistrement = () => Promise.resolve({ ok: false, message: "Aucun taux." });
    await session.demanderDeconnexion();
    await session.confirmerDialogue(true);
    assert.equal(session.vue().ecran, "coque");
    assert.match(session.vue().dialogue?.erreur ?? "", /n'a pas pu être enregistré. Aucun taux./u);
    assert.equal(session.vue().dialogue?.enCours, false);
    assert.ok(!journal.includes("fermer") && !journal.includes("fermerChrono"));
    etat.enregistrement = () => Promise.reject(new Error("base"));
    await session.confirmerDialogue(true);
    assert.match(session.vue().dialogue?.erreur ?? "", /ne répond pas/u);
    await session.confirmerDialogue();
    assert.equal(session.vue().ecran, "connexion");
  });

  it("base muette pendant l'enregistrement : la boîte est rendue, jamais bloquée", async (contexte) => {
    const { session, etat, ouvrir } = banc();
    await ouvrir();
    etat.enregistrement = () => new Promise(() => {});
    await session.demanderDeconnexion();
    contexte.mock.timers.enable({ apis: ["setTimeout"] });
    const confirmation = session.confirmerDialogue(true);
    contexte.mock.timers.tick(10_000);
    await confirmation;
    assert.equal(session.vue().dialogue?.enCours, false);
    assert.match(session.vue().dialogue?.erreur ?? "", /ne répond pas/u);
  });

  it("session fermée pendant l'enregistrement : la fermeture forcée n'attend pas et l'emporte", async () => {
    const { session, rust, etat, journal, ouvrir } = banc();
    await ouvrir();
    let finir: (resultat: ResultatEnregistrement) => void = () => {};
    etat.enregistrement = () =>
      new Promise((resolve) => {
        finir = resolve;
      });
    await session.demanderDeconnexion();
    const confirmation = session.confirmerDialogue(true);
    rust.etat = ferme();
    await session.lire();
    assert.equal(session.vue().ecran, "connexion");
    finir({ ok: true });
    await confirmation;
    assert.ok(!journal.includes("fermer"));
    assert.equal(session.vue().dialogue, null);
  });

  it("temps que le poste ne peut pas garder : la déconnexion s'arrête et le dit", async () => {
    const { session, etat, journal, ouvrir } = banc();
    await ouvrir();
    etat.chronoGarde = false;
    await session.demanderDeconnexion();
    await session.confirmerDialogue();
    assert.equal(session.vue().ecran, "coque");
    assert.match(session.vue().dialogue?.erreur ?? "", /n'a pas pu être gardé/u);
    assert.ok(!journal.includes("fermer"));
  });

  it("effacement réussi : le temps est oublié avant le rechargement ; refusé, il reste", async () => {
    const reussi = banc();
    await reussi.ouvrir();
    await reussi.session.demanderEffacement();
    await reussi.session.confirmerDialogue();
    dansLOrdre(reussi.journal, ["effacer", "recharger"]);
    assert.equal(reussi.etat.chronoOublie, true);
    const refuse = banc();
    await refuse.ouvrir();
    refuse.rust.effacement = () => Promise.reject("Rien n'a été effacé.");
    await refuse.session.demanderEffacement();
    await refuse.session.confirmerDialogue();
    await tours();
    assert.equal(refuse.etat.chronoOublie, false);
  });
});

describe("saisie non enregistrée", () => {
  it("le verrou demandé attend la confirmation ; « Rester » ne change rien ; confirmé, il se pose", async () => {
    const { session, etat, journal, ouvrir } = banc();
    await ouvrir();
    etat.saisie = true;
    await session.demanderVerrouillage();
    assert.equal(session.vue().dialogue?.genre, "verrouillage");
    assert.equal(session.vue().ecran, "coque");
    session.annulerDialogue();
    assert.equal(session.vue().dialogue, null);
    assert.ok(!journal.includes("verrouiller"));
    await session.demanderVerrouillage();
    await session.confirmerDialogue();
    assert.equal(session.vue().ecran, "verrou");
    assert.equal(session.vue().dialogue, null);
  });

  it("essai négatif : rien à perdre, le verrou se pose sans question", async () => {
    const { session, ouvrir } = banc();
    await ouvrir();
    await session.demanderVerrouillage();
    assert.equal(session.vue().ecran, "verrou");
    assert.equal(session.vue().dialogue, null);
  });

  it("la boîte de déconnexion le signale ; une fermeture forcée n'attend pas", async () => {
    const { session, rust, etat, ouvrir } = banc();
    await ouvrir();
    etat.saisie = true;
    await session.demanderDeconnexion();
    assert.equal(session.vue().dialogue?.saisie, true);
    rust.etat = ferme();
    await session.lire();
    assert.equal(session.vue().ecran, "connexion");
  });
});
