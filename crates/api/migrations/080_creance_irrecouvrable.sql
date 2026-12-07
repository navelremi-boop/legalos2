-- Créance irrécouvrable (PLAN Facturation, suite) : facture validée sortie de l'encours et des relances, sans avoir.
-- Statut reste 'validee' ; drapeau irrecouvrable + motif et date ; levée en effaçant le drapeau. Journalisé côté API.

ALTER TABLE factures ADD COLUMN irrecouvrable BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE factures ADD COLUMN irrecouvrable_motif TEXT;
ALTER TABLE factures ADD COLUMN irrecouvrable_le DATE;

ALTER TABLE factures ADD CONSTRAINT factures_irrecouvrable_coherence CHECK (
    (irrecouvrable = false AND irrecouvrable_motif IS NULL AND irrecouvrable_le IS NULL)
    OR (irrecouvrable = true AND irrecouvrable_motif IS NOT NULL AND length(btrim(irrecouvrable_motif)) > 0 AND irrecouvrable_le IS NOT NULL)
);

ALTER TABLE factures ADD CONSTRAINT factures_irrecouvrable_avoir_check
    CHECK (NOT (type = 'avoir' AND irrecouvrable));

-- Les colonnes irrecouvrable* restent mutables sur une facture validée (pose / levée) ;
-- le reste (montants, statut, numéro, dates d'émission…) reste figé.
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
