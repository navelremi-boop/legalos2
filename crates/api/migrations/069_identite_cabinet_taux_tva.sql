-- Taux de TVA du cabinet (points de base : 2000 = 20,00 %), lu pour chaque facture.
-- Aucune valeur par défaut : tant qu'il n'est pas saisi, la validation d'une facture est refusée.
-- Section Réglages « Taux et facturation » non ouverte : le taux se saisit avec l'identité du cabinet.

ALTER TABLE identite_cabinet
    ADD COLUMN taux_tva_bp INTEGER;

ALTER TABLE identite_cabinet
    ADD CONSTRAINT identite_cabinet_taux_tva_bp_check
    CHECK (taux_tva_bp IS NULL OR taux_tva_bp BETWEEN 0 AND 10000);

CREATE OR REPLACE FUNCTION identite_cabinet_calculer_complete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.complete := NEW.denomination IS NOT NULL
        AND NEW.forme_juridique IS NOT NULL
        AND NEW.siren IS NOT NULL
        AND NEW.numero_tva IS NOT NULL
        AND NEW.adresse_ligne IS NOT NULL
        AND NEW.code_postal IS NOT NULL
        AND NEW.ville IS NOT NULL
        AND NEW.pays IS NOT NULL
        AND NEW.iban IS NOT NULL
        AND NEW.bic IS NOT NULL
        AND NEW.delai_paiement_jours IS NOT NULL
        AND NEW.taux_tva_bp IS NOT NULL;
    RETURN NEW;
END;
$$;

-- Recalcule l'indicateur « complète » sans toucher à la révision (le taux manque encore).
UPDATE identite_cabinet SET denomination = denomination;
