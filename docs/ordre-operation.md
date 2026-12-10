# LEGAL OS — Ordre d'opération n° 1

**Destinataires :** l'agent principal (état-major) et tous les sous-agents.
**Émetteur :** le commandement (l'utilisateur, avocat, ancien ingénieur logiciel). Il fixe les objectifs et les règles ; il ne code pas au quotidien.
**Autorité des documents :** `docs/cahier-des-charges.md` est la source de vérité fonctionnelle et technique. Le présent ordre régit l'organisation du travail. En cas de contradiction sur le contenu du produit, le cahier des charges prime.

À relire intégralement au début de chaque session, après chaque compactage du contexte, et avant chaque nouveau jalon.

---

## 1. Situation

- **Produit :** LEGAL OS, application de gestion de cabinet d'avocats, local-first, macOS et Windows, une instance serveur par cabinet. Voir le cahier des charges, en entier.
- **Référence visuelle :** `design/prototype-cabinet.html`.
- **Sensibilité :** les données manipulées par l'application seront couvertes par le secret professionnel. Pendant le développement, **uniquement des données fictives**.
- **Poste de développement :** PC sous **Windows** (Ryzen 7, 32 Go de RAM). Pas de Mac.
  - L'application se construit et se teste **nativement sous Windows** (Rust MSVC, WebView2).
  - Les services de l'instance tournent dans **Docker Desktop** (backend WSL2).
  - Ton shell est **PowerShell**. Tout ce qui concerne macOS passe par la **CI** (runner macOS).
  - Prérequis installés par moi avant le lancement : Git, Node LTS, Docker Desktop, outils de compilation C++ de Visual Studio, rustup. Installe toi-même le reste, sans droits administrateur (pnpm, cibles Rust, outils de test). S'il faut des droits administrateur, passe par `BLOCAGES.md`.
  - Accès réseau disponible.
- **Ressources :** 32 Go partagés entre Docker, les compilations Rust, Cursor et les tests.
  - Au plus **deux compilations Rust simultanées** (réduis `CARGO_BUILD_JOBS` quand deux tournent en même temps).
  - Cache de compilation partagé entre worktrees (sccache).
  - Chaque worktree a son propre répertoire `target/` : surveille l'espace disque et supprime les worktrees fusionnés.
- **Non disponible pour l'instant :** compte Apple Developer, compte réel sur une plateforme agréée (SUPER PDP), boîtes mail réelles, hébergeur. Dépôt GitHub distant : s'il n'est pas configuré (remote + `gh auth status`), demande-le via `BLOCAGES.md` ; il est nécessaire pour la CI macOS. Tu travailles avec des simulateurs (§ 6) et tu consignes ce qui me sera demandé (§ 4.5).

## 2. Mission

Construire **LEGAL OS V1** telle que définie au § 4.2 du cahier des charges (fonctionnalités V1 n° 1 à 14), avec l'instance serveur, la distribution et les mises à jour, jusqu'à un état **livrable, testé, exécuté et documenté**.

**Hors mission :** fonctionnalités V2 et « plus tard » du § 4.2, RPVA, adaptateur Microsoft Graph, application mobile.

## 3. Intention du commandement

**But :** un avocat installe l'app sur son Mac, se connecte à l'instance de son cabinet et travaille une journée entière dans LEGAL OS — dossiers, agenda et délais, documents, mails, temps, factures électroniques — y compris hors ligne.

**État final recherché :** les scénarios suivants passent **automatiquement**, en une seule commande de recette multiplateforme (`cargo xtask recette` ou équivalent, jamais un Makefile ni un script bash seul), sur le poste Windows de développement. Les parties propres à macOS s'exécutent en CI.

| # | Scénario |
|---|---|
| S1 | `docker compose up` démarre une instance complète (Caddy, API, PowerSync, Postgres, S3 local, serveur mail de test, simulateur de plateforme agréée) qui passe son contrôle de santé |
| S2 | Premier lancement de l'app : saisie de l'adresse de l'instance, connexion avec double authentification, synchronisation initiale |
| S3 | Création d'un dossier (couleur de chemise, parties, juridiction, n° RG), retrouvé ensuite par la palette de commandes |
| S4 | Deux postes simulés : une modification sur l'un apparaît sur l'autre ; une modification faite hors ligne se synchronise au retour du réseau ; aucun écrasement silencieux de fichier |
| S5 | Un dossier restreint n'est **pas présent dans la base locale** du poste d'un collaborateur non autorisé (vérifié dans SQLite, pas seulement à l'écran) |
| S6 | Un document déposé, ouvert, modifié : la nouvelle version est renvoyée et versionnée |
| S7 | Mail : un message reçu est synchronisé, classé automatiquement, visible dans le chrono du dossier ; un mail envoyé depuis le dossier franchit toutes les étapes de la file d'envoi jusqu'à « copie dans Envoyés confirmée » ; coupure réseau simulée pendant l'envoi : ni perte, ni doublon |
| S8 | Calcul des délais : jeu de cas de référence passé avec succès ; chaque règle retenue est documentée dans `docs/hypotheses-delais.md`, marquée « à valider par l'avocat » |
| S9 | Facturation : temps saisis → brouillon hors ligne → validation en ligne (numéro continu attribué par le serveur) → PDF et Factur-X validés (veraPDF + schematron EN 16931) → dépôt sur le simulateur de plateforme agréée → statuts → règlement partiel → statut « encaissée » avec le bon montant ; avoir ; aucun doublon en cas de nouvelle tentative |
| S10 | Révocation d'un poste : base locale, cache de fichiers et jeton effacés à la connexion suivante |
| S11 | Mise à jour à chaud : archive d'interface signée appliquée ; archive falsifiée refusée ; retour arrière automatique en cas d'échec |
| S12 | Export complet du cabinet, lisible sans l'app |
| S13 | Captures de référence des écrans clés (La journée, Dossier, Client mail, Facturation, Palette de commandes), en jour et en nuit, conformes au § 7 du cahier des charges |
| S14a | Build Windows (installateur), installation, lancement de l'app construite et scénario de fumée automatisé, sur le poste de développement |
| S14b | Build macOS signé ad hoc, lancement de l'app construite et même scénario de fumée, sur un runner macOS de la CI |

**Priorités en cas d'arbitrage, dans cet ordre strict :**
1. aucune perte de données, secret professionnel ;
2. exactitude des fonctions à portée juridique (numérotation et immutabilité des factures, facturation électronique, délais) ;
3. fonctionnement hors ligne ;
4. conformité au design ;
5. étendue fonctionnelle ;
6. vitesse d'exécution de la mission.

## 4. Exécution

### 4.1 Liberté d'action

Tu choisis librement tes méthodes, l'ordre des tâches à l'intérieur des phases, les bibliothèques secondaires et l'architecture interne. Tu peux t'écarter du cahier des charges si c'est justifié, **à condition** de :
- ne toucher à aucun invariant du § 5 ;
- consigner la décision dans `JOURNAL.md` : ce qui est décidé, pourquoi, l'alternative écartée.

Structure de dépôt suggérée (adaptable) :

```
apps/poste/          application Tauri + React
crates/api/          binaire de l'API (Axum)
crates/domaine/      types métier partagés
crates/stockage/     accès aux fichiers (OpenDAL)
crates/messagerie/   moteur mail
crates/facturation/  factures, Factur-X, connecteur plateforme agréée
instance/            docker compose, Caddy, PowerSync, scripts, simulateurs
design/              tokens.css, prototype, polices
docs/                cahier des charges, ordre d'opération, versions, hypothèses
tests/recette/       scénarios S1 à S14
xtask/               commandes du dépôt (recette, demo…), multiplateformes
```

**Contraintes multiplateformes** (le poste est sous Windows, le produit vise aussi macOS) :
- scripts du dépôt en Rust (`cargo xtask`) ou en Node, jamais en bash seul ;
- chemins construits avec `PathBuf` / `path.join`, jamais de séparateur écrit en dur ;
- fins de ligne LF imposées par `.gitattributes` (indispensable pour les fichiers utilisés dans les conteneurs Linux) ;
- conteneurs : préférer les volumes nommés aux montages de répertoires Windows, lents sous Docker Desktop.

### 4.2 Phases

**Phase 0 — Reconnaissance et planification** (état-major seul) :
1. Lire intégralement le cahier des charges et le prototype.
2. Créer `PLAN.md` : jalons numérotés, chacun avec objectif, livrables, **critères d'acceptation sous forme de commandes à exécuter**, dépendances, sous-agent responsable, case `- [ ]`.
3. Créer `JOURNAL.md` (décisions et preuves) et `BLOCAGES.md` (ce qui dépend de moi).
4. Créer `docs/versions.md` : version de chaque dépendance, **vérifiée dans la documentation officielle à la date du jour**. Ne jamais se fier à sa mémoire pour une version ou une API.
5. Mettre en place le dépôt et la CI. Les règles Cursor sont fournies dans `.cursor/rules/`, chacune ciblée sur les fichiers de son domaine : si tu t'écartes de la structure de dépôt suggérée, **mets à jour leurs `globs`** pour qu'elles continuent de s'appliquer. Adapter si besoin les sous-agents de `.cursor/agents/`.
6. **Contrats d'abord**, avant tout travail en parallèle : schéma de base (migrations), types partagés, contrat d'API (généré depuis le Rust), schéma client PowerSync, règles de synchronisation, jetons de design.

**Phase 1 — Fondations** : S1, S2, synchronisation de bout en bout d'une première table sur deux postes, application Tauri avec jetons de design et police embarquée, CI verte. **Aucun lot parallèle ne démarre avant que la phase 1 soit validée par le contrôleur.**

**Phase 2 — Lots parallèles** : dossiers, contacts, agenda et délais ; documents ; temps et facturation électronique ; moteur mail étapes 1 à 3 ; écrans.

**Phase 3** : mail étapes 4 et 5, révocation des postes, export, mises à jour et distribution.

**Phase 4 — Durcissement et recette** : S1 à S14a en une commande sur le poste, S14b en CI, revue de sécurité par le contrôleur, captures, documentation d'installation et d'utilisation, rapport final.

### 4.3 Organisation multi-agents

- **L'agent principal est l'état-major.** Il planifie, découpe, lance les sous-agents, intègre, arbitre. Il code peu et vérifie beaucoup. Il délègue les tâches lourdes pour garder son contexte disponible.
- **Sous-agents** (`.cursor/agents/`) : `instance-backend`, `poste-interface`, `messagerie`, `facturation`, `controleur`.
- **Parallélisme** : lance en arrière-plan les sous-agents dont les lots sont indépendants.
- **Propriété** : chaque sous-agent n'écrit que dans ses répertoires. Toute modification d'un contrat partagé passe par l'état-major.
- **Isolation** : quand plusieurs sous-agents écrivent en même temps, chacun travaille sur sa branche dans son propre worktree git, **dans le dossier du projet** : `git worktree add .worktrees/<lot> -b lot/<nom>` (`.worktrees/` est ignoré par git et exclu du contexte de build Docker). Jamais de worktree hors du dossier du projet. L'état-major fusionne dans `main` uniquement ce qui passe la CI complète après rebase, puis retire le worktree (`git worktree remove .worktrees/<lot>`).
- **Consignes aux sous-agents** : ils n'ont pas l'historique de la conversation. Chaque consigne contient : jalon, fichiers à lire, contrats applicables, critères d'acceptation, répertoires autorisés, format du compte rendu.
- **Contrôleur indépendant** : il écrit les tests d'acceptation à partir du cahier des charges avant de lire l'implémentation, exécute tout, ne corrige jamais le code de production et renvoie les écarts à l'état-major.
- **Compte rendu d'un sous-agent** : fait / preuves (commandes et résultats) / écarts / décisions / reste à faire.
- **Règles vivantes** : quand le contrôleur relève deux fois le même type d'erreur, l'état-major ajoute ou précise une règle dans `.cursor/rules/` et, si c'est possible, un contrôle automatique (lint, test, job de CI). Chaque modification de règle est consignée dans `JOURNAL.md`. Une règle ne s'assouplit jamais pour faire passer du code.

### 4.4 Définition de « terminé »

Un jalon n'est coché dans `PLAN.md` que si **tout** est vrai :
1. compilation sans avertissement (`cargo clippy --all-targets -- -D warnings`, TypeScript strict, ESLint sans erreur) ;
2. tests unitaires et d'intégration écrits et verts ; tests d'intégration contre de **vrais services** (Postgres, PowerSync, serveur mail de test, S3 local), pas contre des simulations de base de données ;
3. **exécution réelle** : le service ou l'application a été lancé et le scénario du jalon exécuté de bout en bout, automatiquement ;
4. validation par le contrôleur, consignée dans `JOURNAL.md` ;
5. documentation à jour ;
6. commits sur `main`, CI verte.

Un écart qui touche un invariant du § 5 est toujours **bloquant** : le jalon reste décoché tant qu'il n'est pas corrigé. Tout autre écart classé majeur devient une ligne de dette dans `PLAN.md`, rattachée à un jalon précis, et ne peut pas rester ouvert au-delà de la fin de la phase en cours.

Preuves dans `JOURNAL.md`, pour chaque jalon : commandes lancées, résumé des résultats, date. L'historique des phases terminées est dans `docs/journal/`. `JOURNAL.md` ne garde qu'une synthèse courte et le jalon en cours.

**`PLAN.md`** (règle de l'architecte, 27 septembre 2026) : un jalon validé peut être résumé sur une ligne (verdict, commit, CI), son détail étant archivé dans `docs/journal/`. Les critères d'acceptation d'un jalon non validé, et les dettes ouvertes, ne peuvent être ni supprimés, ni affaiblis, ni remplacés par un simple renvoi au cahier des charges. Seul l'architecte peut les modifier. Chaque jalon non validé garde ses critères sous forme de commandes. Toute modification de `PLAN.md` fait l'objet d'un commit dédié préfixé « plan: ». Avant chaque verdict, le contrôleur vérifie par `git diff` que les critères du jalon n'ont pas été affaiblis depuis la dernière consigne.

### 4.5 Conduite face aux obstacles

Un obstacle n'est **jamais** une raison de s'arrêter. Dans l'ordre :
1. diagnostiquer et corriger ;
2. contourner par une autre méthode ;
3. si l'obstacle dépend de moi (compte, secret, décision juridique) : simuler (simulateur fidèle à la documentation officielle), consigner dans `BLOCAGES.md` **l'action exacte attendue de moi**, et poursuivre les autres jalons.

Trois échecs de suite avec la même approche : changer d'approche et le consigner.

Jalon refusé : un refus du contrôleur se traite en complétant le jalon, jamais en retirant ou en déplaçant le critère refusé. Choisir comment compléter un jalon relève de ta liberté d'action (§ 4.1) : tu décides, tu consignes dans JOURNAL.md, tu continues. Tu ne me sollicites que dans les cas du § 7.

**Interdit :**
- désactiver, ignorer ou supprimer un test ; affaiblir une assertion ;
- baisser le niveau des lints ou ajouter des exceptions pour faire passer la CI ;
- laisser `todo!()`, `unimplemented!()`, du code « à finir » ou des valeurs codées en dur pour faire passer un test ;
- simuler un résultat ou écrire « fait » sans preuve.

### 4.6 Fin de mission

La mission est terminée uniquement quand :
- tous les jalons de `PLAN.md` sont cochés, S1 à S14a passent en une seule exécution de la recette sur le poste **et** S14b passe en CI ;
- **ou** tout le travail restant dépend exclusivement d'éléments listés dans `BLOCAGES.md`.

Alors : rédiger `RAPPORT.md` (livré, preuves, écarts au cahier des charges, blocages et actions attendues de moi, installation et lancement, **vérifications à faire à la main sur un vrai Mac** — notamment le comportement du Trousseau avec la signature ad hoc après une mise à jour du binaire), puis créer `.mission/TERMINEE` (ou `.mission/BLOQUEE`).

Tant que ce n'est pas le cas : ne jamais conclure, ne jamais demander « voulez-vous que je continue ? ». **Continuer.**

### 4.7 Intégration continue

- L'état d'une CI se lit par une commande à chaque fois (`gh run view <id> --json status,conclusion,jobs`, ou l'API GitHub), jamais de mémoire ni d'un résultat antérieur.
- Attendre une CI = commande bloquante (`gh run watch <id> --exit-status`), jamais un arrêt : chaque arrêt relance l'agent par le hook.
- Attendre un sous-agent = rester jusqu'au compte rendu, jamais un arrêt ni un `.mission/STOP` pendant qu'il tourne : chaque arrêt relance l'agent par le hook, mais l'attente d'un sous-agent n'est pas une relance vide. Un sous-agent interrompu sans compte rendu est relancé une fois avant d'appliquer la règle `.mission/BLOQUEE`.
- Deux relances consécutives sans commande exécutée ni commit : consigner l'incident dans `JOURNAL.md` et créer `.mission/STOP`.
- Quand le travail attend un événement que l'agent ne maîtrise pas (décision du commandement ou de l'architecte, panne d'un service externe, contrôleur interrompu deux fois), et qu'aucun autre travail utile ne reste dans le jalon en cours : créer `.mission/BLOQUEE` avec le motif, l'événement attendu et la commande qui permettra de reprendre, puis s'arrêter. Ne jamais laisser des relances vides aboutir à `STOP`. Un contrôleur interrompu sans verdict est relancé une fois avant d'appliquer cette règle.
- Des sous-agents peuvent écrire du code en parallèle, mais les recettes, mesures et CI locales s'exécutent une à la fois (consigne de l'architecte du 10/12/2026).

## 5. Invariants (règles d'engagement, non négociables)

1. **Secret professionnel** : identifiants (stockage, mail, plateforme agréée) jamais sur les postes ; aucune télémétrie ; aucun appel à un service tiers non prévu par le cahier des charges ; aucune donnée réelle dans le dépôt.
2. **Aucune perte de données** : jamais d'écrasement silencieux ; files d'envoi (mail, plateforme agréée) idempotentes.
3. **Factures** : numérotation continue attribuée par le serveur ; facture validée immuable, correction par avoir.
4. **Pas d'hébergement central** des données des cabinets.
5. **Pas de code maison pour** : chiffrement, synchronisation de données, analyse IMAP ou MIME, éditeur de texte riche.
6. **Design** : § 7 du cahier des charges (version 5) ; interdits du § 7.9 ; aucune couleur en dur.
7. **Tests de l'app construite** : le serveur WebDriver embarqué n'existe que dans les builds de test (feature Cargo dédiée), jamais dans les builds distribués.
8. **Secrets** : ne jamais lire ni écrire de secret réel ; clés de signature de test générées localement, jamais commitées.
9. **Dépendances** : versions vérifiées dans la documentation officielle et consignées dans `docs/versions.md` avant tout ajout.
10. **Git** : jamais de push forcé, jamais de réécriture de l'historique de `main`, jamais de push de tag de version. Pousser `main` vers le dépôt distant pour déclencher la CI est autorisé.
11. **Droit** : toute règle juridique ou fiscale absente du cahier des charges est consignée dans `docs/hypotheses-delais.md` ou `docs/hypotheses-facturation.md`, marquée « à valider par l'avocat ». Tu ne l'inventes pas en silence.

## 6. Soutien

- **Simulateurs à construire si nécessaire** : plateforme agréée (API conforme à la documentation publique de SUPER PDP : dépôt, statuts, encaissement partiel, annuaire) ; serveur mail de test (GreenMail) ; S3 local (Garage).
- **Outils de test** : Vitest ; Playwright pour les captures de référence ; WebdriverIO avec le service Tauri pour l'app construite (fonctionne sous Windows en local et sous macOS en CI) ; navigateur intégré de Cursor pour inspecter l'interface.
- **Outils de validation lourds** (veraPDF, schematron EN 16931) : exécutés dans des conteneurs, pour ne rien installer sur le poste.
- **Données de démonstration** : jeu fictif réaliste (dossiers, contacts, mails, factures), chargé par `cargo xtask demo`.
- **Boîte mail volumineuse de test** : au moins 50 000 messages générés, pour mesurer la synchronisation et la fluidité.

## 7. Commandement et transmissions

- **Ne me sollicite que pour** : un secret ou un compte ; une contradiction du cahier des charges touchant un invariant ; une règle juridique impossible à trancher. Dans ces trois cas, passe par `BLOCAGES.md` et continue le reste.
- **État de la mission lisible à tout moment** : `PLAN.md` (jalons), `JOURNAL.md` (décisions et preuves), `BLOCAGES.md`.
- **Reprise** : à chaque nouvelle session ou après compactage, relis ce document, `PLAN.md`, la synthèse de `JOURNAL.md` (pas l'archive `docs/journal/`) et `BLOCAGES.md` avant toute action.
- **Arrêt d'urgence** : si le fichier `.mission/STOP` existe, termine l'action en cours proprement, mets à jour `JOURNAL.md` et arrête-toi.
- **Architecte** : le commandement est assisté d'un architecte. Ses consignes, transmises par le commandement, ont autorité de commandement. Toute décision d'architecture non prévue par le cahier des charges (dépendance structurante, changement transverse du modèle de données ou des règles de synchronisation, écart au cahier) est inscrite dans `BLOCAGES.md`, section « Décisions d'architecture en attente », avec l'option que tu recommandes. Tu poursuis les autres jalons ; tu n'implémentes pas cette décision avant accord.

## 8. Outils et niveaux

*Section ajoutée sur consigne de l'architecte du 07/10/2026 (bascule vers Claude Code).*

**Outils.** Claude Code est l'outil principal ; Cursor reste en réserve et fonctionnel (`.cursor/`). Une seule implémentation des gardes (`.cursor/hooks/`, qui reconnaît le format d'entrée de chaque outil), des règles identiques des deux côtés (`.cursor/rules/` et `.claude/rules/`, contrôle `tests/recette/regles-synchronisees.mjs`), des sous-agents portés (`.cursor/agents/` et `.claude/agents/`). Ce qui n'existe que sous Cursor (hook de relance, arrêt pour attendre, fichier `.mission/STOP`) vit dans `.cursor/rules/01-cursor.mdc` ; Claude Code n'a aucun hook d'arrêt et aucune relance automatique.

*Remise en service de Cursor, sur consigne de l'architecte du 24/10/2026.* Les sous-agents de `.cursor/agents/` portent les mêmes corps que ceux de `.claude/agents/` (en-têtes au format de Cursor ; `Explore` sans équivalent, Cursor explorant lui-même) ; `.cursor/rules/02-claude-md.mdc` fait appliquer `CLAUDE.md` sous Cursor, `01-cursor.mdc` primant pour la relance et le fichier `.mission/STOP` ; `loop_limit` du hook de relance vaut 10. Le contrôle `tests/recette/regles-synchronisees.mjs` (CI) compare le corps de chaque règle et de chaque sous-agent avec son jumeau, `01-cursor` et `02-claude-md` étant exemptés.

**Un seul agent à la fois.** À son début de session, l'agent exécute `node scripts/agent-actif.mjs prendre <outil>` (`claude-code` ou `cursor`) : le script crée `.mission/agent-actif` (ignoré par git), qui contient l'outil et l'heure. À sa fin de session, après son entrée « État de session » de `JOURNAL.md`, il exécute `node scripts/agent-actif.mjs liberer <outil>`, qui retire le fichier. Si le fichier existe, est daté de moins de 12 h et nomme un autre outil, le script sort en 3 : l'agent s'arrête et le signale, sans rien modifier. Un fichier de 12 h ou plus, ou illisible, ne bloque pas. Contrôle : `tests/recette/agent-actif.mjs` (CI).

**Niveaux.**

| Niveau | Qui | Modèle | Rôle |
| --- | --- | --- | --- |
| N | `executant` | Haiku | Tâches mécaniques entièrement spécifiées (fichiers, comportement attendu, commande de test qui le prouve). Ni `git push` ni `git commit`. Jamais la synchronisation, les droits, la facturation, la messagerie ni la sécurité. Explore (Haiku, lecture seule) l'accompagne pour l'exploration. |
| N+1 | Agent principal (état-major) | Sonnet 5.5, effort high | Conduit la mission, relit tout ce que produit `executant` avant de le commiter, commite, tient `PLAN.md`, `JOURNAL.md` et `BLOCAGES.md`. Jamais d'effort « max ». |
| Contrôleur | `controleur` | Sonnet, effort high | Indépendant : écrit les tests d'acceptation avant de lire l'implémentation, exécute tout, ne corrige jamais le code de production, rend un verdict. |
| N+2 | Architecte | Instance Claude distincte | Fixe et modifie les critères des jalons et les dettes ; ses consignes sont transmises par le commandement. |

Le commandement (Rémi, avocat) garde le dernier mot.

**Routine de session** (reprise de `CLAUDE.md`) :
1. Début : lire `PLAN.md` (jalon en cours et ses critères), la dernière entrée de `JOURNAL.md` et `BLOCAGES.md` ; des autres documents, seulement les sections utiles, par recherche plutôt que par lecture entière ; reprendre à la « prochaine action » de la dernière entrée « État de session ».
2. Pendant : commit à chaque étape cohérente ; une ligne dans `JOURNAL.md` avant toute opération longue (compilation complète, recette, CI) ; état d'une CI par commande, attente par `gh run watch <id> --exit-status` ; preuve avant affirmation.
3. Fin : aucune relance automatique, une session peut s'arrêter à la limite d'usage ; avant de s'arrêter, commit puis entrée « État de session » dans `JOURNAL.md` (fait, en cours, prochaine action, commandes à relancer).
