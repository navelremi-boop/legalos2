import assert from "node:assert/strict";
import { it } from "node:test";
import { libelleQuand, phraseConflit } from "./libellesAgenda.ts";

const conflit = (champ: string, valeur: string) =>
  phraseConflit(champ, valeur, "Audience", "2026-12-29").replaceAll(/[\u00a0\u202f]/gu, " ");

it("un conflit d'agenda se lit en clair, sans valeur technique", () => {
  assert.equal(conflit("debut", "2026-12-30T13:00:00Z"), "Conflit d'agenda sur « Audience » : deux postes ont changé la date. Valeur gardée : mercredi 30 décembre, 14 h 00.");
  assert.equal(conflit("titre", "Plaidoirie"), "Conflit d'agenda sur « Audience » : deux postes ont changé le titre. Valeur gardée : Plaidoirie.");
  assert.equal(conflit("rappel_le", ""), "Conflit d'agenda sur « Audience » : deux postes ont changé le rappel. Valeur gardée : aucune.");
  assert.equal(conflit("fait_le", "2026-12-30T13:00:00Z"), "Conflit d'agenda sur « Audience » : marqué comme fait.");
  assert.equal(conflit("debut_manuel", "true"), "Conflit d'agenda sur « Audience » : vérifiez sa date.");
});

it("la date d'un élément porte l'année si ce n'est pas l'année en cours", () => {
  assert.match(libelleQuand("2027-01-04T08:00:00Z", "2026-12-29"), /2027/u);
  assert.equal(libelleQuand("illisible", "2026-12-29"), "date illisible");
});
