# Tableau de bord — définition des indicateurs

Document cité par le jalon **Tableau de bord** (`PLAN.md`). Formules figées d’après `design/maquettes/prototype-facturation.html` (légende « Comment lire ces chiffres ») et l’ajustement Diligences du 30/10/2026.

Mention visible dans l’écran : **chiffres calculés sur les dossiers auxquels vous avez accès**.

## Période

Sélecteur sur l’écran (mois calendaire, fuseau Europe/Paris). Les indicateurs « Facturé » et « Encaissé » portent sur les factures dont la **date d’émission** tombe dans la période. L’encours, les diligences non facturées, la plateforme agréée et les mails à classer sont **à ce jour** (hors filtre de période).

## Indicateurs

| Indicateur | Base | Montant | Période | Notes |
| --- | --- | --- | --- | --- |
| Facturé, hors taxes | Factures `validee` (y compris avoirs) | Σ `montant_ht_centimes` (les avoirs sont négatifs : déduits) | Date d’émission ∈ période | Compteur = nombre de pièces hors avoirs |
| Encaissé, TTC | Encaissements rattachés aux factures émises dans la période | Σ montants encaissés (centimes) | Sur les factures de la période | Pas les encaissements d’une facture d’un autre mois |
| Encours à ce jour, TTC | Factures `validee` non irrécouvrables | Σ (TTC − encaissé), reste > 0 | À ce jour | Ancienneté depuis la **date d’émission** : 0–30, 31–60, 61–90, 90+ jours ; aussi ventilé **par client** |
| Diligences non facturées | Diligences libres et facturables | Quantité de temps passé (heures) + valeur HT estimée au taux retenu ; part du temps passée nommée | À ce jour | Remplace « temps non facturé » (30/10/2026) ; lien vers l’onglet À facturer |
| Rentabilité par dossier | Temps passé du dossier vs facturé HT | Facturé HT ÷ valeur du temps au taux retenu (× 100 %) | Cumul accessible (sans filtre mois sur la table) | Barre 0–100 %+ |
| Rentabilité par client | Agrégation des dossiers / factures du client | Facturé HT, encaissé TTC, encours TTC | Cumul accessible | |
| Plateforme agréée | Factures en erreur (rejet) ou en attente de dépôt | Compte + liste | À ce jour | |
| Mails à classer | Messages dont l’état de classement demande une action (suggestion ou non classé) | Compte | À ce jour | Lien vers Mails |

## Encours — détail

- **Total** = factures validées − encaissements − sorties irrécouvrables (pas d’avoir à part : un avoir réduit le HT/TTC de la pièce ou s’impute ; le reste dû d’une facture tient déjà compte des encaissements).
- **Buckets** : jours = aujourd’hui − date d’émission (positifs seulement). Une facture sans date d’émission entre dans le total mais pas dans un bucket.
- **Par client** : même reste dû, groupé par `contact` / libellé client accessible.
