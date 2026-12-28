-- Rattrapage du registre des diligences, seule source du non facturé depuis Reprises (point 1). Ajouts et corrections
-- d'état seulement ; rejouable sans effet.

-- 1. Temps validés depuis le formulaire : la facture est émise, la diligence du même identifiant était restée libre.
--    Une facture annulée par un avoir a rendu ce temps au non facturé : elle est écartée. Une diligence déplacée ou
--    corrigée depuis ne correspond plus à la facture : elle est laissée telle quelle.
UPDATE diligences AS d
SET etat = 'facturee', facture_id = f.id, revision = d.revision + 1, modifie_le = NOW()
FROM brouillons_facture AS b
JOIN factures AS f ON f.id = b.id
WHERE b.temps_id = d.id
  AND d.etat = 'libre'
  AND d.facturable
  AND d.dossier_id = f.dossier_id
  AND d.montant_ht_centimes = b.ht_centimes
  AND f.cabinet_id = d.cabinet_id
  AND f.type = 'facture'
  AND f.statut = 'validee'
  AND NOT EXISTS (SELECT 1 FROM factures AS a WHERE a.facture_origine_id = f.id AND a.type = 'avoir');

-- 2. Temps enregistrés sans diligence (saisie depuis un mail) : une diligence par temps, même identifiant, libre, ou
--    facturée si sa facture est émise et sans avoir. Un temps dont la diligence a été supprimée par un utilisateur
--    (journal) n'est pas recréé.
INSERT INTO diligences (
    id, cabinet_id, dossier_id, date_diligence, intervenant_id, description, type_id, quantite_milli,
    prix_unitaire_centimes, montant_ht_centimes, facturable, etat, facture_id, origine, auteur_id,
    visibilite, groupe_acces, revision, temps_id, cree_le, modifie_le
)
SELECT
    t.id, t.cabinet_id, t.dossier_id,
    to_char((t.cree_le AT TIME ZONE 'Europe/Paris')::date, 'YYYY-MM-DD'),
    t.intervenant_id, t.libelle, td.id, t.minutes::bigint * 1000,
    t.taux_centimes_heure, t.ht_centimes, TRUE,
    CASE WHEN emise.id IS NULL THEN 'libre' ELSE 'facturee' END,
    emise.id, 'reprise', t.intervenant_id,
    t.visibilite, t.groupe_acces, 1, t.id, t.cree_le, t.cree_le
FROM temps_saisis AS t
JOIN types_diligence AS td ON td.cabinet_id = t.cabinet_id AND td.code = 'temps_passe'
LEFT JOIN LATERAL (
    SELECT f.id
    FROM brouillons_facture AS b
    JOIN factures AS f ON f.id = b.id
    WHERE b.temps_id = t.id
      AND f.cabinet_id = t.cabinet_id
      AND f.type = 'facture'
      AND f.statut = 'validee'
      AND NOT EXISTS (SELECT 1 FROM factures AS a WHERE a.facture_origine_id = f.id AND a.type = 'avoir')
    ORDER BY b.cree_le DESC
    LIMIT 1
) AS emise ON TRUE
WHERE NOT EXISTS (SELECT 1 FROM diligences AS d WHERE d.id = t.id OR d.temps_id = t.id)
  AND NOT EXISTS (
      SELECT 1 FROM journal_modifications AS j
      WHERE j.table_cible = 'diligences' AND j.enregistrement_id = t.id AND j.champ = 'suppression'
  );
