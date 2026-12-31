-- Dépôts faits avant la file (consigne du 27/12/2026, B) : « acceptee » était écrit dès le dépôt, sans réponse de la
-- plateforme, et la colonne était restée vide pour les plus anciens. Tous sont « deposee » ; ceux dont la plateforme
-- tient un statut sont à relire. Leur date de dépôt n'a pas été enregistrée : elle reste nulle.

INSERT INTO file_plateforme (id, cabinet_id, facture_id, genre, cle_idempotence, etat, prochaine_lecture_le)
SELECT gen_random_uuid(), e.cabinet_id, e.facture_id,
       CASE WHEN f.type_client = 'professionnel' THEN 'depot' ELSE 'e_reporting' END,
       e.cle_idempotence, 'transmise',
       CASE WHEN f.type_client = 'professionnel' THEN NOW() END
FROM (
    SELECT DISTINCT ON (facture_id) facture_id, cabinet_id, cle_idempotence
    FROM envois_plateforme
    ORDER BY facture_id, cle_idempotence
) AS e
JOIN factures AS f ON f.id = e.facture_id;

UPDATE factures AS f
SET statut_pa = 'deposee'
WHERE f.statut_pa = 'acceptee'
   OR (f.statut_pa IS NULL AND EXISTS (SELECT 1 FROM envois_plateforme AS e WHERE e.facture_id = f.id));
