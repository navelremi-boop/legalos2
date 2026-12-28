# Notices des tiers

LEGAL OS est distribué sous MIT ou Apache-2.0 (`LICENSE-MIT`, `LICENSE-APACHE`).

Une copie ou un portage de code sous MIT, Apache-2.0 ou BSD ajoute ici l'en-tête d'origine. Le code sous MPL-2.0 n'est pas copié. Le code sous GPL, AGPL ou LGPL n'est pas ouvert.

## Code repris dans le dépôt

Aucun. `tauri-plugin-wdio-webdriver` est consommé depuis crates.io (2.0.0), sans copie locale.

## Dépendances figées (pas une copie)

| Crate | Version | Licence | Registre |
| --- | --- | --- | --- |
| tauri-plugin-wdio-webdriver | 2.0.0 | MIT | https://crates.io/crates/tauri-plugin-wdio-webdriver/2.0.0 |
| io-imap | 0.6.1 | MIT OR Apache-2.0 | https://crates.io/crates/io-imap/0.6.1 |
| imap-codec | 2.0.0-alpha.8 | MIT OR Apache-2.0 | https://crates.io/crates/imap-codec/2.0.0-alpha.8 |
| notify | 8.2.0 | CC0-1.0 | https://crates.io/crates/notify/8.2.0 |
| argon2 | 0.6.0 | MIT OR Apache-2.0 | https://crates.io/crates/argon2/0.6.0 |
| password-hash | 0.6.1 | MIT OR Apache-2.0 | https://crates.io/crates/password-hash/0.6.1 |
| quick-xml | 0.42.0 | MIT | https://crates.io/crates/quick-xml/0.42.0 |
| zip | 8.6.0 | MIT | https://crates.io/crates/zip/8.6.0 |
| pdf-extract | 0.12.1 | MIT | https://crates.io/crates/pdf-extract/0.12.1 |
| @sqlite.org/sqlite-wasm | 3.53.4-build1 | Apache-2.0 | https://www.npmjs.com/package/@sqlite.org/sqlite-wasm |
| @tiptap/react, @tiptap/core, @tiptap/pm, @tiptap/starter-kit | 3.31.4 | MIT | https://www.npmjs.com/package/@tiptap/react (transitives MIT : `prosemirror-*`, `linkifyjs`, `fast-equals`, `orderedmap`, `rope-sequence`, `w3c-keyname`) |
| docxtemplater | 3.71.1 | MIT | https://www.npmjs.com/package/docxtemplater |
| pizzip | 3.3.0 | MIT OR GPL-3.0 (retenue : MIT) | https://www.npmjs.com/package/pizzip |

## Données embarquées

| Donnée | Licence | Fichier | Source |
| --- | --- | --- | --- |
| Base officielle des codes postaux | Licence Ouverte 2.0 | `apps/poste/src/contacts/codesPostaux.json` (table code → communes, tirée du CSV du 2026-10-08) | La Poste, https://www.data.gouv.fr/datasets/base-officielle-des-codes-postaux |
| Catégories juridiques | nomenclature publiée par l'Insee | `apps/poste/src/contacts/formesJuridiques.json` (code → libellé, classeur du 1er septembre 2022) | Insee, https://www.insee.fr/fr/information/2028129 |

## Polices embarquées

| Police | Licence | Fichiers | Remarque |
| --- | --- | --- | --- |
| Atkinson Hyperlegible Next (Braille Institute) | SIL OFL 1.1, sans nom réservé | `apps/poste/public/fonts/atkinson-hyperlegible-next/` (licence : `OFL.txt`) | `AtkinsonHyperlegibleNext-Interface-Variable.ttf` est une version modifiée (zéro sans barre), produite par `design/fonts/zero-sans-barre.py`, sous la même licence et sous le nom de famille « Atkinson Hyperlegible Next Interface ». |
