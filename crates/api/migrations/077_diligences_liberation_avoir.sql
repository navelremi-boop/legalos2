-- Autorise la seule transition facturee → libre (avoir total), avec historique renseigné.

CREATE OR REPLACE FUNCTION figer_diligence_facturee() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.etat = 'facturee' THEN
        IF NEW.etat = 'libre'
            AND NEW.facture_id IS NULL
            AND NEW.brouillon_id IS NULL
            AND NEW.historique IS DISTINCT FROM OLD.historique THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'diligence facturee immuable';
    END IF;
    RETURN NEW;
END;
$$;
