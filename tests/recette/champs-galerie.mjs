#!/usr/bin/env node
/**
 * Garde-fou « champs de galerie » (consigne du 28/12/2026, C2) : un champ facultatif ou annulable que le poste montre doit
 * recevoir une valeur quelque part dans le code de production. Il échoue si un champ n'est renseigné que par la galerie
 * et ses jeux de démonstration, ou, pour une propriété de composant, une donnée qu'un composant reçoit ou un type écrit
 * dans un écran, s'il ne l'est par personne. `null` et `undefined` ne renseignent rien ; un champ recopié d'un autre champ
 * vide non plus. Les essais et les portes ouvertes aux recettes ne comptent pas.
 *
 * Hors de portée : les options d'une fonction qui n'est pas un composant (horloge injectée, taille limite…) ; une requête
 * dont la liste de colonnes est composée ailleurs ; un état ou une fonction qui ne rend jamais que `undefined`.
 *
 * Usage : node tests/recette/champs-galerie.mjs
 */
import { pathToFileURL } from "node:url";
import { lieu, projetDeTextes, projetDuPoste, renseignements } from "./lib/arbre-typescript.mjs";

/** Seule exception : le jeu figé qu'un écran reçoit de la galerie à la place de la base locale (`lignesFixes`, `profilFixe`). */
const JEU_FIGE = /[a-z]Fixes?$/;

/** Constats « fichier:ligne raison ». */
export function controler(projet) {
  return renseignements(projet)
    .filter((champ) => !champ.production && (champ.galerie ? !JEU_FIGE.test(champ.nom) : champ.affiche))
    .map(({ noeud, nom, porteur, galerie }) => `${lieu(projet, noeud)} ${porteur}.${nom} : ${galerie ? "renseigné seulement par la galerie" : "jamais renseigné"}`);
}

const FICHE = `export type Fiche = { nom: string; badge?: string };
export function Carte({ fiche, onVoir }: { fiche: Fiche; onVoir?: () => void }) {
  return <p>{fiche.badge ?? fiche.nom}{onVoir ? "voir" : ""}</p>;
}`;
const galerie = (attributs) => `import { Carte } from "./Carte.tsx";
export const Galerie = () => <Carte ${attributs} />;`;
/** Nom, constats attendus (« porteur.champ ») et fichiers ajoutés à `Carte.tsx`. */
const ESSAIS = [
  ["champ et rappel renseignés par la seule galerie", ["Carte.onVoir", "Fiche.badge"], {
    "src/App.tsx": `import { Carte } from "./Carte.tsx"; export const App = () => <Carte fiche={{ nom: "a" }} />;`,
    "src/screens/GalerieDemo.tsx": galerie(`fiche={{ nom: "a", badge: "Validée" }} onVoir={() => undefined}`).replace("./Carte", "../Carte"),
  }],
  ["null et undefined ne renseignent rien", ["Carte.onVoir", "Fiche.badge"], {
    "src/App.tsx": `import { Carte } from "./Carte.tsx"; export const App = ({ v }: { v: boolean }) => <Carte fiche={{ nom: "a", badge: v ? undefined : undefined }} onVoir={undefined} />;`,
  }],
  ["un champ recopié d'un champ vide reste vide", ["Carte.onVoir", "Fiche.badge", "Ligne.badge"], {
    "src/App.tsx": `import { Carte } from "./Carte.tsx";
type Ligne = { nom: string; badge?: string };
const lignes: Ligne[] = [{ nom: "a" }];
export const App = () => <div>{lignes.map((l) => <Carte fiche={{ nom: l.nom, badge: l.badge }} />)}</div>;`,
  }],
  ["un champ recopié d'un champ renseigné l'est aussi", [], {
    "src/App.tsx": `import { Carte } from "./Carte.tsx";
type Ligne = { nom: string; badge?: string };
const lignes: Ligne[] = [{ nom: "a", badge: "b" }];
export const App = () => <div>{lignes.map((l) => <Carte fiche={l} onVoir={() => undefined} />)}</div>;`,
  }],
  ["un objet d'une autre forme et une lecture de la base renseignent", ["Carte.onVoir"], {
    "src/App.tsx": `import { Carte } from "./Carte.tsx";
declare function getAll<T>(sql: string): T[];
const fiches = getAll<{ id: string; badge: string }>("SELECT").map((l) => ({ nom: l.id, badge: l.badge }));
export const App = () => <div>{fiches.map((fiche) => <Carte fiche={fiche} />)}</div>;`,
  }],
  ["une colonne annoncée que la requête ne lit pas", ["Carte.onVoir", "Fiche.badge", "Ligne.badge"], {
    "src/App.tsx": `import { Carte } from "./Carte.tsx";
declare function getAll<T>(sql: string): T[];
type Ligne = { nom: string; badge: string | null };
const lignes = getAll<Ligne>("SELECT nom FROM fiches");
export const App = () => <div>{lignes.map((l) => <Carte fiche={{ nom: l.nom, badge: l.badge ?? undefined }} />)}</div>;`,
  }],
  ["un essai ne renseigne rien, un jeu figé de la galerie est admis", ["Carte.onVoir", "Fiche.badge"], {
    "src/App.tsx": `import { Carte, type Fiche } from "./Carte.tsx"; export const App = ({ fichesFixes = [] }: { fichesFixes?: Fiche[] }) => <div>{fichesFixes.length}<Carte fiche={{ nom: "a" }} /></div>;`,
    "src/carte.test.ts": `import type { Fiche } from "./Carte.tsx"; export const f: Fiche = { nom: "a", badge: "b" };`,
    "src/screens/GalerieDemo.tsx": `import { App } from "../App.tsx"; export const Galerie = () => <App fichesFixes={[{ nom: "a" }]} />;`,
  }],
];

function essayer() {
  for (const [nom, attendus, textes] of ESSAIS) {
    const constats = controler(projetDeTextes({ "src/Carte.tsx": FICHE, ...textes }));
    const vus = constats.map((c) => c.split(" ")[1]).sort();
    if (vus.join() !== attendus.join()) throw new Error(`essai « ${nom} » : attendu [${attendus.join(", ")}], vu [${vus.join(", ")}]`);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  essayer();
  const constats = controler(projetDuPoste());
  for (const constat of constats) console.error(`champs-galerie: FAIL — ${constat}`);
  if (constats.length > 0) {
    console.error("champs-galerie: brancher la donnée si elle existe, sinon retirer le champ et ce qui l'affiche.");
    process.exit(1);
  }
  console.log(`champs-galerie: OK — ${String(ESSAIS.length)} essais, chaque champ montré reçoit une valeur hors de la galerie`);
}
