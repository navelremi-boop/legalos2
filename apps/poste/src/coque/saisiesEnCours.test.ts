import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { creerSuiviSaisies } from "./saisiesEnCours.ts";

type Champ = { valeur: string; present: boolean; formulaire: string };
const champ = (valeur: string, formulaire = "a"): Champ => ({ valeur, present: true, formulaire });
const suivre = () => {
  const suivi = creerSuiviSaisies<Champ>(
    (c) => c.valeur,
    (c) => c.present,
  );
  const taper = (c: Champ, valeur: string) => {
    suivi.approcher(c);
    c.valeur = valeur;
    suivi.modifier(c);
  };
  return { suivi, taper };
};

describe("saisies en cours", () => {
  it("un formulaire ouvert, parcouru, mais intact ne retient rien", () => {
    const { suivi } = suivre();
    suivi.approcher(champ("aujourd'hui"));
    assert.equal(suivi.enCours(), false);
  });

  it("une valeur modifiée retient ; revenue à celle d'avant, non", () => {
    const { suivi, taper } = suivre();
    const nom = champ("Martin");
    taper(nom, "Martinez");
    assert.equal(suivi.enCours(), true);
    taper(nom, "Martin");
    assert.equal(suivi.enCours(), false);
  });

  it("une valeur chargée après l'arrivée du curseur fait référence", () => {
    const { suivi, taper } = suivre();
    const nom = champ("");
    suivi.approcher(nom);
    nom.valeur = "Lu en base";
    taper(nom, "Changé");
    assert.equal(suivi.enCours(), true);
    nom.valeur = "Lu en base";
    assert.equal(suivi.enCours(), false);
  });

  it("enregistré ou fermé, un formulaire ne retient plus ; un autre, si", () => {
    const { suivi, taper } = suivre();
    const [un, autre] = [champ("", "a"), champ("", "b")];
    taper(un, "x");
    taper(autre, "y");
    suivi.enregistrer((c) => c.formulaire === "a");
    assert.equal(suivi.enCours(), true);
    autre.present = false;
    assert.equal(suivi.enCours(), false);
  });
});
