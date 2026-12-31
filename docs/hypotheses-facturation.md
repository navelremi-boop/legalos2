# Hypothèses — facturation

Validation provisoire de l'architecte le 27/09/2026 : F0 à F8 sont retenues. La revue par l'avocat avant toute mise en service réelle reste ouverte (B10, dette « Avant J17 »). Le cahier § 3.7 impose les centimes, l'arrondi EN 16931 par catégorie, la numérotation serveur, l'immutabilité et l'avoir. F11, F12 et F13, ajoutées le 30/10/2026, sont à valider par l'avocat avant J17, comme F0 à F10. F14 et F15, ajoutées par le lot correctif Factur-X (J8 rouvert), le sont aussi ; F5 est remplacée par elles. F16 (franchise en base, art. 293 B du CGI), ajoutée le 03/12/2026 d'après la consigne de l'architecte du 01/12/2026, est à prévoir dans **Facturation, suite** — non implémentée ici. F17 (provisions / acomptes), ajoutée le 07/12/2026 pour **Facturation, suite**, est à valider par l'avocat. F18 (ventilation d'un règlement), ajoutée le 31/12/2026 pour **Serveur, corrections**, l'est aussi.

## F0 — Taux horaire paramétrable

Le montant HT d'une saisie est `(minutes × taux_centimes_heure) / 60` (division entière). Le taux vient de la table `taux_horaires` (paramètre par client, dossier et/ou intervenant), ou d'une saisie explicite sur le poste — **pas** d'une constante unique dans le code. Précédence (décision PROVISOIRE du commandement du 10/10/2026) : intervenant sur le dossier, puis dossier, puis client, puis taux général de l'intervenant, puis cabinet ; une saisie explicite l'emporte sur ces cinq portées. Le taux retenu est figé à l'enregistrement : modifier un taux paramétré ne change ni les temps saisis ni les brouillons. Le brouillon n'a pas de numéro tant que le serveur ne l'a pas validé. En l'absence de paramètre applicable, la saisie est refusée (message en français indiquant où renseigner un taux) ; le poste ne propose aucun taux de repli. **À valider par l'avocat.**

## F1 — Taux normal

Les honoraires et les frais du jeu de cas sont soumis au taux de 20,00 % (2 000 points de base), **lu dans l'identité du cabinet** (`identite_cabinet.taux_tva_bp`, saisi en pourcentage dans Réglages → Identité du cabinet). Aucun littéral 20 % / 2 000 dans le code de production du poste : le serveur lit ce réglage à la création du brouillon et refuse création comme validation si le taux manque. La section « Taux et facturation » reste fermée (les taux horaires passent par `taux_horaires`). Les jeux d'essai portent seuls 2 000. **À valider par l'avocat.**

## F2 — Arrondi de la TVA

La TVA d'une catégorie est `(base_ht_centimes × taux_points_de_base + 5 000) / 10 000`, division entière. Cas : 100,00 € → 20,00 € ; 10,01 € → 2,00 € ; 10,03 € → 2,01 €. **À valider par l'avocat.**

## F3 — Deux types de ligne : débours et frais

Deux types distincts :

- **Débours** : hors base de TVA ; réservés aux dépenses engagées **au nom et pour le compte du client** et justifiées. Ils entrent dans le total à payer sans TVA.
- **Frais** : soumis à la TVA (même régime de taux et d’arrondi que les honoraires, F1–F2).

**Retenu par l'architecte (27/09/2026)**, dans cette version corrigée : les débours sont hors TVA, les frais y sont soumis.

## F4 — Une seule séquence

Factures et avoirs partagent la même séquence continue du cabinet. **À valider par l'avocat.**

## F5 — Identités du XML (remplacée par F14 et F15)

Les premières versions du XML portaient des identités écrites dans le code (vendeur, acheteur, IBAN d'essai), pour produire un fichier valide au schematron avant que le cabinet et l'annuaire ne les fournissent. Ce choix est retiré (J8, lot correctif Factur-X) : le vendeur vient de l'identité du cabinet (F14), l'acheteur de la fiche du client (F15), et une mention absente refuse la validation au lieu d'être remplacée. Les jeux d'essai des tests portent seuls des identités fictives.

## F6 — Profil CII

Le XML suit la syntaxe CII D16B et l'identifiant `urn:cen.eu:en16931:2017`, validé par le schematron CEN EN 16931 1.3.16 (XSLT précompilé, licence EUPL 1.2). Le PDF lisible est un PDF/A-3b Typst 0.14.0 avec `factur-x.xml` en pièce jointe `alternative`, contrôlé par veraPDF 1.28.2. Le jeu couvre professionnel, particulier, avoir, acompte, débours et paiement partiel. **À valider par l'avocat.**

## F7 — Typst hors processus API

Typst n'est pas une bibliothèque liée dans le binaire Rust de l'API : à la validation, l'API invoque le **binaire** Typst 0.14.0 (`LEGALOS_TYPST` / `TYPST` / `/usr/local/bin/typst`) en `spawn_blocking`, joint le CII généré en Rust, et stocke PDF + XML dans `facture_artefacts` (récupérables via `GET /factures/{id}/pdf` et `…/cii`). L'image `legalos/api` embarque ce binaire. Sans Typst, la validation échoue après attribution du numéro (reprise possible par nouvel appel `valider`, qui régénère les artefacts manquants). Alternative écartée : génération PDF pure Rust (`lopdf`) — PDF/A-3b + pièce jointe Factur-X trop fragile pour V1. Choix technique retenu par l'architecte le 27/09/2026.

## F8 — Type client et canal d'émission

`type_client` sur la facture : `professionnel` → dépôt Factur-X sur la PA ; `particulier` ou `etranger` → `PlateformeAgreee::e_reporter` (pas de facture électronique, cahier § 3.7). L'annuaire PA est exposé en stub `GET /annuaire/{siren}`. **Retenu par l'architecte (27/09/2026).** Les clients publics (Chorus Pro) ne sont pas couverts ; c'est un point ouvert du cahier § 6.

## F9 — SIREN et n° TVA FR

Le SIREN saisi est refusé s'il n'a pas 9 chiffres dont la clé de Luhn. Un n° de TVA commençant par FR est `FR` + clé sur deux chiffres + SIREN, avec clé = `(12 + 3 × (SIREN mod 97)) mod 97` (critère de PLAN.md). Cas fictif : `100000009` / `FR88100000009`. Un n° qui ne commence pas par FR n'est pas contrôlé par cette clé. **À valider par l'avocat.**

## F10 — Barème des minutes proposées depuis un mail

Un mail classé dans un dossier, lu ou traité, propose des minutes à saisir sur ce dossier (J11, `apps/poste/src/messagerie/tempsMail.ts`, constante `BAREME_MINUTES`) : lecture 6 minutes, réponse 12 minutes, transfert 6 minutes. Chaque traitement compte une fois, sans y ajouter la lecture ; une réponse suivie d'un transfert propose 18 minutes ; plafond de 480 minutes par saisie. La proposition n'est jamais enregistrée sans validation de l'utilisateur, qui peut corriger les minutes ; la saisie passe par le chemin des temps de J8 (taux figé à l'enregistrement, dernier taux horaire du cabinet hors dossier, sinon 60 € de l'heure). Ces valeurs sont une **hypothèse produit de l'état-major, pas une règle de droit**. **À valider par l'avocat.**

## F11 — Arrondi des diligences hors temps

Montant HT = quantité × prix unitaire, arrondi au centime le plus proche, demi-centime vers le haut ; quantité à trois décimales au plus. Le temps passé garde F0. **À valider par l'avocat.**

## F12 — Prix par défaut

La liste livrée porte des prix par défaut modifiables par le cabinet, jamais des constantes du code. Montants réglementés de la liste livrée (droit de plaidoirie 13 €, droit d'appel 225 €) à vérifier à la date de livraison et à tenir à jour par le cabinet. **À valider par l'avocat.**

## F13 — Déplacement

Une diligence de temps passé déplacée vers un autre dossier prend le taux applicable au dossier d'arrivée, selon la précédence des taux ; les autres diligences gardent leur prix. Décision de l'architecte du 30/10/2026, à confirmer par l'avocat. **À valider par l'avocat.**

## F14 — Identité du cabinet : le vendeur d'une facture

Le vendeur du Factur-X et du PDF est l'identité du cabinet saisie dans Réglages (table `identite_cabinet`, une ligne par cabinet, créée vide avec le cabinet). Aucune valeur par défaut ni déduite : un champ non saisi reste absent.

- **Champs exigés** pour valider une facture : dénomination, forme juridique, SIREN, n° de TVA intracommunautaire, adresse (rue, code postal, ville, pays), IBAN, BIC, délai de paiement en jours, **taux de TVA du cabinet** (points de base). Les mentions de paiement (texte libre : pénalités de retard, escompte) sont facultatives. Tant qu'un champ exigé manque, la validation est refusée (400), avec un message qui nomme chaque champ manquant et renvoie vers Réglages ; aucun numéro n'est consommé. Le taux de TVA n'entre pas dans le vendeur Factur-X : il s'applique à la facture.
- **Contrôles** refaits par l'API à chaque écriture : SIREN (clé de Luhn) et n° de TVA FR (clé de F9, mêmes fonctions que les fiches de contact) ; IBAN (forme, 27 caractères pour la France, clé mod 97) ; BIC (8 ou 11 caractères) ; pays à deux lettres ; code postal à cinq chiffres pour la France ; délai entre 0 et 365 jours.
- **Écriture** réservée au rôle administrateur, en ligne par l'API ; lecture par tout membre. Le détail (dont l'IBAN) ne descend pas vers les postes : seuls la dénomination et l'indicateur « identité complète » sont synchronisés. Les modifications ne passent pas par le journal des modifications, synchronisé vers tous les postes, qui recopierait l'IBAN.
- **Échéance** d'une facture = date d'émission + délai de paiement du cabinet (calendrier civil). Le délai de paiement et ses pénalités sont ceux que le cabinet saisit ; aucun délai légal n'est supposé.
- **Information juridique du vendeur** : la forme juridique est portée dans le CII (information juridique complémentaire du vendeur) et sur le PDF. Le capital social, le numéro d'inscription au RCS ou le barreau, l'assurance de responsabilité professionnelle et les autres mentions légales d'une facture d'avocat ne sont pas modélisés : à décider avec l'avocat. **À valider par l'avocat.**

## F15 — Acheteur, dates et copies figées

- **Client de la facture** : la fiche (contact) donnée à la création du brouillon ; à défaut, l'unique intervenant de qualité « client » du dossier (fiche non retirée) ; aucun ou plusieurs : validation refusée. Le type de client de la facture (professionnel, particulier, étranger) doit être celui de la fiche.
- **Nom** : dénomination pour une personne morale ; « prénoms nom » pour une personne physique (sans civilité).
- **Adresse** : celle de la fiche, d'usage facturation, à défaut siège, puis domicile (l'adresse principale d'abord) ; les adresses d'usage correspondance, cabinet, étude ou autre ne servent pas. L'adresse de la fiche est un texte libre : elle est décomposée en rue, code postal, ville et pays. France (pays absent ou FR) : le dernier groupe de cinq chiffres suivi d'une ville est le code postal ; un « France » final est retiré. Autre pays : pays explicite sur la coordonnée, dernière ligne « code ville ». Une adresse qui ne se décompose pas ainsi refuse la validation, rien n'est deviné. Pays absent avec un code postal à cinq chiffres : France.
- **Identifiants** : professionnel → SIREN et n° de TVA exigés et valides (un professionnel français non assujetti à la TVA ne peut donc pas être facturé tant qu'une règle n'est pas décidée avec l'avocat) ; particulier → ni SIREN ni n° de TVA, même si la fiche en porte ; client étranger → n° de TVA repris s'il est saisi. Les messages de refus nomment les champs manquants, jamais le nom du client.
- **Date d'émission** : date civile à Paris (base de fuseaux de PostgreSQL) de l'instant de validation, posée une seule fois par le serveur ; la base refuse qu'une facture passe à « validée » sans elle, puis refuse de la modifier. Le CII reprend cette date pour l'émission et, faute de date de prestation distincte, pour la date de livraison. À défaut de règle écrite, **à valider par l'avocat**.
- **Avoir** : reprend le vendeur, l'acheteur et l'objet de la facture corrigée (copies figées), porte sa propre date d'émission et le numéro de la facture corrigée en référence ; son échéance est sa date d'émission (un avoir ne se règle pas). Une facture validée avant ce lot n'a pas de copie figée : son avoir retombe sur l'identité courante et la fiche du client, avec les mêmes refus.
- **Copies figées** : à la validation, le vendeur et l'acheteur sont copiés dans `facture_mentions` (immuable, jamais synchronisée), avec les règlements connus (aucun en pratique : un règlement suppose une facture validée). Toute régénération du PDF et du CII relit ces copies, les lignes (dans l'ordre fixé à la création, `rang`) et les dates : une modification ultérieure de l'identité du cabinet ou de la fiche n'altère pas une facture émise, et deux générations produisent les mêmes octets (la date du document PDF est la date d'émission). Une facture validée avant ce lot n'a ni date ni copies : ses artefacts déjà produits sont conservés, une régénération est refusée (409).
- **Fusion de fiches** : elle ne modifie que les brouillons ; une facture validée garde sa fiche d'origine (archivée, jamais supprimée) et sa copie figée.
- **Objet** : texte libre de 300 caractères au plus saisi à la création du brouillon, affiché sur le PDF et synchronisé vers le poste ; il n'est pas repris dans le CII. **À valider par l'avocat.**

## F16 — Franchise en base de TVA (art. 293 B du CGI)

Un cabinet en **franchise en base** (article 293 B du CGI) ne facture pas de TVA : mention obligatoire sur la facture (formule provisoire « TVA non applicable, art. 293 B du CGI », à figer avec l'avocat), Factur-X avec CategoryCode **Z** et montant de TVA à 0, et le taux du régime normal (F1) n'est pas exigé. **Implémenté** dans Facturation, suite (`identite_cabinet.regime_tva`, création/validation au taux 0, CII Z). La revue avocat (B10) reste ouverte avant J17.

## F17 — Provisions (factures d'acompte)

Une **provision** est une facture d'acompte (colonne `acompte`, CII type 386) émise depuis Facturation pour un **montant HT libre**, sans diligence. Lignes : honoraires ou frais seulement (pas de débours). TVA : même taux cabinet (F1) et même arrondi (F2) que les autres factures ; F16 hors périmètre. Même séquence de numéros que les factures et avoirs (F4).

**Encaissement** : sur la provision validée, comme toute facture (statut « encaissée » à la PA avec le montant).

**Imputation** : à la validation d'une facture finale du même dossier (`type = facture`, `acompte = false`), les montants **déjà encaissés** des provisions validées du dossier non encore imputées sont portés en `deja_paye_centimes` / `TotalPrepaidAmount`, dans l'ordre des numéros, plafonnés au TTC de la facture finale. Chaque provision touchée est liée une seule fois (`facture_provisions_imputees`) et ne peut plus servir. Un avoir ne reprend pas le flag acompte. **À valider par l'avocat.**

## F18 — Ventilation d'un règlement par taux de TVA

Chaque règlement est transmis à la plateforme agréée avec sa date et son montant ventilé par taux (cahier § 3.7). Une facture n'a qu'un taux, plus d'éventuels débours hors TVA (F3).

- **Sans débours** : tout le règlement est au taux de la facture (0 % en franchise, F16).
- **Avec débours** : le règlement se répartit entre la part taxée (TTC) et les débours, au prorata de ce que chacun représente dans la somme due (TTC moins provisions imputées). Une provision ne comportant pas de débours (F17), les débours entrent en entier dans cette somme.
- **Arrondi** : la part de débours est arrondie au centime (demi-centime vers le haut) sur le cumul des règlements ; la part taxée est le reste. La somme des parts d'une facture entièrement réglée est donc exactement celle de ses débours, quel que soit le nombre de règlements. Cas : facture de 337,60 € dont 13 € de débours, réglée en 100,00 €, 100,01 € et 137,59 € : débours 3,85 €, 3,85 € et 5,30 €.

Le prorata est un choix de calcul, aucune source ne l'impose ici : le client ou l'avocat pourrait affecter un règlement partiel d'abord aux débours, ou d'abord aux honoraires. **À valider par l'avocat.**
