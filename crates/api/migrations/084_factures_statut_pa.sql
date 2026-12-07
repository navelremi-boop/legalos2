-- Statut plateforme agréée sur la facture (Tableau de bord : erreur ou attente).
-- null = pas encore déposée / inconnu ; acceptee ; rejetee.

ALTER TABLE factures ADD COLUMN statut_pa TEXT;

ALTER TABLE factures ADD CONSTRAINT factures_statut_pa_check
    CHECK (statut_pa IS NULL OR statut_pa IN ('acceptee', 'rejetee', 'a_deposer'));
