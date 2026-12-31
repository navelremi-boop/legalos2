# Sync Streams PowerSync (LEGAL OS)

Document de contrat pour l’instance PowerSync (`instance/powersync/sync-config.yaml`, `config.edition: 3`) et le schéma client TypeScript (`apps/poste/src/sync/AppSchema.ts`). Les flux sont une **frontière de sécurité** (cahier § 3.1, § 3.4) : ce qui ne doit pas être sur un poste **n’y descend jamais**.

Référence produit : dossiers restreints (S5), boîtes mail nominatives et partagées (§ 3.1), mails classés soumis aux droits du dossier.

Service : `journeyapps/powersync-service:1.26.1` (voir `docs/versions.md`).

---

## 1. Contexte JWT

Chaque poste se connecte avec un jeton PowerSync court, émis par l’API après authentification (et 2FA si activée). Le JWT contient au minimum :

| Claim | Rôle |
|-------|------|
| `sub` | Identifiant utilisateur (`users.id`) — lu via `auth.user_id()` |
| `cabinet_id` | Cabinet courant — lu via `auth.parameter('cabinet_id')` |
| `poste_id` | Poste enregistré (révocation, audit) |

PowerSync évalue les flux avec ces claims. Toute requête de sync est filtrée **côté service**, pas dans l’UI.

---

## 2. Sync Streams (édition 3)

**Décision (architecte, 2026-09-26)** : migration de Sync Rules (legacy) vers **Sync Streams** (`config.edition: 3`).

Conséquences :

1. **JOIN** (max 2 tables par requête dans notre contrat), **sous-requêtes** et CTE sont supportés ([Writing Queries](https://docs.powersync.com/sync/streams/queries)).
2. Tous les flux déployés ont `auto_subscribe: true` : le poste reçoit immédiatement le sous-ensemble autorisé.
3. Les flux publics d'une table fille filtrent `visibilite = 'public'` et `cabinet_id` **sans jointure** : un seul bucket par cabinet. `journal_modifications` et `intercalaire_elements` portent ces colonnes, tenues par déclencheur.
4. Les flux restreints joignent `groupe_acces_membres` (`utilisateur_texte = auth.user_id()`). Un groupe est l'ensemble exact des utilisateurs autorisés d'un dossier ; deux dossiers au même ensemble partagent le groupe. Cela fait **un bucket par groupe**, pas par dossier ; toutes ces requêtes sont dans un seul flux, `dossiers_restreints`, sans quoi il en faudrait un par groupe et par table. La colonne `groupe_acces` des filles est tenue par la base, jamais fournie par l'API. Un groupe qui ne sert plus à aucun dossier, lien ni ligne du journal perd ses membres : il ne compte plus parmi leurs seaux.
5. **Nombre de seaux.** Des requêtes d'un même flux qui ont la même clé partagent leur seau ; deux flux n'en partagent jamais ([Bucket Count and Limits](https://docs.powersync.com/sync/streams/bucket-count), relu le 31/12/2026). Le service refuse toute la synchronisation d'un utilisateur (`PSYNC_S2305`) au-delà de 1 000 seaux ou de 1 000 résultats de paramètres, comptés avant dédoublonnage : `api.parameters.max_buckets_per_connection` et `max_parameter_query_results` de `service.yaml`, laissés à leur valeur par défaut. Un utilisateur a 47 seaux, plus deux par boîte partagée, plus un par groupe d'accès (jusqu'au 31/12/2026 : 23 par groupe, donc 41 groupes au plus).
   - L'API refuse (409) l'ajout, la restriction, le lien ou la succession qui donnerait un 501e groupe à quelqu'un ; un retrait, qui peut laisser un groupe de plus à ceux qui restent, seulement au-delà de 800.
   - Mesuré sur l'instance locale, base de 164 cabinets (`tests/recette/s5-buckets-volume.mjs --groupes …`) : ouverture en 1,3 à 3,2 s de 60 à 800 groupes, sans croissance ; retrait appliqué en moins de 0,5 s ; mémoire du service accrue de moins de 60 Mio.
6. Toute nouvelle table synchronisée : test **S5** (poste non autorisé → aucune ligne locale). Aucun flux ne crée un bucket par dossier (`JOIN dossiers` ou `JOIN dossier_acces` interdit).

Fichier déployé : `instance/powersync/sync-config.yaml`, monté via `sync_config.path` dans `instance/powersync/service.yaml`.

---

## 3. Principes communs

1. **Cabinet** : toute ligne synchronisée appartient au `cabinet_id` du JWT (`auth.parameter('cabinet_id')`).
2. **Dossiers** : un dossier **restreint** n’est répliqué que vers les utilisateurs explicitement autorisés (`dossier_acces.utilisateur_texte = auth.user_id()`). Les autres postes **n’ont pas la ligne en SQLite** (S5).
3. **Mail — comptes** (futur) : compte nominatif → uniquement le titulaire ; boîte partagée → membership ; JOIN ou sous-requête autorisés.
4. **Mail — messages classés** (futur) : filtrés comme le dossier (JOIN `dossiers` / `dossier_acces`).
5. **Écritures** : le poste enqueue via PowerSync ; l’API valide droits et cohérence avant Postgres (§ 3.4).

---

## 4. Tables miroir

| Table client | Rôle |
|--------------|------|
| `cabinets` | Flux `cabinet_global` — porte aussi `reference_modele` et `reference_remise_a_zero` (R0) ; pas les séquences ni les initiales |
| `journal_modifications` | Trois flux : `journal_cabinet` (`dossier_id` nul), `journal_publics`, `dossiers_restreints`. Une ligne qui nomme un autre dossier que le sien (lien, diligence déplacée : `autre_dossier_id`, non synchronisé) porte les droits du plus fermé des deux |
| `dossiers` | Métadonnées dossier (chemise, `reference` nullable § 3.4, flag restreint) |
| `parties` | Parties du dossier |
| `documents` / `document_versions` / `repertoires` | Métadonnées et arborescence ; `visibilite` en SELECT, auth via dossier ; documents portent `repertoire_id` et `revision` ; versions portent `texte` (extrait) et `parent_numero` |
| `temps_saisis` / `brouillons_facture` / `taux_horaires` | J8 — flux publics, et `dossiers_restreints` (+ `taux_cabinet` sans dossier) |
| `intercalaires_personnalises` / `intercalaire_elements` | Intercalaires personnalisés (§ 7.4) — flux publics / restreints |
| `contacts` | Annuaire du cabinet (SIREN, n° TVA, type de client F8) — un flux, pas un seau par dossier |
| `modeles_arborescence` / `modele_sous_chemises` | Modèles d'arborescence du cabinet (Classeur Documents) — lecture, un flux par table, filtre `cabinet_id` |
| `agenda_elements` | Audiences, rendez-vous, tâches, échéances (§ 4.2 n° 4) — flux publics / restreints |
| `invitations_agenda` | Invitation reçue par mail — un flux titulaire, sans dossier |
| `brouillons_message` | Brouillon de message (J11) — propre à son auteur : un flux, un seau par auteur, sans dossier ; écrit par le poste (file d'upload), recopié dans le dossier Brouillons du serveur IMAP par l'API ; les pièces (`brouillons_message_pieces`, binaire) ne sont jamais synchronisées, seul leur résumé `pieces_texte` l'est |
| `dossier_liens` | Dossiers liés, une ligne par sens — flux public (les deux dossiers publics) ou restreint |
| `utilisateurs` | Identité des membres (flux `utilisateurs_cabinet`), lecture seule ; remplace la table cliente `users`, jamais alimentée |
| `factures` | Flux `factures_publics` et `dossiers_restreints` : `id`, `cabinet_id`, `dossier_id`, `contact_id`, `facture_origine_id` (facture qu'un avoir corrige), `numero` (texte), `montant_ht_centimes`, `montant_ttc_centimes` (positifs aussi sur un avoir), `provisions_imputees_centimes` (provisions réglées, déduites du reste dû), `type` (`facture` ou `avoir`), `statut`, `objet`, `date_emission` et `date_echeance` (texte AAAA-MM-JJ, nuls sur un brouillon ; posés par le serveur à la validation), `statut_pa` (null : aucun dépôt demandé ; `a_deposer` ; `deposee` : reçue, sans avis ; `acceptee` ; `rejetee`), `statut_pa_motif` (motif du rejet), `statut_pa_le` (instant en texte ; nul pour un dépôt d'avant son enregistrement) |
| `facture_encaissements` | Flux `encaissements_publics` et `dossiers_restreints` : `id`, `facture_id`, `montant_centimes`, `transmission` (null : rien à transmettre ; `a_transmettre` ; `transmis` ; `refuse`), `transmission_motif` (motif du refus). La date du règlement et sa part de débours restent sur le serveur tant qu'aucun écran ne les montre |
| `identite_cabinet` | Flux `identite_cabinet_cabinet` : `id` (= `cabinet_id`), `cabinet_id`, `denomination`, `complete` (entier 0/1), `revision` — rien d'autre ; lecture seule |
| `postes` | (schéma client ; flux à ajouter si réplication) |

---

## 5. Flux déployés

Tous : `auto_subscribe: true`. Colonnes explicites (pas de `SELECT *` sur les tables métier), `cree_le::text` pour les timestamps.

| Flux | Filtre |
|------|--------|
| `cabinet_global` | `cabinets` seulement (dont `reference_modele`, `reference_remise_a_zero`) — plus de journal |
| `journal_cabinet` | `journal_modifications` où `dossier_id IS NULL` et cabinet du jeton |
| `journal_publics` | `journal_modifications` où `visibilite = 'public'`, `dossier_id` non nul, cabinet du jeton — sans jointure |
| `dossiers_publics` | `dossiers` où `visibilite = 'public'` et `cabinet_id` du JWT — SELECT inclut `reference`, `responsable_id`, `type_dossier`, `etape` |
| `dossiers_restreints` | tout ce qu'un dossier restreint envoie à ses membres : une requête par table (22), chacune JOIN `groupe_acces_membres` où `utilisateur_texte = auth.user_id()`, donc **un seau par groupe pour toutes les tables ensemble** — sans filtre sur la `visibilite` fille. Tables : `dossiers`, `journal_modifications`, `parties`, `repertoires`, `documents`, `document_versions`, `temps_saisis`, `diligences`, `conventions_honoraires`, `brouillons_facture`, `taux_horaires`, `intercalaires_personnalises`, `intercalaire_elements`, `dossier_instances`, `factures`, `facture_encaissements`, `envois_plateforme`, `dossier_intervenants`, `dossier_liens`, `agenda_elements`, `messages`, et `suggestions_restreintes`. Absent du poste d'un collaborateur hors accès (fiche contact : ni dossier, ni facture, ni mail) |
| — `dossier_liens` | `groupe_acces` est celui du seul dossier fermé, ou l'intersection des deux ensembles quand les deux le sont |
| — `suggestions_restreintes` | dossier restreint suggéré pour un message de la boîte de classement : `id` (celui du message) et `dossier_id`, par `messages.suggestion_groupe` ; tirée de `messages` par un alias entre guillemets. Jamais pour une boîte nominative ou partagée |
| `parties_publics` | `parties` où `visibilite = 'public'` et cabinet du jeton — pas de JOIN `dossiers` (un bucket par dossier, PSYNC_S2305) |
| `documents_publics` | `documents` où `visibilite = 'public'` et cabinet du jeton — SELECT inclut `repertoire_id`, `revision` |
| `document_versions_publics` | `document_versions` où `visibilite = 'public'` et cabinet du jeton — SELECT inclut `texte`, `parent_numero` |
| `repertoires_publics` | `repertoires` où `visibilite = 'public'` et cabinet du jeton |
| `temps_publics` / `brouillons_publics` / `taux_publics` | visibilité publique copiée et cabinet du jeton (`taux_publics` : `dossier_id` non nul) |
| `types_diligence_cabinet` | types de diligence du cabinet, archivés compris (`actif` à 0) : une diligence garde le sien ; un seau par cabinet, sans jointure. `utilise` et `archive_le` restent sur le serveur, rendus par `PATCH /types-diligence/{id}` |
| `diligences_publics` | visibilité publique copiée et cabinet du jeton, sans jointure |
| `taux_cabinet` | `taux_horaires` où `dossier_id IS NULL` et `cabinet_id` du JWT |
| `intercalaires_publics` | visibilité publique copiée et cabinet du jeton |
| `intercalaire_elements_publics` | `intercalaire_elements` où `visibilite = 'public'` et `cabinet_id` de la fille — sans jointure |
| `contacts_cabinet` | annuaire du cabinet, y compris un contact né d'un dossier restreint (nom et SIREN visibles de tous, sans lien vers le dossier) et les organismes du référentiel DILA (`nature_annuaire`, champs publics). L'historique (intervenants → dossiers) passe par `intervenants_publics` / `dossiers_restreints` |
| `modeles_arborescence_cabinet` / `modele_sous_chemises_cabinet` | modèles d'arborescence du cabinet — lecture, filtre `cabinet_id`, sans jointure |
| `contact_chambres_cabinet` / `contact_services_cabinet` | couche cabinet des juridictions et administrations (jamais écrasée par le référentiel) |
| `contact_noms_historiques_cabinet` | anciens noms publics après renommage du référentiel |
| `cabinet_referentiel_prefs` | types d'administration et départements synchronisés |
| `dossier_instances_publics` | instances d'un dossier ouvert, sans jointure |
| `factures_publics` / `encaissements_publics` | factures et encaissements où `visibilite = 'public'` et cabinet du jeton — sans jointure |
| `envois_plateforme_publics` | dépôts PA (`cle_idempotence` comme `id`, `facture_id`, `identifiant_pa`) avec visibilité copiée de la facture ; l'état d'une facture se lit dans `factures.statut_pa`. La file `file_plateforme` (tentatives, bail, erreurs) ne se synchronise jamais |
| `contact_notes_cabinet` | notes de fiche, un seau par cabinet, sans jointure ; colonnes `auteur_id` (posé par le serveur depuis le jeton, jamais par le poste) et `modifie_le`. Pas de libellé d'auteur : le poste le compose depuis l'identité du membre (`utilisateurs_cabinet`). Écrites par le poste (`POST /contacts/{id}/notes`, `PATCH /contact-notes/{id}`) |
| `utilisateurs_cabinet` | identité des membres du cabinet, un seau par cabinet, sans jointure : `id`, `cabinet_id`, `email`, `civilite`, `prenom`, `nom`, `qualite`, `barreau`, `toque`, `initiales`, `actif` (entier 0/1 ; 0 pour un invité comme pour un désactivé), `revision`. Jamais de secret (mot de passe haché, secret TOTP, codes de secours, code d'activation, jeton) ni le rôle, ni la fin des sessions ; `tests/recette/s5-sync-streams.mjs` le vérifie avec des essais négatifs. Lecture seule côté poste : l'identité s'écrit en ligne par l'API (`PATCH /moi/profil`, `PATCH /utilisateurs/{id}/profil`), pas par la file d'envoi |
| `identite_cabinet_cabinet` | identité du cabinet pour la facturation, un seau par cabinet, sans jointure : `id` (alias de `cabinet_id`), `cabinet_id`, `denomination`, `complete` (entier 0/1, tenu par un déclencheur : la réplication logique de PostgreSQL 16 ne publie pas les colonnes générées), `revision`. Ni IBAN, ni BIC, ni SIREN, ni n° de TVA, ni adresse, ni conditions de paiement : ils restent sur le serveur et se lisent en ligne (`GET /cabinet/identite`). `tests/recette/s5-sync-streams.mjs` le vérifie avec des essais négatifs. Lecture seule côté poste : l'identité s'écrit en ligne par l'API (`PATCH /cabinet/identite`, administrateur), pas par la file d'envoi. `facture_mentions` (copies figées du vendeur et de l'acheteur, IBAN compris) ne se synchronise jamais |
| `intervenants_publics` | intervenants d'un dossier ouvert, sans jointure |
| `dossier_liens_publics` | `dossier_liens` où `visibilite = 'public'` (les deux dossiers) et cabinet du jeton |
| `agenda_publics` | `agenda_elements` où `visibilite = 'public'` et cabinet du jeton. Les paramètres d'un délai calculé (`type_delai_calcul`, `regime_distance_calcul`, `siege_calcul`, `departement_siege_calcul`, `lieu_partie_calcul`, `departement_partie_calcul`, `role_partie_calcul`, `date_expedition_calcul`, `date_remise_calcul`) descendent tels quels, ici comme dans `dossiers_restreints` ; tous nuls : non enregistrés, et le poste ne suppose rien |
| `messages_publics` | `messages` classés (`dossier_id` non nul) où `visibilite = 'public'` et cabinet du jeton — sans jointure ; `texte_brut` copié |
| `messages_a_classer` | boîte de classement (`dossier_id` nul, `titulaire_id` nul), un bucket par cabinet. Comme les autres requêtes sur `messages`, il envoie `suggestion_dossier_id` vide et l'état `a_classer` quand le dossier suggéré est restreint, même à un membre, qui retrouve la suggestion par `suggestions_restreintes` : une ligne doit être la même dans tous les seaux d'un poste |
| `messages_nominatifs` | messages du titulaire (`titulaire_id = auth.user_id()`), sans secret — un bucket par titulaire, pas par dossier |
| `comptes_nominatifs` | `comptes_mail` nominatif du titulaire (`titulaire_id = auth.user_id()`), sans `secret_ref` ni `etat_connexion` — un bucket par titulaire, pas par dossier. L'état de connexion, la dernière relève, la progression d'indexation et les compteurs se lisent par `GET /messagerie/sante`, pas par la synchronisation |
| `invitations_titulaire` | `invitations_agenda` du titulaire (`titulaire_id = auth.user_id()`) — un bucket par titulaire, pas par dossier ; absente chez un autre collaborateur |
| `brouillons_titulaire` | `brouillons_message` de l'auteur (`auteur_id = auth.user_id()`) et du cabinet du jeton, sans jointure — un bucket par auteur, pas par dossier. Colonnes utiles au poste seulement : ni `imap_etat`, ni `imap_maj_le`, ni `expediteur`, jamais de contenu binaire. Un brouillon supprimé ou envoyé (`imap_etat = 'a_retirer'`, colonne filtrée et non envoyée) quitte le flux aussitôt, même si sa copie IMAP reste à retirer |

**Date d'en-tête des messages (J11, critère (ii)) :** les cinq flux `messages_*` envoient `date_entete` (instant UTC en texte, ou vide) en plus de `cree_le`, qui reste la date d'arrivée. `date_entete` vient de l'en-tête `Date:` lu par le serveur (relève de classement et moteur de boîtes) ; elle est vide quand l'en-tête est absent ou illisible, antérieure au 1er janvier 1990, ou postérieure de plus d'un jour à l'instant de la relève (bornes de `legalos_messagerie::date_entete`). Les messages reçus avant la migration 044 restent vides : le poste affiche et trie alors sur `cree_le`. Aucune donnée de plus que ce que le message portait déjà ; aucun changement de droits.

**Invariant S5 (brouillons) :** un collaborateur ne reçoit jamais le brouillon d'un autre ; le flux `brouillons_titulaire` filtre sur `auteur_id = auth.user_id()`, `tests/recette/s5-sync-streams.mjs` le vérifie avec un essai négatif par dérive (filtre d'auteur retiré ou remplacé, jointure, colonne interne ou binaire exposée, brouillon retiré encore synchronisé, cabinet absent) et `tests/recette/j11-redaction-api.mjs` vérifie côté API qu'un autre collaborateur obtient 404.

**Changement de droits (migration 094).** `PUT` et `DELETE /dossiers/{id}/membres/{utilisateur_id}`, `POST /dossiers/{id}/restreindre` et `/rouvrir` changent la visibilité ou le groupe du dossier ; les déclencheurs recopient l'un et l'autre sur toutes les lignes filles dans la même transaction. Le poste ajouté reçoit tout, le poste retiré perd tout à sa prochaine connexion à la synchronisation ; hors ligne ou éteint, il garde ses copies jusque-là. Ce qui n'est pas une ligne synchronisée part avec elles :

| Sur le poste d'un membre retiré | Devenir |
|---|---|
| Lignes synchronisées, tables internes de PowerSync comprises | retirées par la synchronisation ; octets écrasés (`PRAGMA secure_delete`), journal de SQLite vidé dès qu'un dossier quitte la base |
| Fichiers du cache des documents, annexes et modifications non envoyées comprises | supprimés dès que l'API répond 404 (son propre corps d'erreur, pas celui d'un mandataire) pour le document **et** pour son dossier ; un fichier tenu par un autre programme l'est à la réception suivante. Une modification perdue est annoncée et consignée dans `refus_sync` |
| Document que l'instance ne connaît plus alors que son dossier est ouvert (instance restaurée d'une sauvegarde) | gardé, annoncé une fois et consigné dans `refus_sync` ; de même si le poste n'a jamais su de quel dossier il est |
| Écritures en file | envoyées d'abord, refusées (404), consignées dans `refus_sync` sans contenu, jamais appliquées |
| Recherche des mails et des documents | lue dans la base à chaque recherche ; l'index n'existe qu'en mémoire |
| Onglet du dossier | fermé, avec une annonce |
| Brouillons de message, messages de sa boîte nominative | gardés : ils sont à lui, avec l'identifiant du dossier où il les a rattachés |
| Fichier importé et jamais reçu par l'instance, chronomètre, temps saisi pas encore envoyé | gardés : l'instance n'en a rien ; leur envoi est refusé |

Preuve : `tests/recette/serveur-dossiers-restreints.mjs` (poste allumé, hors ligne, éteint au moment du retrait).

**Invariant S5 :** pour un collaborateur non listé dans `dossier_acces`, aucune ligne du dossier restreint ni de ses enfants (`parties`, `repertoires`, `documents`, `document_versions`, `temps_saisis`, `brouillons_facture`, `taux_horaires`, `intercalaires_personnalises`, `intercalaire_elements`, `dossier_liens`, `dossier_intervenants`, `factures`, `facture_encaissements`, `messages` classés ancrés sur ce dossier) dans la SQLite locale. L'annuaire `contacts` est celui du cabinet : il n'est pas un enfant de dossier. Preuve SQLite (fichier `legalos-powersync-*.db` du poste Tauri) : `tests/recette/j5-poste-tauri.mjs` ; couverture par flux : `tests/recette/s5-sqlite-par-flux.mjs` ; contrôle statique des flux : `tests/recette/s5-sync-streams.mjs` ; filtre Postgres fiche contact : `cargo test -p legalos-api --test annuaire_droits`. Filtre JOIN Postgres (sans SQLite) : `tests/recette/s9-s5-temps.mjs`.

---

## 6. Évolution et tests

- Toute modification de ce fichier ou de `sync-config.yaml` exige un test d’intégration **S5** pour **chaque nouvelle table / flux**.
- Contrôle statique des flux : `node tests/recette/s5-sync-streams.mjs`.
- Couverture des preuves SQLite par famille de flux : `node tests/recette/s5-sqlite-par-flux.mjs`.
- Preuve SQLite bout-en-bout (poste Tauri collaborateur hors `dossier_acces`) : `node tests/recette/j5-poste-tauri.mjs`.
- Le schéma client TypeScript reste la source des vues SQLite côté poste ; un test compare colonnes et tables avec les migrations Postgres.

---

## 7. Décisions

| Sujet | Décision |
|-------|----------|
| Modèle sync | Sync Streams édition 3 (`sync-config.yaml`) |
| Sync Rules | Abandonnées ; fichier `sync-rules.yaml` retiré |
| JOIN | Autorisés (contrat : ≤ 2 tables par requête de flux) |
| Auth restreinte | `dossier_acces.utilisateur_texte = auth.user_id()` |
| Copie `visibilite` enfants | Conservée en base / SELECT ; non utilisée pour filtrer les flux restreints |
| Mail | Publics sans jointure, restreints par groupe, nominatif par titulaire ; pas de seau par dossier |
