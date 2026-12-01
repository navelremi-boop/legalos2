-- Mentions d'une facture figées à la validation : date d'émission (date civile, heure de Paris), échéance, objet,
-- rang des lignes, identités du vendeur et de l'acheteur. Ajouts seulement.
-- Les factures validées avant cette migration gardent des dates NULL : rien n'est inventé pour elles.

ALTER TABLE factures ADD COLUMN objet TEXT;
ALTER TABLE factures ADD COLUMN date_emission DATE;
ALTER TABLE factures ADD COLUMN date_echeance DATE;

ALTER TABLE factures ADD CONSTRAINT factures_objet_check
    CHECK (objet IS NULL OR (objet = btrim(objet) AND length(objet) BETWEEN 1 AND 300));
ALTER TABLE factures ADD CONSTRAINT factures_echeance_check
    CHECK (date_echeance IS NULL OR date_emission IS NULL OR date_echeance >= date_emission);

-- Ordre des lignes sur le PDF et dans le CII : fixé à la création du brouillon, relu tel quel ensuite.
ALTER TABLE facture_lignes ADD COLUMN rang INTEGER;
ALTER TABLE facture_lignes ADD CONSTRAINT facture_lignes_rang_check CHECK (rang IS NULL OR rang >= 0);

-- Immutabilité : la date d'émission, l'échéance et l'objet d'une facture validée ne changent plus ; une facture
-- ne passe à « validee » qu'avec sa date d'émission.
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
    ) THEN
        RAISE EXCEPTION 'facture validee immuable';
    END IF;
    IF OLD.statut <> 'validee' AND NEW.statut = 'validee' AND NEW.date_emission IS NULL THEN
        RAISE EXCEPTION 'facture validee sans date d''emission';
    END IF;
    RETURN NEW;
END;
$$;

-- Copie des identités telles qu'elles étaient à la validation : une régénération du PDF et du CII relit ces
-- copies, jamais l'identité du cabinet ni la fiche du client, qui ont pu changer depuis. Jamais synchronisée.
-- `deja_paye_centimes` : somme des règlements connus à la validation, figée pour la même raison.
CREATE TABLE facture_mentions (
    facture_id UUID PRIMARY KEY REFERENCES factures (id) ON DELETE RESTRICT,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    vendeur JSONB NOT NULL,
    acheteur JSONB NOT NULL,
    deja_paye_centimes BIGINT NOT NULL DEFAULT 0,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT facture_mentions_deja_paye_check CHECK (deja_paye_centimes >= 0)
);

CREATE FUNCTION figer_facture_mentions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'mentions de facture immuables';
END;
$$;

CREATE TRIGGER facture_mentions_immuables
    BEFORE UPDATE OR DELETE ON facture_mentions
    FOR EACH ROW EXECUTE FUNCTION figer_facture_mentions();
