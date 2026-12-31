-- Délais : paramètres qui déterminent l'augmentation pour distance et le point de départ. Sans eux, « Voir le calcul » et
-- « Recalculer » supposaient la métropole.
-- NULL : non enregistrés (lignes antérieures). Aucune ligne n'est complétée : le lieu ne se devine pas.
ALTER TABLE agenda_elements ADD COLUMN type_delai_calcul TEXT
    CHECK (btrim(type_delai_calcul) <> '');
ALTER TABLE agenda_elements ADD COLUMN regime_distance_calcul TEXT
    CHECK (regime_distance_calcul IN ('oui', 'non', 'regime-special'));
ALTER TABLE agenda_elements ADD COLUMN siege_calcul TEXT
    CHECK (siege_calcul IN ('metropole', 'collectivite-644'));
ALTER TABLE agenda_elements ADD COLUMN departement_siege_calcul TEXT;
ALTER TABLE agenda_elements ADD COLUMN lieu_partie_calcul TEXT
    CHECK (lieu_partie_calcul IN ('metropole', 'outre-mer', 'etranger'));
ALTER TABLE agenda_elements ADD COLUMN departement_partie_calcul TEXT;
ALTER TABLE agenda_elements ADD COLUMN role_partie_calcul TEXT
    CHECK (role_partie_calcul IN ('expediteur', 'destinataire'));
ALTER TABLE agenda_elements ADD COLUMN date_expedition_calcul TEXT
    CHECK (date_expedition_calcul ~ '^\d{4}-\d{2}-\d{2}$');
ALTER TABLE agenda_elements ADD COLUMN date_remise_calcul TEXT
    CHECK (date_remise_calcul ~ '^\d{4}-\d{2}-\d{2}$');

-- Tous, ou aucun : un calcul à moitié connu serait complété par une supposition.
ALTER TABLE agenda_elements ADD CONSTRAINT agenda_elements_parametres_calcul_check
    CHECK (num_nonnulls(type_delai_calcul, regime_distance_calcul, siege_calcul, lieu_partie_calcul) IN (0, 4));
