# Complément de l'architecte, 29/12/2026 : échéances, et réponses au point 8

Transmis par le commandement le 29/12/2026. Texte reproduit tel que reçu.

Contrôle du non facturé et de la session (`8f5831b`) : conforme. À lire avant de commencer les écrans de la partie A. Enregistre ce texte dans `docs/consignes/`, ajoute les critères au PLAN (commit « plan: »), jalon « Échéances et commandes ».

## A6. Échéance saisie à la main

Constat : « Nouvel élément » ne propose qu'Audience, Rendez-vous et Tâche. Une date fixée par un calendrier de procédure ne peut être saisie que comme tâche ; elle n'apparaît pas dans les délais de La journée. Le point 6 de `decisions-a.md` confirmerait ce trou, car « à surveiller » y exige `origine_calcul`. La maquette validée `prototype-agenda.html` prévoit pourtant l'échéance saisie à la main, avec une note.

- Nouveau type « Échéance » dans « Nouvel élément », avec une note facultative (exemple : « Calendrier de procédure du 8 septembre 2026 »). Contrainte de type remplacée dans la migration 089, pas encore commitée.
- À surveiller : toute échéance non faite, calculée ou saisie à la main, et toute audience à venir. Même rouge, même jauge, mêmes listes, même « Marquer comme faite ».
- La fiche affiche « Échéance saisie à la main » et la note ; ni « Voir le calcul » ni « Recalculer ».
- Une tâche peut devenir une échéance depuis sa fiche. Les tâches existantes ne sont pas converties d'office.

## A7. La journée affiche les mauvaises échéances

Constat à l'écran : la liste prend les quatre premières lignes de la base, sans tri (`Journee.tsx`, `.slice(0, 4)`). Une échéance au lendemain, enregistrée après les autres, n'est pas affichée.

- Tri par date, les dépassées d'abord. Toutes celles des sept prochains jours sont affichées, et au moins les quatre plus proches. S'il en reste : « et 12 autres », qui ouvre la liste.
- Essai : échéance au lendemain enregistrée en dernier, elle est en tête.
- Cherche les autres listes coupées sans tri (`slice` ou `LIMIT` sans `ORDER BY`) et donne-les au JOURNAL.

## B12. Verrouillage et déconnexion : rien n'est perdu en silence

- Chronomètre, durée : il ajoute une seconde à chaque battement (`chronoTemps.ts`, `ticChrono`) au lieu de mesurer le temps écoulé. Un poste en veille ou une page ralentie en arrière-plan donne donc un temps trop court, donc sous-facturé. Calcule la durée entre deux heures lues. Après une veille, demande s'il faut compter l'interruption. Essai : battements suspendus dix minutes, durée juste.
- Chronomètre : gardé sur le poste avec le compte et le dossier. Il survit au verrouillage, à la fermeture, à la relance et à la déconnexion, et revient au retour du même compte. À la déconnexion, la boîte propose d'enregistrer le temps ou de le garder.
- Verrouillage demandé par l'utilisateur avec un formulaire non enregistré : confirmation. Une fermeture forcée (jeton refusé) n'attend pas.

## B13. Dépôt lent

`un_depot_lent_qui_avance_n_est_pas_coupe` échoue sous Linux à chaque passage (quatre sur quatre). Le silence est compté depuis le dernier morceau pris par le système, qui en garde jusqu'à 4 Mo : la fin de l'envoi passe pour un silence. Le même essai passe avec un tampon réduit à 128 Ko. Sur une ligne lente, un dépôt réel peut donc être coupé à tort. Corrige le code, pas l'essai, avant d'ajouter les tests du poste à la CI Ubuntu.

## Disque et fichiers PDB

Le disque est descendu à 1,5 Go pendant ta compilation (LNK1201, LNK1140, LNK1318). Réduis les informations de débogage des profils de développement et de test (lignes seulement pour notre code, aucune pour les dépendances) et vérifie que les piles de cdb restent lisibles. Donne la taille de `target` avant et après au JOURNAL. Avant une compilation complète, contrôle l'espace libre : moins de 20 Go, nettoie d'abord.

## Réponses aux points posés à l'architecte

- Jeton durable sans second facteur ; « Effacer » non proposé au second compte si la file n'est pas vide ; effacement offert pour une base abîmée ou sans propriétaire connu ; relance sur F5 : acceptés.
- Le verrou ne protège pas le fichier SQLite : accepté, le cahier (§ 3) impose BitLocker ou FileVault. Ajoute au Durcissement leur contrôle au premier lancement, avec avertissement.
- Garde-fou B25 adapté, lecture seule dans un seul fichier : accepté.
- Extensions refusées par « Ouvrir » : liste acceptée. Marque « venu d'Internet » sur les fichiers reçus : au Durcissement.
- Avoir compté comme une somme due, facture annulée gardée dans l'encours, `facture_origine_id` non synchronisé : d'accord avec ta proposition, au point C de « Serveur, corrections ».
- `annuaire`, `j11-mails-ecran` et `s7-sync-bidirectionnelle` en échec : à reprendre avec C1. Pour `annuaire`, dis si le défaut vient du produit ou de l'attente avant de changer l'un ou l'autre.
