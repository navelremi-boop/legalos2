-- Factures d'acompte / provisions (cahier § 3.7, PLAN Facturation suite).
-- Une provision est une facture (type = facture) avec acompte = true : montant libre, sans diligence.
-- L'imputation sur une facture finale lie chaque provision encaissée une seule fois.

ALTER TABLE factures ADD COLUMN acompte BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE factures ADD CONSTRAINT factures_acompte_avoir_check
    CHECK (NOT (type = 'avoir' AND acompte));

CREATE OR REPLACE FUNCTION figer_facture_validee() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.statut = 'validee' AND (
        NEW.montant_ht_centimes IS DISTINCT FROM OLD.montant_ht_centimes
        OR NEW.montant_tva_centimes IS DISTINCT FROM OLD.montant_tva_centimes
        OR NEW.montant_ttc_centimes IS DISTINCT FROM OLD.montant_ttc_centimes
        OR NEW.taux_tva_bp IS DISTINCT FROM OLD.taux_tva_bp
        OR NEW.statut IS DISTINCT FROM OLD.statut
        OR NEW.numero IS DISTINCT FROM OLD.numero
        OR NEW.type IS DISTINCT FROM OLD.type
        OR NEW.type_client IS DISTINCT FROM OLD.type_client
        OR NEW.dossier_id IS DISTINCT FROM OLD.dossier_id
        OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
        OR NEW.facture_origine_id IS DISTINCT FROM OLD.facture_origine_id
        OR NEW.cabinet_id IS DISTINCT FROM OLD.cabinet_id
        OR NEW.objet IS DISTINCT FROM OLD.objet
        OR NEW.date_emission IS DISTINCT FROM OLD.date_emission
        OR NEW.date_echeance IS DISTINCT FROM OLD.date_echeance
        OR NEW.acompte IS DISTINCT FROM OLD.acompte
    ) THEN
        RAISE EXCEPTION 'facture validee immuable';
    END IF;
    IF OLD.statut <> 'validee' AND NEW.statut = 'validee' AND NEW.date_emission IS NULL THEN
        RAISE EXCEPTION 'facture validee sans date d''emission';
    END IF;
    RETURN NEW;
END;
$$;

-- Provision imputée sur une facture finale : une seule imputation par provision.
CREATE TABLE facture_provisions_imputees (
    provision_id UUID PRIMARY KEY REFERENCES factures (id) ON DELETE RESTRICT,
    facture_finale_id UUID NOT NULL REFERENCES factures (id) ON DELETE RESTRICT,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    montant_impute_centimes BIGINT NOT NULL,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT facture_provisions_imputees_montant_check CHECK (montant_impute_centimes > 0),
    CONSTRAINT facture_provisions_imputees_distinctes CHECK (provision_id <> facture_finale_id)
);

CREATE INDEX facture_provisions_imputees_finale_idx
    ON facture_provisions_imputees (facture_finale_id);

CREATE FUNCTION figer_facture_provisions_imputees() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'imputation de provision immuable';
END;
$$;

CREATE TRIGGER facture_provisions_imputees_immuables
    BEFORE UPDATE OR DELETE ON facture_provisions_imputees
    FOR EACH ROW EXECUTE FUNCTION figer_facture_provisions_imputees();
