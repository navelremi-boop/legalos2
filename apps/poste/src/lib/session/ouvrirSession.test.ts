import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { FichierAnnexe, Ouverture } from "./commandes.ts";
import { suivreEffacement } from "./effacementSuivi.ts";
import { ouvrirSession, type DependancesOuverture } from "./ouvrirSession.ts";

const OUVERTE: Ouverture = { resultat: "ouverte", effacement_acheve: false };
const autre = (nonEnvoyees: number | null, connu = true): Ouverture => ({
  resultat: "autre_compte",
  connu,
  non_envoyees: nonEnvoyees,
  effacement_acheve: false,
});

/** `ouvertures` : réponses successives du Rust ; une chaîne est un refus. */
function banc(ouvertures: (Ouverture | string)[], options: { annexes?: FichierAnnexe[] | "erreur"; effacement?: string } = {}) {
  const journal: string[] = [];
  let effacees = false;
  const deps: DependancesOuverture = {
    ouvrir: () => {
      journal.push("ouvrir");
      const reponse = ouvertures.shift();
      if (reponse === undefined) throw new Error("ouverture de trop");
      return typeof reponse === "string" ? Promise.reject(reponse) : Promise.resolve(reponse);
    },
    fermer: () => {
      journal.push("fermer");
      return Promise.resolve();
    },
    annexes: () => {
      journal.push("annexes");
      return options.annexes === "erreur" ? Promise.reject("illisible") : Promise.resolve(options.annexes ?? []);
    },
    effacer: () => {
      journal.push("effacer");
      if (options.effacement !== undefined) return Promise.reject(options.effacement);
      effacees = true;
      return Promise.resolve();
    },
    ranger: () => journal.push("ranger"),
    memoirePerimee: () => effacees,
    recharger: () => journal.push("recharger"),
  };
  return { deps, journal };
}

function message(resultat: Awaited<ReturnType<typeof ouvrirSession>>): string {
  if (resultat.ok) assert.fail("refus attendu");
  return resultat.message;
}

describe("ouverture de la session du poste", () => {
  it("même compte : la session s'ouvre, l'adresse est rangée, la page n'est pas rechargée", async () => {
    const { deps, journal } = banc([OUVERTE]);
    assert.deepEqual(await ouvrirSession(deps), { ok: true, rechargee: false });
    assert.deepEqual(journal, ["ouvrir", "ranger"]);
  });

  it("autre compte, tout est envoyé : effacement, ouverture, puis un seul rechargement, en dernier", async () => {
    const { deps, journal } = banc([autre(0), OUVERTE]);
    assert.deepEqual(await ouvrirSession(deps), { ok: true, rechargee: true });
    assert.deepEqual(journal, ["ouvrir", "annexes", "effacer", "ouvrir", "ranger", "recharger"]);
  });

  it("essai négatif : autre compte avec une file non vide, refus expliqué, rien n'est effacé ni rangé", async () => {
    const { deps, journal } = banc([autre(3)]);
    assert.match(message(await ouvrirSession(deps)), /3 modifications non envoyées, faites avec un autre compte/u);
    assert.deepEqual(journal, ["ouvrir"]);
  });

  it("essai négatif : un nombre illisible vaut un refus, jamais zéro", async () => {
    const { deps, journal } = banc([autre(null, false)]);
    assert.match(message(await ouvrirSession(deps)), /n'a pas pu être lu/u);
    assert.deepEqual(journal, ["ouvrir"]);
  });

  it("essai négatif : des fichiers mis à côté des documents, ou impossibles à compter, empêchent l'effacement", async () => {
    const annexe = { document_id: "d", nom: "note.pdf" };
    for (const annexes of [[annexe], "erreur"] as const) {
      const { deps, journal } = banc([autre(0)], { annexes: annexes === "erreur" ? annexes : [...annexes] });
      assert.match(message(await ouvrirSession(deps)), /Connexion refusée.*Rien n'a été effacé/u);
      assert.deepEqual(journal, ["ouvrir", "annexes"]);
    }
  });

  it("effacement refusé : la phrase du Rust s'affiche, la session ne s'ouvre pas", async () => {
    const phrase = "Rien n'a été effacé : « Conclusions.docx » est encore ouvert. Fermez-le, puis recommencez.";
    const { deps, journal } = banc([autre(0)], { effacement: phrase });
    assert.equal(message(await ouvrirSession(deps)), phrase);
    assert.deepEqual(journal, ["ouvrir", "annexes", "effacer"]);
  });

  it("ouverture ratée après l'effacement : la connexion suivante recharge la page, qui garde l'ancien compte en mémoire", async () => {
    const { deps, journal } = banc([autre(0), "indisponible", OUVERTE]);
    assert.match(message(await ouvrirSession(deps)), /n'a pas confirmé la connexion/u);
    assert.ok(!journal.includes("ranger") && !journal.includes("recharger"));
    journal.length = 0;
    assert.deepEqual(await ouvrirSession(deps), { ok: true, rechargee: true });
    assert.deepEqual(journal, ["ouvrir", "ranger", "recharger"]);
  });

  it("effacement achevé pendant l'ouverture : la page garde les données effacées, elle est rechargée une fois", async () => {
    const { deps, journal } = banc([{ resultat: "ouverte", effacement_acheve: true }]);
    assert.deepEqual(await ouvrirSession(deps), { ok: true, rechargee: true });
    assert.deepEqual(journal, ["ouvrir", "ranger", "recharger"]);
  });

  it("effacement rejeté après son point de non-retour, puis achevé à la connexion suivante : un rechargement", async () => {
    const { deps, journal } = banc([autre(0), OUVERTE]);
    const suivi = suivreEffacement(() => Promise.reject("L'effacement n'est pas terminé."));
    const avec = { ...deps, ...suivi };
    assert.match(message(await ouvrirSession(avec)), /pas terminé/u);
    assert.deepEqual(await ouvrirSession(avec), { ok: true, rechargee: true });
    assert.equal(journal.filter((action) => action === "recharger").length, 1);
  });

  it("l'effacement n'est offert que si le propriétaire des données est inconnu, et que l'ouverture ne peut pas le faire", async () => {
    const annexe = { document_id: "d", nom: "note.pdf" };
    const cas: [boolean, number | null, FichierAnnexe[]][] = [
      [false, 3, []],
      [false, null, []],
      [false, 0, [annexe]],
      [true, 3, []],
      [true, null, []],
      [true, 0, [annexe]],
    ];
    for (const [connu, nonEnvoyees, annexes] of cas) {
      const { deps, journal } = banc([autre(nonEnvoyees, connu)], { annexes });
      const resultat = await ouvrirSession(deps);
      assert.equal(resultat.ok || resultat.effacementOffert, !connu, `${String(connu)} ${String(nonEnvoyees)}`);
      assert.ok(!journal.includes("effacer"), "jamais sans confirmation");
      if (!connu) assert.doesNotMatch(message(resultat), /Connectez-vous avec ce compte/u);
    }
    const { deps } = banc(["indisponible"]);
    const panne = await ouvrirSession(deps);
    assert.equal(panne.ok || panne.effacementOffert, false);
  });

  it("une entrée lisible sans session utilisable est fermée, puis l'ouverture est tentée une seule fois de plus", async () => {
    const { deps, journal } = banc(["session_existante", OUVERTE]);
    assert.equal((await ouvrirSession(deps)).ok, true);
    assert.deepEqual(journal, ["ouvrir", "fermer", "ouvrir", "ranger"]);

    const second = banc(["session_existante", "session_existante"]);
    assert.match(message(await ouvrirSession(second.deps)), /déjà ouverte/u);
    assert.deepEqual(second.journal, ["ouvrir", "fermer", "ouvrir"]);
  });

  it("essai négatif : un refus de l'instance ne ferme rien et n'efface rien", async () => {
    for (const code of ["jeton_refuse", "indisponible", "trousseau", "inconnu"]) {
      const { deps, journal } = banc([code]);
      assert.notEqual(message(await ouvrirSession(deps)), "");
      assert.deepEqual(journal, ["ouvrir"], code);
    }
  });
});
