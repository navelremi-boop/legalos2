# Tableau de bord — définition des indicateurs

Document cité par le jalon **Tableau de bord** (`PLAN.md`). Formules figées d’après `design/maquettes/prototype-facturation.html` (légende « Comment lire ces chiffres ») et l’ajustement Diligences du 30/10/2026.

Mention visible dans l’écran : **chiffres calculés sur les dossiers auxquels vous avez accès**.

## Période

Sélecteur sur l’écran (mois calendaire, fuseau Europe/Paris). Les indicateurs « Facturé » et « Encaissé » portent sur les factures dont la **date d’émission** tombe dans la période. L’encours, les diligences non facturées, la plateforme agréée et les mails à classer sont **à ce jour** (hors filtre de période).

## Indicateurs

| Indicateur | Base | Montant | Période | Notes |
| --- | --- | --- | --- | --- |
| Facturé, hors taxes | Factures `validee` (y compris avoirs) | Σ `montant_ht_centimes`, avoirs déduits (l’instance les enregistre en montants positifs) | Date d’émission ∈ période | Compteur = nombre de pièces hors avoirs |
| Encaissé, TTC | Encaissements rattachés aux factures émises dans la période | Σ montants encaissés (centimes) | Sur les factures de la période | Pas les encaissements d’une facture d’un autre mois |
| Encours à ce jour, TTC | Factures `validee` non irrécouvrables, hors avoirs | Σ restes dus : TTC − provisions imputées − encaissé − avoirs, jamais négatif | À ce jour | Ancienneté depuis la **date d’émission** : 0–30, 31–60, 61–90, 90+ jours ; aussi ventilé **par client** |
| Diligences non facturées | Diligences libres et facturables | Quantité de temps passé (heures) + valeur HT au taux figé à la saisie ; part du temps passée nommée | À ce jour | Définition et calcul uniques (`nonFacture.ts`), les mêmes sur La journée, Dossiers, Temps, À facturer et le Tableau de bord ; les diligences réservées par un brouillon et les non facturables n’y comptent pas (consigne du 22/12/2026) |
| Rentabilité par dossier | Temps passé du dossier vs facturé HT | Facturé HT ÷ valeur de tout le temps passé (facturé, réservé, libre ou non facturable) (× 100 %) | Cumul accessible (sans filtre mois sur la table) | Barre 0–100 %+ |
| Rentabilité par client | Agrégation des dossiers / factures du client | Facturé HT, encaissé TTC, encours TTC | Cumul accessible | |
| Plateforme agréée | Pièces rejetées ou dont un règlement est refusé ; factures en attente d'envoi ou jamais déposées (hors avoirs et irrécouvrables) | Compte | À ce jour | Une facture reçue sans avis n'y compte pas : il n'y a rien à faire |
| Mails à classer | Messages dont l’état de classement demande une action (suggestion ou non classé) | Compte | À ce jour | Lien vers Mails |

## Encours — détail

- **Total** = Σ des restes dus. Le reste dû d’une facture = TTC − provisions imputées − encaissements − avoirs qui la corrigent (`facture_origine_id`), jamais négatif ; nul pour un avoir, un brouillon ou une créance irrécouvrable. Une facture annulée par avoir sort donc de l’encours, du retard et des relances.
- **Un seul calcul** : `apps/poste/src/facturation/resteDu.ts` sur le poste (Tableau de bord, liste, dossier, fiche contact), `crates/api/src/reglements.rs` sur l’instance (encaissement, relance), aux mêmes règles.
- **Buckets** : jours = aujourd’hui − date d’émission (positifs seulement). Une facture sans date d’émission entre dans le total mais pas dans un bucket.
- **Par client** : même reste dû, groupé par `contact` / libellé client accessible.
