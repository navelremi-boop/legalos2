# Consigne de l'architecte du 27/12/2026 (serveur)

Transmise par le commandement le 27/12/2026. Texte reproduit tel que reçu.

À enregistrer dans docs/consignes/ et à inscrire au PLAN (commit « plan: », décision de l'architecte).

A. Ordre
1. Termine le non facturé en cours, puis Reprises, point 8 « session », avec les deux dettes du contrôleur Stabilisation.
2. Ensuite, nouveau jalon « Serveur, corrections » (B à H), avant le reste de Reprises.
3. Reprises, point 7 (écrans) : suspendu. La règle CSS du 22/12 est insuffisante ; une consigne d'écran la remplacera. classes-css.mjs reste dû.
4. Disque : 5,7 Go libres. Avant la prochaine compilation, `cargo clean` à la racine (target/ seulement, 46 Go, régénérable). Ne supprime rien d'autre.
5. Ce jalon ne crée aucun écran. Au PLAN, chaque point porte « serveur seul, écran à venir » : aucun n'est annoncé comme livré à l'utilisateur.

B. Plateforme agréée (routes/factures.rs, emettre)
- Constat : statut_pa passe à « acceptee » dès le dépôt (l. 661) et lire_statuts n'est jamais appelé ; un rejet n'arriverait pas. Deux clés différentes déposent deux fois la même facture. Une clé déjà prise par une autre facture répond 200 sans rien envoyer.
- États : a_deposer, deposee, acceptee, rejetee, avec motif et date, synchronisés vers les postes. Seule la réponse de la plateforme donne acceptee ou rejetee. Les « acceptee » existants repassent à deposee, puis sont relus.
- Le dépôt s'écrit en base, puis part par une tâche de fond, sur le modèle de actions_messages (réservation, prochaine tentative). Panne ou plateforme non configurée : nouvelle tentative plus tard, sans erreur pour l'utilisateur. Refus : rejetee avec son motif, sans nouvelle tentative automatique.
- Un seul dépôt en cours par facture, garanti par la base. Clé déjà prise par une autre facture : 409.
- Une tâche de fond relit les statuts tant qu'ils ne sont pas définitifs. Le simulateur sait refuser, rejeter après coup et tomber en panne.

C. Encaissements (routes/factures.rs, encaisser)
- Constat : le règlement est enregistré avant l'appel à la plateforme, hors transaction ; en cas de panne, l'utilisateur voit une erreur alors que la somme est en base. Aucune date de règlement n'est demandée ni transmise, alors que le cahier l'exige (§ 3.7). Une clé réutilisée pour une autre facture ou un autre montant répond 200 sans rien enregistrer.
- Date du règlement obligatoire, jamais future, enregistrée et transmise avec le montant ventilé par taux de TVA (docs/hypotheses-facturation.md ; si la ventilation n'y est pas définie, question dans BLOCAGES.md). En attendant le champ à l'écran, le poste envoie la date du jour.
- Règlement et envoi à faire dans la même transaction ; réponse 200 même si la plateforme est absente ; transmission par la tâche de fond de B, une seule fois par règlement.
- Clé réutilisée avec un autre contenu : 409. Total des règlements supérieur au TTC : 409 avec le reste dû, sous verrou de la facture (essai : deux règlements simultanés).

D. Comptes (routes/collaborateurs.rs, auth/service.rs)
- Constat : créer un collaborateur dont l'e-mail existe remplace son mot de passe et son secret sans avertir. L'administrateur choisit le mot de passe et le secret d'autrui. rafraichir_acces ne vérifie pas « actif » : un compte désactivé garderait l'accès jusqu'à 30 jours. Aucun changement de mot de passe.
- Invitation : l'administrateur donne l'e-mail (normalisé en minuscules), l'identité et le rôle. Le serveur rend un code à usage unique, valable 72 heures, stocké sous forme d'empreinte. E-mail déjà connu : 409, jamais de remplacement.
- Activation par l'invité : mot de passe choisi par lui, second facteur généré par le serveur et confirmé par un premier code, codes de secours montrés une fois. Le compte n'est actif qu'à la fin.
- Changement de mot de passe : ancien mot de passe et second facteur exigés. Réinitialisation par l'administrateur : nouveau code d'activation, jamais un mot de passe.
- Désactiver, réactiver, changer le rôle : administrateur seulement ; le dernier administrateur actif ne peut être ni désactivé ni rétrogradé.
- Désactivation, changement et réinitialisation du mot de passe invalident les jetons de rafraîchissement déjà émis (date de validité des sessions sur l'utilisateur, comparée à l'émission du jeton). « actif » est vérifié à chaque renouvellement.
- Mêmes limites d'essais que la connexion. Chaque opération est journalisée, sans secret ni code.
- Les recettes qui créent un collaborateur passent par l'invitation et l'activation.

E. Dossiers restreints
- Constat : seul le créateur a accès (dossiers.rs, insertion dans dossier_acces) ; aucune route n'ajoute quelqu'un ; les recettes l'insèrent en SQL.
- Routes : lire, ajouter, retirer un membre ; restreindre un dossier ouvert, rouvrir un dossier restreint. Réservées aux membres du dossier. Un administrateur non membre reçoit le même 404 que tout autre.
- Un dossier restreint garde toujours un membre actif. Désactiver un collaborateur qui est seul membre d'un dossier exige un successeur, qui reçoit l'accès ; l'administrateur voit le nombre de dossiers concernés, jamais leur nom.
- Essai avec deux postes : l'ajout fait descendre le dossier, ses documents, mails, diligences, factures et échéances ; le retrait les efface de SQLite, y compris si le poste était hors ligne. Une modification faite hors ligne avant le retrait est refusée et consignée, jamais appliquée.
- Plus aucun INSERT INTO dossier_acces dans tests/recette.

F. Délais (agenda_elements)
- Constat : siège, lieu de la partie et départements ne sont pas enregistrés ; « Voir le calcul » et « Recalculer » supposent toujours la métropole (ecrireAgenda.ts:94, EcranAgenda.tsx:81). Un délai d'outre-mer s'affiche avec un mois de moins.
- Tous les paramètres du calcul sont enregistrés, synchronisés et relus par ces deux fonctions. Échéance ancienne sans paramètres : « Paramètres du calcul non enregistrés », pas de recalcul, jamais la métropole par défaut.
- Essai après redémarrage, départ le 01/12/2026, un mois : métropole 04/01/2027, outre-mer 01/02/2027, étranger 01/03/2027.

G. Types de diligence
- Créer, modifier, archiver : administrateur seulement. « temps_passe » ne s'archive pas. Un type utilisé ne se supprime pas et ne change ni d'unité ni de catégorie. Changer un prix ne modifie aucune diligence existante.

H. Preuves
- Une recette par lettre : serveur-plateforme, serveur-encaissements, serveur-comptes, serveur-dossiers-restreints, serveur-delais, serveur-types-diligence (.mjs) → exit 0, sur Postgres réel. E et F aussi dans l'app Tauri.
- Chaque constat ci-dessus a un essai qui échoue sur le code actuel et passe ensuite : les deux sorties au JOURNAL.
- Migrations par ajouts, essayées sur une copie d'une base déjà remplie, pas seulement sur une base vide.
- openapi.json, schema.d.ts, AppSchema.ts, sync-config.yaml et docs/sync-streams.md à jour.
- cargo test --workspace --no-fail-fast, clippy sur les deux workspaces, lint:ci, sans-bouchon, s9-factures, s5-sync-streams, conflits-poste-tauri → exit 0 ; CI verte ; contrôleur VALIDÉ, avec ses propres essais hostiles sur D et E.
- Toute question de droit (suite d'un rejet, règlement supérieur au dû) va dans BLOCAGES.md : ne la tranche pas.
