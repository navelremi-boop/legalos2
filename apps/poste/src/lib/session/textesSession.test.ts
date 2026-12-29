import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  texteAnnexes,
  texteAutreCompte,
  texteAutreCompteAnnexes,
  texteChronometreFerme,
  texteTempsEffaces,
  texteErreurSession,
  texteEssaisRestants,
  texteNonEnvoyeesDeconnexion,
  texteNonEnvoyeesEffacement,
  texteOperation,
} from "./textesSession.ts";

describe("textes de la session", () => {
  it("déconnexion : aucune, une, plusieurs, illisible", () => {
    assert.equal(texteNonEnvoyeesDeconnexion(0), "Toutes vos modifications sont envoyées.");
    assert.equal(
      texteNonEnvoyeesDeconnexion(1),
      "1 modification n'est pas encore envoyée. Elle partira à votre prochaine connexion.",
    );
    assert.equal(
      texteNonEnvoyeesDeconnexion(3),
      "3 modifications ne sont pas encore envoyées. Elles partiront à votre prochaine connexion.",
    );
    assert.match(texteNonEnvoyeesDeconnexion(null), /n'a pas pu être lu/u);
  });

  it("effacement : aucune, une, plusieurs, illisible", () => {
    assert.equal(texteNonEnvoyeesEffacement(0), "Aucune modification ne sera perdue.");
    assert.equal(texteNonEnvoyeesEffacement(1), "1 modification non envoyée sera perdue définitivement.");
    assert.equal(texteNonEnvoyeesEffacement(3), "3 modifications non envoyées seront perdues définitivement.");
    assert.match(texteNonEnvoyeesEffacement(null), /n'a pas pu être lu.*perdues définitivement/u);
  });

  it("essai négatif : un nombre illisible n'est jamais annoncé comme nul", () => {
    for (const texte of [texteNonEnvoyeesDeconnexion(null), texteNonEnvoyeesEffacement(null), texteAnnexes(null) ?? ""]) {
      assert.doesNotMatch(texte, /Toutes vos|Aucune|\b0\b/u);
      assert.notEqual(texte, "");
    }
  });

  it("fichiers annexes : annoncés seulement s'il y en a", () => {
    assert.equal(texteAnnexes(0), null);
    assert.equal(texteAnnexes(1), "1 fichier enregistré à côté de vos documents sera supprimé.");
    assert.equal(texteAnnexes(2), "2 fichiers enregistrés à côté de vos documents seront supprimés.");
  });

  it("autre compte : le nombre, l'auteur, et ce qui n'a pas été fait", () => {
    assert.equal(
      texteAutreCompte({ connu: true, nonEnvoyees: 3 }),
      "Connexion refusée. Ce poste contient 3 modifications non envoyées, faites avec un autre compte. Connectez-vous avec ce compte pour les envoyer. Rien n'a été envoyé ni effacé.",
    );
    assert.equal(
      texteAutreCompte({ connu: true, nonEnvoyees: 1 }),
      "Connexion refusée. Ce poste contient 1 modification non envoyée, faite avec un autre compte. Connectez-vous avec ce compte pour l'envoyer. Rien n'a été envoyé ni effacé.",
    );
    assert.match(texteAutreCompte({ connu: true, nonEnvoyees: null }), /n'a pas pu être lu.*ni effacé/u);
    assert.match(texteAutreCompteAnnexes({ connu: true, annexes: 2 }), /2 fichiers enregistrés.*Rien n'a été effacé/u);
    assert.match(texteAutreCompteAnnexes({ connu: true, annexes: 1 }), /1 fichier enregistré.*le mettre ailleurs/u);
    assert.match(texteAutreCompteAnnexes({ connu: true, annexes: null }), /n'ont pas pu être comptés/u);
  });

  it("propriétaire inconnu : aucune connexion n'est conseillée, l'effacement est l'issue", () => {
    const textes = [
      texteAutreCompte({ connu: false, nonEnvoyees: 1 }),
      texteAutreCompte({ connu: false, nonEnvoyees: 3 }),
      texteAutreCompte({ connu: false, nonEnvoyees: null }),
      texteAutreCompteAnnexes({ connu: false, annexes: 2 }),
      texteAutreCompteAnnexes({ connu: false, annexes: null }),
    ];
    for (const texte of textes) {
      assert.match(texte, /n'est pas connu.*effacez ses données.*Rien n'a été envoyé ni effacé/u);
      assert.doesNotMatch(texte, /Connectez-vous|recommencez/u);
    }
    assert.match(textes[0] ?? "", /1 modification non envoyée\./u);
    assert.match(textes[2] ?? "", /n'a pas pu être lu/u);
  });

  it("chronomètre fermé : sa durée, sans le dossier, et ce qu'il devient", () => {
    assert.match(texteChronometreFerme({ secondes: 7_500, garde: true }), /\(2 h 05\) est conservé sur ce poste/u);
    assert.match(texteChronometreFerme({ secondes: 20, garde: true }), /moins d'une minute/u);
    assert.match(texteChronometreFerme({ secondes: 7_500, garde: false }), /n'a pas pu être conservé/u);
  });

  it("effacement : les temps gardés sont comptés, sans dire à qui ils sont", () => {
    assert.equal(texteTempsEffaces(0), null);
    assert.match(texteTempsEffaces(1) ?? "", /^Un temps .* sera perdu/u);
    assert.match(texteTempsEffaces(2) ?? "", /^2 temps .* seront perdus/u);
  });

  it("chaque opération en cours a sa phrase, différente à l'effacement", () => {
    const operations = ["mail", "import", "document"] as const;
    const phrases = operations.flatMap((o) => [texteOperation(o, "deconnexion"), texteOperation(o, "effacement")]);
    assert.equal(new Set(phrases).size, 6);
  });

  it("essais restants, au singulier et au pluriel", () => {
    assert.equal(texteEssaisRestants(3), "Mot de passe incorrect. Il reste 3 essais.");
    assert.equal(texteEssaisRestants(1), "Mot de passe incorrect. Il reste 1 essai.");
  });

  it("chaque code du Rust a sa phrase ; un code inconnu en a une aussi, sans montrer le code", () => {
    const codes = [
      "champ_vide",
      "instance_invalide",
      "session_existante",
      "session_fermee",
      "session_verrouillee",
      "jeton_refuse",
      "indisponible",
      "trousseau",
      "fichiers",
      "entree_trop_longue",
      "effacement_inacheve",
    ];
    const phrases = new Set(codes.map(texteErreurSession));
    assert.equal(phrases.size, codes.length);
    assert.ok(!phrases.has(texteErreurSession("autre")));
    assert.doesNotMatch(texteErreurSession("autre"), /autre/u);
  });
});
