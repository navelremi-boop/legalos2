-- Classeur Documents (tranche 1) : ordre, corbeille (soft-delete), cycle profond, refus DELETE physique.

ALTER TABLE repertoires ADD COLUMN ordre INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repertoires ADD COLUMN supprime_le TIMESTAMPTZ NULL;
ALTER TABLE repertoires ADD COLUMN supprime_par UUID NULL REFERENCES utilisateurs (id) ON DELETE RESTRICT;
ALTER TABLE repertoires ADD COLUMN parent_avant UUID NULL REFERENCES repertoires (id) ON DELETE RESTRICT;

ALTER TABLE documents ADD COLUMN supprime_le TIMESTAMPTZ NULL;
ALTER TABLE documents ADD COLUMN supprime_par UUID NULL REFERENCES utilisateurs (id) ON DELETE RESTRICT;
ALTER TABLE documents ADD COLUMN parent_avant UUID NULL REFERENCES repertoires (id) ON DELETE RESTRICT;

-- Cycle à toute profondeur (remplace le seul contrôle parent = soi).
CREATE OR REPLACE FUNCTION repertoires_parent_meme_dossier() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    parent_dossier UUID;
    courant UUID;
BEGIN
    IF NEW.parent_id IS NULL THEN
        RETURN NEW;
    END IF;
    IF NEW.parent_id = NEW.id THEN
        RAISE EXCEPTION 'déplacement dans sa propre descendance';
    END IF;
    SELECT dossier_id INTO parent_dossier FROM repertoires WHERE id = NEW.parent_id;
    IF parent_dossier IS NULL THEN
        RAISE EXCEPTION 'répertoire parent introuvable';
    END IF;
    IF parent_dossier IS DISTINCT FROM NEW.dossier_id THEN
        RAISE EXCEPTION 'répertoire parent hors dossier';
    END IF;
    courant := NEW.parent_id;
    WHILE courant IS NOT NULL LOOP
        IF courant = NEW.id THEN
            RAISE EXCEPTION 'déplacement dans sa propre descendance';
        END IF;
        SELECT parent_id INTO courant FROM repertoires WHERE id = courant;
    END LOOP;
    RETURN NEW;
END;
$$;

-- Aucune suppression physique de document, de version ni de sous-chemise.
CREATE FUNCTION refuse_suppression_physique_classeur() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'documents' THEN
        RAISE EXCEPTION 'suppression physique interdite pour les documents';
    ELSIF TG_TABLE_NAME = 'document_versions' THEN
        RAISE EXCEPTION 'suppression physique interdite pour les versions de document';
    ELSIF TG_TABLE_NAME = 'repertoires' THEN
        RAISE EXCEPTION 'suppression physique interdite pour les répertoires';
    END IF;
    RAISE EXCEPTION 'suppression physique interdite';
END;
$$;

CREATE TRIGGER documents_refuse_delete_trg
    BEFORE DELETE ON documents
    FOR EACH ROW
    EXECUTE FUNCTION refuse_suppression_physique_classeur();

CREATE TRIGGER document_versions_refuse_delete_trg
    BEFORE DELETE ON document_versions
    FOR EACH ROW
    EXECUTE FUNCTION refuse_suppression_physique_classeur();

CREATE TRIGGER repertoires_refuse_delete_trg
    BEFORE DELETE ON repertoires
    FOR EACH ROW
    EXECUTE FUNCTION refuse_suppression_physique_classeur();
