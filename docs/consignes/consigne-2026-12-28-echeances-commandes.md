# Consigne de l'architecte, 28/12/2026 : échéances et commandes sans effet

Transmise par le commandement le 28/12/2026. Texte reproduit tel que reçu.

Constats faits en ouvrant chaque écran et en cliquant chaque commande (`d8581e6`, base simulée, hors ligne). Crée au PLAN (commit « plan: ») un jalon « Échéances et commandes », à traiter après le point 8 « session » et avant « Serveur, corrections ». Aucun écran nouveau, aucune refonte : tu branches ce qui existe. Les intercalaires Procédure, Mails et Factures et la taille des feuilles viendront dans une consigne d'écrans.

## A. Échéances, en premier

1. **Modifier un élément de l'agenda.** Le champ « Début » montre `2026-12-22T08:00:00Z` et accepte n'importe quel texte. Avec « 30/12/2026 14 h », l'application répond « Élément modifié. » et l'audience disparaît du calendrier ; la colonne `debut` est du texte et le serveur ne refuse que le vide.
   - Formulaire : mêmes champs date, heure et rappel que « Nouvel élément », en heure de Paris.
   - Poste et API refusent toute valeur qui n'est pas un instant valide (`debut`, `rappel_le`), à la création comme à la modification. Un envoi refusé ne bloque pas la file.
   - Un élément dont la date est illisible n'est jamais masqué : il apparaît en tête de l'agenda et de La journée, « Date illisible, à corriger ».
2. **Échéance du dossier.** La jauge ne lit que `echeanceDemo`. Elle lit la prochaine échéance ou audience à venir du dossier dans `agenda_elements`. Aucune : « Aucune échéance à venir ». Lecture en échec : « Échéances non lues », avec « Réessayer ». Supprime `echeanceDemo`.
3. **Rouge à deux jours ouvrés ou moins** (cahier § 7.4). `urgent` n'est posé que par la galerie. Une seule fonction calcule les jours ouvrés restants, fériés compris ; elle sert à la jauge, à La journée, à Dossiers et à l'agenda. Une échéance dépassée et non faite reste visible, en rouge.
4. **Échéance périmée et « Recalculer ».** Ils n'existent que dans une liste `sr-only` de 1 px, et `agenda-tauri.mjs` clique sur ces boutons invisibles. Mets-les dans la fiche visible, avec « Voir le calcul » (dates en français, durée réelle : « un mois », pas « 0 jours »). Supprime les commandes et les champs de la liste cachée. Modifier à la main la date d'une échéance calculée demande confirmation et affiche « Date modifiée, ne correspond plus au calcul ».
5. **Clic sur une échéance** dans La journée ou dans « Prochaines échéances » : ouvre sa fiche. « Voir tous les délais » ouvre la liste des échéances, pas une journée vide.

## B. Commandes à brancher

1. **« Nouveau mail »** ne fait qu'ouvrir la boîte de réception, depuis tous les écrans sauf Mails. Il ouvre la rédaction. Depuis un dossier : dossier choisi, référence dans l'objet, client et confrère adverse proposés en destinataires (cahier § 3.8.1).
2. **Contact, « Écrire »** : `onClick` vide. Ouvre la rédaction avec l'adresse du contact.
3. **Contact, « Ajouter à un dossier »** affiche « À venir ». Choix du dossier et de la qualité ; le contact existant est relié, jamais recopié.
4. **Temps, « Voir ce qui reste à facturer »** : `onFacturer` n'est fourni que par la galerie. Ouvre Facturation, « À facturer ».
5. **Dossier, « Facturer »** ouvre le tableau de bord du cabinet. Ouvre les diligences de ce dossier, préparation de facture prête.
6. **Intercalaire personnalisé, « Rattacher une note »** crée un lien vers un identifiant tiré au hasard : la note n'existe pas. Remplace par « Ajouter un élément du chrono » (choix parmi les mails, documents et factures du dossier ; titre affiché, pas l'identifiant). Migration : les liens sans objet sont retirés, leur nombre va au JOURNAL.
7. **Agenda, « Nouvel élément »** : le titre du panneau et « Fermer » sont sous la barre du haut. Même niveau que les panneaux du dossier.
8. **« Nouveau dossier »** avec 40 dossiers : le formulaire s'ouvre 1 900 px au-dessus de ce que l'on voit. Il doit être visible et recevoir le curseur.
9. **Compteurs des intercalaires** : écrits à 0. Vrais nombres, ou rien si la lecture échoue.
10. **Contact, « Archiver »** : une session expirée ne donne aucun message. Tout échec d'une commande s'affiche.
11. Réglages : retire « Se déconnecter (test) », la commande existe dans le menu du compte.

## C. Garde-fous

1. **Vrai clic.** 37 fichiers de recette, ceux qui pilotent l'application réelle, appellent `.click()` en JavaScript, qui réussit sur un bouton invisible. Une fonction commune `cliquer` dans `tests/recette/lib` envoie un vrai clic de souris au centre de l'élément et échoue s'il est caché, de taille nulle ou recouvert. Remplace tous les `.click()` ; `lint:ci` refuse les nouveaux. Une recette qui tombe révèle un défaut de l'écran : note-le au JOURNAL, corrige l'écran, ne touche pas à l'attente de la recette.
2. **`champs-galerie.mjs`** : échoue si un champ ou une propriété n'est renseigné que par la galerie ou les jeux de démonstration. Liste de départ à traiter ou à supprimer : `urgent`, `actionChanger`, `badge`, `piecesJointes`, `piecesJointesPlus`, `progres`, `sourceCapital`, `immatriculeLe`. Exceptions nommées une à une.
3. **`commandes-mortes.mjs`** : échoue sur un bouton sans action, un `onClick` vide, un rappel facultatif (`onX?.()`) que l'application réelle ne fournit pas, et les textes « À venir », « prochain jalon », « dans cette version ». Seule exception, jusqu'à la consigne d'écrans : les trois intercalaires vides.
4. Les deux contrôles et le refus des `.click()` passent par `lint:ci`, sans toucher à `ci.yml`, chacun avec un essai qui échoue.

## D. Preuves

- `node tests/recette/echeances-commandes.mjs` → exit 0, dans l'app Tauri, avec le vrai clic, un essai par ligne de A et de B.
- Chaque constat a un essai qui échoue sur le code actuel et passe ensuite : les deux sorties au JOURNAL.
- Audience déplacée au 30/12/2026 à 14 h : lue à 14 h sur un second poste.
- `cargo test --workspace --no-fail-fast`, clippy sur les deux workspaces, `lint:ci`, `agenda-tauri.mjs`, `s5-sync-streams.mjs`, `conflits-poste-tauri.mjs` → exit 0 ; CI verte ; contrôleur VALIDÉ, après avoir cliqué lui-même chaque commande de A et de B.
- Toute question de droit va dans BLOCAGES.md : ne la tranche pas.
