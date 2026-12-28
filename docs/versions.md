# LEGAL OS — Versions des dépendances

Vérifiées le **2026-09-26** (mise à jour Node / Rust image) et le **2026-09-24** pour le reste, dans la documentation officielle ou les registres publics (crates.io, npm, Docker Hub, docs produit). Ne pas modifier sans re-vérification à la date du jour.

## Poste (application desktop)

| Composant | Version figée | Source |
|-----------|---------------|--------|
| Tauri (crate) | **2.13.1** | https://crates.io/crates/tauri/2.13.1 — vérifié le 2026-12-25 (API crates.io), publiée le 2026-12-12, non retirée ; Apache-2.0 OR MIT ; consigne de l'architecte du 22/12/2026 (crash `0xC0000374`, tauri-apps/tauri#15408 corrigé par #15411). Verrouillés avec elle : `tauri-runtime-wry` 2.14.0, `tao` 0.38.0, `wry` 0.58.2 ; plancher `tauri-runtime-wry` 2.13.0 contrôlé par `tests/recette/tauri-version-minimale.mjs` |
| tauri-build | **2.8.1** | https://crates.io/crates/tauri-build/2.8.1 — vérifié le 2026-12-25 (API crates.io), publiée le 2026-12-12 ; Apache-2.0 OR MIT |
| tauri-plugin-opener | **2.7.3** | https://crates.io/crates/tauri-plugin-opener/2.7.3 — vérifié le 2026-12-25 (API crates.io), publiée le 2026-11-10 ; Apache-2.0 OR MIT ; paquet npm `@tauri-apps/plugin-opener` 2.7.3 |
| @tauri-apps/api | **2.13.0** (exacte) | https://www.npmjs.com/package/@tauri-apps/api — vérifié npm le 2026-12-25, publiée le 2026-11-28 |
| @tauri-apps/cli | **2.13.1** (exacte) | https://www.npmjs.com/package/@tauri-apps/cli — vérifié npm le 2026-12-25, publiée le 2026-12-12 |
| React | **19.3.0** (lockfile) | https://www.npmjs.com/package/react |
| TypeScript | **5.8.3** | https://www.npmjs.com/package/typescript |
| Vite | **8.3.0** | https://www.npmjs.com/package/vite |
| Tailwind CSS | **4.3.3** | https://www.npmjs.com/package/tailwindcss |
| @powersync/tauri-plugin | **0.0.6** | https://www.npmjs.com/package/@powersync/tauri-plugin — revérifié le 2026-10-04 : `latest` reste 0.0.6, aucune 0.1 publiée. Le crate Rust est monté à part. |
| @powersync/common | **2.0.0** | dépendance exacte de `@powersync/tauri-plugin` 0.0.6 (npm, 2026-09-25) |
| @tabler/icons-react | **3.48.0** | https://www.npmjs.com/package/@tabler/icons-react — vérifié npm le 2026-09-26 (icônes contour § 7.3) |
| @sqlite.org/sqlite-wasm | **3.53.4-build1** | https://www.npmjs.com/package/@sqlite.org/sqlite-wasm — vérifié npm le 2026-09-30 ; licence Apache-2.0 ; SQLite 3.53.4 avec FTS5 (le SQLite PowerSync ne compile pas FTS5). sql.js 1.14.2 ne contient pas FTS5. |
| tauri-plugin-powersync | **0.1.1** | https://crates.io/crates/tauri-plugin-powersync — vérifié le 2026-10-27 (API crates.io : `max_version` 0.1.1, publié le 2026-10-19) ; licence Apache-2.0. Consigne de l'architecte du 27/10/2026. |
| tauri-plugin-notification | **2.8.1** | https://crates.io/crates/tauri-plugin-notification/2.8.1 — vérifié le 2026-12-25 (API crates.io), publiée le 2026-11-10 ; Apache-2.0 OR MIT |
| tauri-plugin-wdio-webdriver | **2.0.0** (exacte) | https://crates.io/crates/tauri-plugin-wdio-webdriver/2.0.0 — vérifié le 2026-12-25 (API crates.io), publiée le 2026-12-19, non retirée ; MIT ; WebDriver embarqué, feature `test-webdriver` seulement. La 1.5.1 bloquait la résolution de Tauri 2.13. |
| openapi-typescript | **7.13.0** (exacte, dépendance de développement) | https://openapi-ts.dev/introduction et https://www.npmjs.com/package/openapi-typescript — vérifié le 2026-10-26 (`npm view`, dist-tag `latest` 7.13.0) ; licence MIT ; pair TypeScript ^5 (5.8.3 figé ici). Génère `apps/poste/src/api/schema.d.ts` depuis `crates/api/openapi.json` (`pnpm --filter @legal-os/poste gen:api`) ; consigne D9 de l'architecte du 24/10/2026 |
| @wdio/tauri-service | **1.4.0** | https://www.npmjs.com/package/@wdio/tauri-service — vérifié npm le 2026-10-04 ; licence MIT ; `driverProvider: embedded` |
| webdriverio | **9.30.1** | https://www.npmjs.com/package/webdriverio — version exigée par `@wdio/tauri-service` 1.4.0 |
| @tauri-apps/plugin-notification | **2.8.1** (exacte) | https://www.npmjs.com/package/@tauri-apps/plugin-notification — vérifié npm le 2026-12-25 |
| notify (crate Rust, surveillance cache documents) | **8.2.0** | https://crates.io/crates/notify/8.2.0 — vérifié le 2026-09-29 ; licence **CC0-1.0** (acceptée `deny.toml`) ; stable, pas la 9.0.0-rc |
| powersync (crate Rust) | **0.1.1** | https://crates.io/crates/powersync — vérifié le 2026-10-27 (API crates.io : `max_version` 0.1.1, publié le 2026-10-12) ; licence Apache-2.0. Annonce https://releases.powersync.com/announcements/powersync-rust-sdk. Publication crates.io, sans copie dans le dépôt (consigne de l'architecte du 27/10/2026, CI de `e95c644`). Elle épingle `powersync_core` et `powersync_sqlite_nostd` en `=0.5.3`. |
| powersync_core | **0.5.3** | https://crates.io/crates/powersync_core — version exigée par `powersync` 0.1.1 (`=0.5.3`). La 0.5.4 (2026-10-16) n'est pas sélectionnée par une publication du SDK. La copie locale qui forçait 0.5.4 est retirée. Le crash `0xC0000374` reste signalé (`docs/signalements/powersync-native-c0000374.md`). |
| SDK web `@powersync/web` | **écart** : utilisé à tort jusqu'au 2026-09-25 ; retiré (cahier § 2.1) | https://docs.powersync.com/client-sdks/reference/tauri |
| pnpm | **12.6.0** | `packageManager` racine |
| Node.js (poste dev) | **24 LTS** (24.21.0 observé sur le poste) | https://nodejs.org — CI `actions/setup-node` alignée sur **24** |
| ESLint (flat config) | **9.39.x** (lockfile) | https://www.npmjs.com/package/eslint |
| typescript-eslint | **8.46.x** (lockfile) | https://www.npmjs.com/package/typescript-eslint |

## Instance (serveur)

| Composant | Version figée | Source |
|-----------|---------------|--------|
| PowerSync Service (Open Edition) | **journeyapps/powersync-service:1.26.1** | https://hub.docker.com/r/journeyapps/powersync-service/tags — image vérifiée le 2026-09-26 (≥ 1.26.1 requis). Dernière release GitHub `v1.26.1` publiée le 2026-09-11, toujours la plus récente le 2026-10-04. **Sync Streams** `config.edition: 3` (`instance/powersync/sync-config.yaml`). Relecture du 2026-10-04 : OSV (`@powersync/service-core`) ne liste toujours qu’un avis, **GHSA-q6wc-xx4m-92fj** / CVE-2026-30870, modifié le 2026-03-23. En **1.20.0** avec édition 3, des filtres d’autorisation par sous-requête sans partitionnement des lignes étaient ignorés ; corrigé en **1.20.1**. Les parties de conditions OR de sous-requêtes Sync Streams qui ne fournissent pas de paramètre de seau étaient ignorées ; corrigé en **1.20.2** (PR #556). **1.23.3** et **1.26.1** incluent ces deux correctifs. Aucun avis postérieur. Dette mensuelle maintenue (ligne PLAN). Compactage (https://docs.powersync.com/maintenance-ops/compacting-buckets, relu le 2026-10-27) : commande `compact` de l'image, tous les seaux, toutes les heures — le stockage de cette image applique la migration `storage-version` et la documentation du stockage version 4 dit qu'un passage horaire suffit, la plupart étant rapides. La défragmentation (réécrire les lignes sources puis compacter) n'est pas dans cette tâche : elle force les postes déjà synchronisés à tout retélécharger, et n'est prévue que lorsque le nombre d'opérations dépasse largement le nombre de lignes. |
| PostgreSQL | **16.8-bookworm** | https://hub.docker.com/_/postgres |
| Caddy | **2.10.0-alpine** | https://hub.docker.com/_/caddy |
| Garage (S3) | **dxflrs/garage:v1.0.1** | https://hub.docker.com/r/dxflrs/garage |
| OpenDAL | **0.59.3** (`services-s3`) | https://crates.io/crates/opendal — vérifié le 2026-09-25 |
| quick-xml | **0.42.0** | https://crates.io/crates/quick-xml/0.42.0 — vérifié le 2026-09-29 ; licence MIT ; extraction texte docx (`word/document.xml`) |
| zip | **9.0.2** (résolu 9.0.5) | https://crates.io/crates/zip/9.0.2 — vérifié le 2026-10-20 (montée depuis 8.6.0 : RUSTSEC-2026-0367 à 0369) ; licence MIT ; archive docx (feature `deflate` seulement) |
| pdf-extract | **0.12.1** | https://crates.io/crates/pdf-extract/0.12.1 — vérifié le 2026-09-29 ; licence MIT ; couche texte PDF seulement (pas d'OCR) |
| GreenMail (IMAP/SMTP test) | **greenmail/standalone:2.1.0** | https://hub.docker.com/r/greenmail/standalone — capacités de la 2.1.0 (source `CapabilityCommand`) : LITERAL+, UIDPLUS, SORT, IDLE, MOVE. Pas de QRESYNC. |
| io-imap | **0.6.1** (version exacte, ne pas monter sans instruction de l'architecte) | https://crates.io/crates/io-imap/0.6.1 — vérifié le 2026-09-27 ; publié le 2026-09-26 ; licence MIT OR Apache-2.0 ; rust 1.88 ; Pimalaya |
| imap-codec | **2.0.0-alpha.8** (transitive d'io-imap, épinglée en dépendance directe ; ne pas monter sans instruction de l'architecte) | https://crates.io/crates/imap-codec/2.0.0-alpha.8 — vérifié le 2026-09-27 ; publié le 2026-06-03 ; licence MIT OR Apache-2.0. L'exigence d'io-imap est `^2.0.0-alpha.8`, qui accepterait la 2.0.0-alpha.9 du 2026-07-19 : le dépôt la refuse. |
| mail-parser | **0.11.9** (épinglée exacte) | https://crates.io/crates/mail-parser/0.11.9 — vérifié le 2026-09-30 ; licence Apache-2.0 OR MIT ; décodage MIME / en-têtes pour la relève de classement. |
| lettre | **0.11.26** (épinglée exacte) | https://crates.io/crates/lettre/0.11.26 — montée de 0.11.24 vérifiée le 2026-12-10 (API crates.io, non retirée) pour les avis RUSTSEC-2026-0667 à -0669 (multipart alternatif, noms d'en-tête CR/LF, injection de commande SMTP) ; 0.11.24 montée le 2026-11-20 pour RUSTSEC-2026-0560 à -0565 ; licence MIT ; SMTP de la file d'envoi (`smtp-transport`, `builder`, `hostname`) ; depuis le 2026-10-20 aussi `rustls` + `aws-lc-rs` + `webpki-roots` (STARTTLS et TLS implicite, certificats vérifiés sur les racines Mozilla, même fournisseur cryptographique que le reste du graphe, sans `ring`) et l'authentification `XOAUTH2` (docs/oauth-messagerie.md). En clair seulement pour les serveurs de test et les relais de confiance (port autre que 465 et 587 sans réglage contraire). |
| ammonia | **4.2.7** (épinglée exacte) | https://crates.io/crates/ammonia/4.2.7 — montée de 4.2.5 (retirée) vérifiée le 2026-12-25 (publiée le 2026-12-23, API crates.io, non retirée ; prise à deux jours d'âge, seule version 4.2 récente non retirée) pour l'avis RUSTSEC-2026-0716 (`<set href>` en MathML ; la configuration du dépôt n'autorise ni `math` ni `set`) ; auparavant 4.2.5 vérifiée le 2026-11-20 (publiée le 2026-11-13) pour l'avis RUSTSEC-2026-0533 (traitement erroné de SVG et MathML intégrés, XSS par mutation) ; auparavant 4.2.4 vérifiée le 2026-10-20 (montée depuis 4.2.0 : RUSTSEC-2021-0157, -0158 et RUSTSEC-2026-0373) ; licence MIT OR Apache-2.0 ; nettoyage HTML avant stockage. |
| oauth2 | **5.0.0** (épinglée exacte) | https://crates.io/crates/oauth2/5.0.0 — vérifié le 2026-09-30 ; publié le 2025-01-21 ; licence MIT OR Apache-2.0 ; RFC 6749. XOAUTH2 IMAP reste `io-imap` 0.6.1 (`Sasl::Xoauth2`). |
| url | **2.5.9** (déclarée `2.5.9` dans `crates/api/Cargo.toml` et `crates/messagerie/Cargo.toml`, `Cargo.lock` des deux workspaces) | https://crates.io/crates/url/2.5.9 — montée de 2.5.8 vérifiée le 2026-11-27 (publiée le 2026-11-20, API crates.io, non retirée) pour l'avis RUSTSEC-2026-0592 (dépassement de pile dans `Url::origin()` sur des `blob:` imbriquées, corrigé en 2.5.9) ; auparavant 2.5.8 vérifiée par `cargo info url@2.5.8` le 2026-10-22 ; licence MIT OR Apache-2.0 ; analyse des adresses d'autorisation et de redirection OAuth (bouclage local, RFC 8252) et des adresses de serveurs de messagerie. Constat du contrôleur du 22/10 : ajoutée au graphe par le commit 6baafba sans entrée dans ce fichier. |
| icalendar | **0.17.14** (épinglée exacte) | https://crates.io/crates/icalendar/0.17.14 — vérifié le 2026-10-05 (API crates.io) ; publié le 2026-09-29 ; licence MIT OR Apache-2.0 ; analyse RFC 5545 pour les invitations de J11. Dépendance de `legalos-messagerie`. |
| chrono-tz | **0.10.4** (épinglée exacte) | https://crates.io/crates/chrono-tz/0.10.4 — vérifié le 2026-10-12 (API crates.io) ; publiée le 2025-07-11, toujours la plus récente ; licence MIT OR Apache-2.0 ; base IANA **2025b** embarquée (fichier `NEWS` de la crate), sans lecture de la base du système. Sert seulement à déduire l'instant UTC d'une invitation de calendrier (`TZID` IANA, `crates/messagerie/src/invitation.rs`). **Écart à la règle « une seule bibliothèque de dates »** : `time` (domaine, API) n'embarque aucune base IANA ; `chrono` est déjà dans le graphe, imposé par `icalendar` (ses types de dates), et `chrono-tz` s'y branche. `chrono` et `chrono-tz` restent confinés à `legalos-messagerie` ; aucun de leurs types ne sort du crate. |
| chrono | **0.4.45** (épinglée exacte, dépendance directe de `legalos-messagerie` sans fonctionnalité par défaut, `std` seul) | https://crates.io/crates/chrono/0.4.45 — vérifié le 2026-10-12 ; déjà présente au lockfile (dépendance d'`icalendar` 0.17.14, même version) ; licence MIT OR Apache-2.0. |
| @tiptap/react, @tiptap/core, @tiptap/pm, @tiptap/starter-kit | **3.31.4** (épinglées exactes, poste) | https://www.npmjs.com/package/@tiptap/react — vérifié le 2026-10-05 (registre npm, `latest`) ; versions `3.31.4` des quatre paquets revérifiées le 2026-10-12 (`npm view <paquet>@3.31.4 version license`) ; licence MIT ; éditeur de rédaction (`apps/poste/src/messagerie`). Pairs imposés : `@tiptap/core` et `@tiptap/pm` **3.31.4**. `@tiptap/starter-kit` 3.31.4 embarque les extensions utilisées (document, paragraphe, texte, gras, italique, liste à puces, élément de liste, saut de ligne, citation, lien, historique), toutes en 3.31.4 : aucun paquet d'extension n'est ajouté à la main. Dépendances transitives, toutes MIT (`pnpm --filter @legal-os/poste licenses list --prod`) : extensions TipTap 3.31.4, `prosemirror-*`, `orderedmap`, `rope-sequence`, `w3c-keyname`, `linkifyjs` 4.3.3, `fast-equals` 5.4.4, `use-sync-external-store` 1.7.0, `@floating-ui/*`. |
| docxtemplater | **3.71.1** (épinglée exacte, poste) | https://www.npmjs.com/package/docxtemplater — vérifié le 2026-10-28 (`npm view docxtemplater version license`) ; licence MIT ; cœur gratuit seul, aucun module payant. Délimiteurs `{` `}` pour une insertion future `{@rawXml}`. Dépendance `@xmldom/xmldom`. |
| pizzip | **3.3.0** (épinglée exacte, poste) | https://www.npmjs.com/package/pizzip — vérifié le 2026-10-28 (`npm view pizzip version license`) ; licence MIT OR GPL-3.0, utilisée sous MIT. Lecture et écriture des fichiers docx. |
| Dovecot (second serveur IMAP de test, chemin QRESYNC) | **dovecot/dovecot:2.3.21.1** | https://hub.docker.com/r/dovecot/dovecot — `instance/imap-test/` |
| Axum | **0.8.9** | https://crates.io/crates/axum |
| sqlx | **0.8.5** | https://crates.io/crates/sqlx |
| Tokio | **1.44.2** (borne basse du manifeste ; le verrou est à **1.54.1** depuis le 24/10/2026, avis RUSTSEC-2026-0386) | https://crates.io/crates/tokio |
| utoipa | **6.0.0** | https://crates.io/crates/utoipa — vérifié le 2026-10-20 (`cargo info`) ; exigé par `utoipa-swagger-ui` 10, qui utilise `zip` 9 (avis RUSTSEC-2026-0367 à 0369 sur `zip` < 9). `cargo check` du crate API sans autre changement de code |
| utoipa-swagger-ui | **10.0.2** | https://crates.io/crates/utoipa-swagger-ui — vérifié le 2026-10-20 ; feature `axum` |
| argon2 (API et poste) | **0.6.0** | https://crates.io/crates/argon2 — licence MIT OR Apache-2.0 (`cargo info argon2@0.6.0`, 2026-12-28). Depuis le 2026-12-28, aussi dans `apps/poste/src-tauri/Cargo.toml`, à la version du workspace racine : vérificateur Argon2id du mot de passe, contrôlé hors ligne. Entrent avec elle au `Cargo.lock` du poste : `password-hash` 0.6.1, `phc` 0.6.1, `blake2` 0.11.0, `base64ct` 1.8.3, `ctutils` 0.4.9, `cmov` 0.5.4. |
| password-hash (API et poste) | **0.6.1** | https://crates.io/crates/password-hash — licence MIT OR Apache-2.0 (`cargo info password-hash@0.6.1`, 2026-12-28) ; lecture du format PHC. |
| jsonwebtoken | **11.1.0** | https://crates.io/crates/jsonwebtoken — vérifié le 2026-09-25 ; `default-features = false` ; fournisseur cryptographique **`aws_lc_rs`** depuis le 2026-10-20 (retire la crate `rsa`, RUSTSEC-2023-0071) ; PEM via feature explicite `use_pem` |
| totp-rs | **6.0.0** | https://crates.io/crates/totp-rs |
| aws-lc-rs (clé RS256 des jetons) | **1.18.1** | https://crates.io/crates/aws-lc-rs — vérifié le 2026-10-20 ; déjà dans le graphe par rustls ; génération de la clé RSA 2048 bits, lecture PKCS#8, composantes publiques du JWKS. Remplace la crate `rsa` (RUSTSEC-2023-0071, retirée) |
| keyring (trousseau poste) | **3.6.3** | https://crates.io/crates/keyring — vérifié le 2026-09-25. Pas de feature `default` : sans feature, le crate utilise le magasin factice `mock`. Features explicites **`windows-native`** (Credential Manager) et **`apple-native`** (Keychain). |
| Typst (PDF) | **0.14.0** | https://github.com/typst/typst/releases/tag/v0.14.0 — PDF/A-3b et `pdf.attach` |
| Saxon-HE | **12.5** | https://repo1.maven.org/maven2/net/sf/saxon/Saxon-HE/12.5/ |
| veraPDF greenfield | **1.28.2** | https://software.verapdf.org/releases/1.28/ |
| Schematron EN 16931 CII | **1.3.16** | https://github.com/ConnectingEurope/eInvoicing-EN16931/releases/tag/validation-1.3.16 — XSLT EUPL 1.2 |
| LLVM / libclang (bindgen `powersync_sqlite_nostd`) | **23.1.2** | https://github.com/llvm/llvm-project — installé le 2026-09-25 via winget `LLVM.LLVM`. `LIBCLANG_PATH` = répertoire de `libclang.dll` (`C:\Program Files\LLVM\bin` sur ce poste). |
| cargo-deny (audit des dépendances Rust, deux workspaces) | **0.20.2** | https://github.com/EmbarkStudios/cargo-deny/releases/tag/0.20.2 — publié le 2026-07-09, vérifié le 2026-09-27 ; configuration : https://embarkstudios.github.io/cargo-deny/ . Binaire officiel Windows installé dans `~/.cargo/bin`, empreinte SHA-256 contrôlée (`975a22143262fd27476d19ee00c7af67978426e40e1dee94eed6bbade1cf87dc`). Politique et constat : `docs/audit-dependances.md`. |
| Rust toolchain | **stable** (`rust-toolchain.toml`) — **1.98.1** observé sur le poste 2026-09-26 | https://rust-lang.org |
| Rust (image build API) | **rust:1.98.1-bookworm** (alignée sur la toolchain du dépôt) | https://hub.docker.com/_/rust |
| Images compose LEGAL OS | **legalos/api:0.1.0**, **legalos/caddy:2.10.0-alpine**, **legalos/simulateur-pa:s1-stub** (build local, pas de `latest`) | `instance/docker-compose.yml` |
| API Annuaire de l'administration (DILA / Service-public.fr) | **explore/v2.1** dataset `api-lannuaire-administration` (vérifié le 2026-12-03) | https://www.dila.gouv.fr/services/api/api-annuaire-de-l-administration-et-des-services-publics-service-public-fr/article/api-annuaire-de-l-administration-et-des-services-publics-service-public-fr — mise à jour DILA 20/09/2026 ; accès `https://api-lannuaire.service-public.fr/api/explore/v2.1/catalog/datasets/api-lannuaire-administration` ; licence ouverte v2.0 (Etalab). Identifiant fiche : champ `id` (UUID). Type local : `pivot[].type_service_local`. Types retenus (juridictions, chargés hors ligne) : `tgi` (TJ), `ti` (proximité), `tae`, `tribunal_commerce`, `cour_appel`, `prudhommes` (CPH), `ta`, `caa` ; Cour de cassation et Conseil d'État : fiches sans pivot, retenues par nom exact. Administrations synchronisées au départ (départements du cabinet) : `sie`, `tresorerie` (SGC), `urssaf`, `cpam`, `prefecture`. Ressort : `pivot[].code_insee_commune`. L'instance seule interroge l'API ; attribution DILA obligatoire. |
| API Recherche d'entreprises | **sans version** (service public, sans clé) | https://www.data.gouv.fr/dataservices/api-recherche-dentreprises — vérifié le 2026-10-30. Base `https://recherche-entreprises.api.gouv.fr`, recherche `GET /search?q=siren:{siren}&per_page=1&minimal=true&include=siege,dirigeants`. Limite annoncée : **7 appels par seconde** ; l'administration peut la baisser. Documentation : https://recherche-entreprises.api.gouv.fr/docs/ . Le poste ne l'appelle pas : `GET /contacts/recherche-siren/{siren}` sur l'instance, délai 10 s, cache 24 h. |
| Base officielle des codes postaux | **fichier du 2026-10-08** (6 328 codes, 39 193 lignes) | https://www.data.gouv.fr/datasets/base-officielle-des-codes-postaux — vérifié le 2026-10-30. Producteur La Poste, Licence Ouverte 2.0. CSV `https://data.laposte.fr/data-fair/api/v1/datasets/laposte-hexasmal/raw` (`Last-Modified` 2026-10-08). Embarqué dans le poste (`apps/poste/src/contacts/codesPostaux.json`), hors ligne. |
| Catégories juridiques | **classeur du 1er septembre 2022** (309 codes, dont 260 au niveau III) | https://www.insee.fr/fr/information/2028129 — vérifié le 2026-10-30. Insee, nomenclature du répertoire Sirene. Fichier `https://www.insee.fr/fr/statistiques/fichier/2028129/cj_septembre_2022.xls` (la date est écrite dans le classeur). Embarqué dans le poste (`apps/poste/src/contacts/formesJuridiques.json`), hors ligne. |

## Outils CI (cibles)

| Outil | Usage |
|-------|--------|
| veraPDF | PDF/A-3b factures |
| Schematron EN 16931 | XML Factur-X |
| Playwright | **1.63.0** — captures S13. https://www.npmjs.com/package/playwright — `latest` le 2026-10-04. GHSA-7mvr-c777-76hp corrigé depuis 1.55.1. Licence Apache-2.0. |
| WebdriverIO + Tauri | Fumée app construite (feature test uniquement) |
| Claude Code | **2.1.293** installé. `permissions.blockReadsOutsideWorkingDirectories` et `permissions.disableBypassPermissionsMode` : documentés (https://code.claude.com/docs/en/settings), le premier à partir de la version **2.1.257**. Effet du premier constaté le 2026-10-07 par le contrôleur. |

## Actions GitHub (à épingler dans `.github/workflows/`)

| Action | Version |
|--------|---------|
| actions/checkout | v4.2.2 |
| actions/setup-node | v4.4.0 |
| dtolnay/rust-toolchain | stable (via fichier repo) |
| pnpm/action-setup | v4.1.0 |

## Alertes de dépendances consignées

| Alerte | Dépendance | Constat | Décision |
|--------|------------|---------|----------|
| Dependabot #1, GHSA-wrw7-89jp-8q8g (moyenne) : `glib::VariantStrIter`, comportement indéfini dans `Iterator` / `DoubleEndedIterator` | `glib` 0.18.5 (`apps/poste/src-tauri/Cargo.lock`), corrigé en 0.20.0 | Absent de l'arbre Windows (`cargo tree -i glib@0.18.5 --target x86_64-pc-windows-msvc` : rien à afficher) ; présent sous Linux seulement, via `tauri` > `muda` > `gtk` (GTK3, `glib` 0.18 imposé). Le poste n'est distribué que sur Windows et macOS. Vérifié le 2026-10-14. | Aucune correction possible sans changer la version de Tauri ; alerte non exploitable sur les cibles livrées. À rouvrir à la prochaine montée de Tauri ou si une cible Linux est ajoutée. |
