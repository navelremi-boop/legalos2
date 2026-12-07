-- Conventions d'honoraires synchronisées (jalon Conventions, B23 levé le 07/12/2026).
-- Visibilité déduite du dossier ; conflits par champ via revision.

CREATE TABLE conventions_honoraires (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    dossier_id UUID NOT NULL REFERENCES dossiers (id) ON DELETE RESTRICT,
    statut TEXT NOT NULL,
    mode TEXT NOT NULL,
    document_id UUID,
    signe_nom TEXT,
    motif_levee TEXT,
    levee_le DATE,
    date_hors_application DATE,
    visibilite TEXT NOT NULL,
    groupe_acces UUID,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    modifie_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT conventions_honoraires_statut_check CHECK (
        statut IN ('brouillon', 'envoyee', 'signee')
    ),
    CONSTRAINT conventions_honoraires_mode_check CHECK (
        mode IN ('temps', 'forfait', 'resultat')
    ),
    CONSTRAINT conventions_honoraires_motif_check CHECK (
        motif_levee IS NULL
        OR motif_levee IN (
            'urgence',
            'hors_application',
            'aide_juridictionnelle',
            'premier_rendez_vous',
            'dossier_interne'
        )
    ),
    CONSTRAINT conventions_honoraires_visibilite_check CHECK (
        visibilite IN ('public', 'restreint')
    )
);

CREATE INDEX conventions_honoraires_cabinet_idx ON conventions_honoraires (cabinet_id);
CREATE INDEX conventions_honoraires_dossier_idx ON conventions_honoraires (dossier_id);

CREATE TRIGGER conventions_honoraires_deduit_visibilite
    BEFORE INSERT OR UPDATE ON conventions_honoraires
    FOR EACH ROW EXECUTE FUNCTION deduire_visibilite_fille();

CREATE OR REPLACE FUNCTION propager_visibilite_documents() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.visibilite IS DISTINCT FROM OLD.visibilite
        OR NEW.groupe_acces IS DISTINCT FROM OLD.groupe_acces THEN
        UPDATE documents
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces, dossier_texte = NEW.id::text
        WHERE dossier_id = NEW.id;
        UPDATE document_versions
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces, dossier_texte = NEW.id::text
        WHERE dossier_id = NEW.id;
        UPDATE repertoires
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces, dossier_texte = NEW.id::text
        WHERE dossier_id = NEW.id;
        UPDATE parties
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces
        WHERE dossier_id = NEW.id;
        UPDATE temps_saisis
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces, dossier_texte = NEW.id::text
        WHERE dossier_id = NEW.id;
        UPDATE brouillons_facture
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces, dossier_texte = NEW.id::text
        WHERE dossier_id = NEW.id;
        UPDATE taux_horaires
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces, dossier_texte = NEW.id::text
        WHERE dossier_id = NEW.id;
        UPDATE intercalaires_personnalises
        SET visibilite = NEW.visibilite, restreint = NEW.restreint, groupe_acces = NEW.groupe_acces
        WHERE dossier_id = NEW.id;
        UPDATE intercalaire_elements
        SET visibilite = NEW.visibilite, restreint = NEW.restreint,
            groupe_acces = NEW.groupe_acces, cabinet_id = NEW.cabinet_id
        WHERE dossier_id = NEW.id;
        UPDATE agenda_elements
        SET visibilite = NEW.visibilite, restreint = NEW.restreint, groupe_acces = NEW.groupe_acces
        WHERE dossier_id = NEW.id;
        UPDATE messages
        SET visibilite = NEW.visibilite, restreint = (NEW.visibilite = 'restreint'),
            groupe_acces = NEW.groupe_acces
        WHERE dossier_id = NEW.id;
        UPDATE journal_modifications
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces
        WHERE dossier_id = NEW.id;
        UPDATE dossier_liens SET revision = revision + 1
        WHERE dossier_id = NEW.id OR lie_a_id = NEW.id;
        UPDATE diligences
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces
        WHERE dossier_id = NEW.id;
        UPDATE conventions_honoraires
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces
        WHERE dossier_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;
