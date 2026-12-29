-- Échéances et commandes : échéance saisie à la main et sa note, élément fait, augmentation pour distance retenue au
-- calcul, date changée à la main.
-- Rejouable sans effet.
ALTER TABLE agenda_elements ADD COLUMN IF NOT EXISTS fait_le TEXT;
-- NULL : inconnu (lignes antérieures).
ALTER TABLE agenda_elements ADD COLUMN IF NOT EXISTS augmentation_mois INTEGER;
ALTER TABLE agenda_elements ADD COLUMN IF NOT EXISTS debut_manuel BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE agenda_elements ADD COLUMN IF NOT EXISTS note TEXT;

-- Type « echeance » admis ; aucune ligne n'est convertie.
ALTER TABLE agenda_elements DROP CONSTRAINT IF EXISTS agenda_elements_type_check;
ALTER TABLE agenda_elements ADD CONSTRAINT agenda_elements_type_check
    CHECK (type_element IN ('audience', 'rendez_vous', 'tache', 'echeance'));

-- « Nouvel élément » enregistrait le libellé du rappel au lieu de son instant : aucun de ces rappels ne sonnait. Il est
-- calculé si le début est un instant valide ; toute autre ligne reste telle quelle. Durées exactes, comme sur le poste.
UPDATE agenda_elements AS a
SET rappel_le = to_char(
        (a.debut::timestamptz - r.avance) AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
    ),
    revision = a.revision + 1
FROM (VALUES
    ('Au moment de l''élément', INTERVAL '0'),
    ('15 minutes avant', INTERVAL '15 minutes'),
    ('1 heure avant', INTERVAL '1 hour'),
    ('1 jour avant', INTERVAL '24 hours'),
    ('1 semaine avant', INTERVAL '168 hours')
) AS r (libelle, avance)
WHERE a.rappel_le = r.libelle
  AND a.debut ~ '^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$'
  AND pg_input_is_valid(a.debut, 'timestamptz');
