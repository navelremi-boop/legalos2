-- Intercalaires personnalisés : « Rattacher une note » créait un lien vers un identifiant tiré au hasard. Les liens dont
-- l'objet n'existe pas sont retirés, quel que soit leur type ; « note » n'a jamais eu de table. Les autres ne changent
-- pas. Rejouable sans effet.
WITH retires AS (
    DELETE FROM intercalaire_elements AS lien
    WHERE NOT EXISTS (
            SELECT 1 FROM messages AS objet
            WHERE lien.type_element = 'mail' AND objet.id = lien.element_id AND objet.cabinet_id = lien.cabinet_id
        )
        AND NOT EXISTS (
            SELECT 1 FROM documents AS objet
            WHERE lien.type_element = 'piece' AND objet.id = lien.element_id AND objet.cabinet_id = lien.cabinet_id
        )
        AND NOT EXISTS (
            SELECT 1 FROM factures AS objet
            WHERE lien.type_element = 'facture' AND objet.id = lien.element_id AND objet.cabinet_id = lien.cabinet_id
        )
        AND NOT EXISTS (
            SELECT 1 FROM agenda_elements AS objet
            WHERE lien.type_element = 'audience' AND objet.type_element = 'audience'
                AND objet.id = lien.element_id AND objet.cabinet_id = lien.cabinet_id
        )
    RETURNING lien.id
)
SELECT set_config('legalos.liens_retires', COUNT(*)::text, TRUE) FROM retires;

-- Le nombre sort dans le journal de l'API.
DO $$
BEGIN
    RAISE NOTICE 'migration 090 : % lien(s) d''intercalaire sans objet retire(s)',
        current_setting('legalos.liens_retires');
END;
$$;
