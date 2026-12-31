-- Membres d'un dossier restreint (consigne du 27/12/2026, E) : la liste change, le dossier se ferme et se rouvre.
-- Jusqu'ici, la visibilité et le groupe d'un dossier ne bougeaient plus après sa création.
--
-- * Un seul verrou par cabinet pour les droits, pris avant celui du dossier.
-- * Une ligne fille attend la fin d'un changement de droits en cours, et l'inverse : sinon elle garderait les droits
--   d'avant et resterait lisible de ceux qui viennent de les perdre.
-- * Un groupe qui ne sert plus perd ses membres : chacun compterait comme un seau de plus sur leurs postes.

CREATE FUNCTION verrouiller_acces_cabinet(p_cabinet UUID)
RETURNS VOID
LANGUAGE sql AS $$
    SELECT pg_advisory_xact_lock(hashtextextended('acces:' || p_cabinet::text, 0));
$$;

CREATE OR REPLACE FUNCTION assurer_groupe_acces(p_cabinet UUID, p_empreinte TEXT)
RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
    gid UUID;
BEGIN
    PERFORM verrouiller_acces_cabinet(p_cabinet);
    SELECT id INTO gid
    FROM groupes_acces
    WHERE cabinet_id = p_cabinet AND empreinte = p_empreinte;
    IF gid IS NULL THEN
        gid := gen_random_uuid();
        INSERT INTO groupes_acces (id, cabinet_id, empreinte)
        VALUES (gid, p_cabinet, p_empreinte);
    END IF;
    INSERT INTO groupe_acces_membres (groupe_id, utilisateur_texte)
    SELECT gid, membre
    FROM unnest(string_to_array(p_empreinte, ',')) AS membre
    WHERE membre <> ''
    ON CONFLICT DO NOTHING;
    RETURN gid;
END;
$$;

CREATE OR REPLACE FUNCTION recalculer_groupe_dossier(p_dossier UUID)
RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
    cab UUID;
    est_restreint BOOLEAN;
    emp TEXT;
    gid UUID;
BEGIN
    SELECT cabinet_id INTO cab FROM dossiers WHERE id = p_dossier;
    IF cab IS NULL THEN
        RETURN;
    END IF;
    PERFORM verrouiller_acces_cabinet(cab);
    SELECT visibilite = 'restreint' INTO est_restreint
    FROM dossiers
    WHERE id = p_dossier
    FOR UPDATE;
    IF est_restreint THEN
        SELECT empreinte_ensemble(array_agg(utilisateur_texte))
        INTO emp
        FROM dossier_acces
        WHERE dossier_id = p_dossier;
        gid := assurer_groupe_acces(cab, coalesce(emp, ''));
    END IF;
    UPDATE dossiers SET groupe_acces = gid
    WHERE id = p_dossier AND groupe_acces IS DISTINCT FROM gid;
    DELETE FROM groupe_acces_membres AS m
    USING groupes_acces AS g
    WHERE g.id = m.groupe_id
      AND g.cabinet_id = cab
      AND NOT EXISTS (SELECT 1 FROM dossiers WHERE groupe_acces = g.id)
      AND NOT EXISTS (SELECT 1 FROM dossier_liens WHERE groupe_acces = g.id);
END;
$$;

CREATE OR REPLACE FUNCTION deduire_visibilite_fille()
RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_vis TEXT;
    v_groupe UUID;
    v_cab UUID;
    v_rest BOOLEAN;
BEGIN
    IF NEW.dossier_id IS NULL THEN
        NEW.visibilite := 'public';
        NEW.groupe_acces := NULL;
        IF TG_TABLE_NAME IN ('messages', 'intercalaires_personnalises', 'intercalaire_elements', 'agenda_elements') THEN
            NEW.restreint := FALSE;
        END IF;
        RETURN NEW;
    END IF;
    -- Sans changement de dossier, la propagation attend déjà la ligne : pas de verrou, donc pas d'attente croisée.
    IF TG_OP = 'INSERT' OR NEW.dossier_id IS DISTINCT FROM OLD.dossier_id THEN
        PERFORM 1 FROM dossiers WHERE id = NEW.dossier_id FOR KEY SHARE;
    END IF;
    SELECT visibilite, groupe_acces, cabinet_id, restreint
    INTO v_vis, v_groupe, v_cab, v_rest
    FROM dossiers
    WHERE id = NEW.dossier_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'dossier introuvable pour la ligne fille';
    END IF;
    NEW.visibilite := v_vis;
    NEW.groupe_acces := v_groupe;
    IF TG_TABLE_NAME = 'intercalaire_elements' THEN
        NEW.cabinet_id := v_cab;
    END IF;
    IF TG_TABLE_NAME IN (
        'intercalaires_personnalises',
        'intercalaire_elements',
        'agenda_elements',
        'messages',
        'parties',
        'dossier_instances'
    ) THEN
        NEW.restreint := v_rest;
    END IF;
    IF TG_TABLE_NAME IN (
        'documents',
        'document_versions',
        'repertoires',
        'temps_saisis',
        'brouillons_facture',
        'taux_horaires'
    ) THEN
        NEW.dossier_texte := NEW.dossier_id::text;
    END IF;
    RETURN NEW;
END;
$$;

-- Lien : groupe du dossier restreint, ou intersection si les deux le sont. Depuis un dossier ouvert vers un dossier
-- restreint, l'intersection était vide : les membres eux-mêmes ne voyaient pas le lien.
CREATE OR REPLACE FUNCTION deduire_visibilite_lien()
RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    src_vis TEXT;
    src_groupe UUID;
    src_cab UUID;
    dst_vis TEXT;
    dst_groupe UUID;
    emp TEXT;
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT cabinet_id INTO src_cab FROM dossiers WHERE id = NEW.dossier_id;
        PERFORM verrouiller_acces_cabinet(src_cab);
        PERFORM 1 FROM dossiers WHERE id IN (NEW.dossier_id, NEW.lie_a_id) ORDER BY id FOR KEY SHARE;
    END IF;
    SELECT visibilite, groupe_acces, cabinet_id
    INTO src_vis, src_groupe, src_cab
    FROM dossiers WHERE id = NEW.dossier_id;
    SELECT visibilite, groupe_acces INTO dst_vis, dst_groupe
    FROM dossiers WHERE id = NEW.lie_a_id;
    NEW.cabinet_id := src_cab;
    NEW.lie_restreint := (dst_vis = 'restreint');
    NEW.restreint := (src_vis = 'restreint' OR dst_vis = 'restreint');
    NEW.visibilite := CASE WHEN NEW.restreint THEN 'restreint' ELSE 'public' END;
    IF src_vis = 'restreint' AND dst_vis = 'restreint' THEN
        SELECT empreinte_ensemble(array_agg(utilisateur_texte))
        INTO emp
        FROM (
            SELECT utilisateur_texte FROM dossier_acces WHERE dossier_id = NEW.dossier_id
            INTERSECT
            SELECT utilisateur_texte FROM dossier_acces WHERE dossier_id = NEW.lie_a_id
        ) AS communs;
        NEW.groupe_acces := assurer_groupe_acces(src_cab, coalesce(emp, ''));
    ELSE
        NEW.groupe_acces := coalesce(src_groupe, dst_groupe);
    END IF;
    RETURN NEW;
END;
$$;

UPDATE dossier_liens SET id = id WHERE lie_restreint;

-- Encaissement et dépôt suivent leur facture : même attente, sur elle.
CREATE OR REPLACE FUNCTION deduire_encaissement() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    SELECT cabinet_id, visibilite, groupe_acces
    INTO NEW.cabinet_id, NEW.visibilite, NEW.groupe_acces
    FROM factures
    WHERE id = NEW.facture_id
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'facture introuvable pour l''encaissement';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION deduire_envoi_plateforme() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    SELECT cabinet_id, visibilite, groupe_acces
    INTO NEW.cabinet_id, NEW.visibilite, NEW.groupe_acces
    FROM factures
    WHERE id = NEW.facture_id
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'facture introuvable pour l''envoi plateforme';
    END IF;
    RETURN NEW;
END;
$$;

-- Une diligence facturée reste immuable, sauf ses droits : sans cela, un dossier facturé ne pouvait pas se fermer.
CREATE OR REPLACE FUNCTION figer_diligence_facturee() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.etat = 'facturee' THEN
        IF to_jsonb(NEW) - ARRAY['visibilite', 'groupe_acces'] = to_jsonb(OLD) - ARRAY['visibilite', 'groupe_acces'] THEN
            RETURN NEW;
        END IF;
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

-- Boîte à classer, lue par tout le cabinet : le dossier suggéré n'y figure que s'il est ouvert ; ses membres le
-- reçoivent à part, par son groupe.
ALTER TABLE messages ADD COLUMN suggestion_restreinte BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE messages ADD COLUMN suggestion_groupe UUID REFERENCES groupes_acces (id);

CREATE INDEX messages_suggestion_idx ON messages (suggestion_dossier_id) WHERE suggestion_dossier_id IS NOT NULL;

CREATE FUNCTION deduire_suggestion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.suggestion_dossier_id IS NULL THEN
        NEW.suggestion_restreinte := FALSE;
        NEW.suggestion_groupe := NULL;
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' OR NEW.suggestion_dossier_id IS DISTINCT FROM OLD.suggestion_dossier_id THEN
        PERFORM 1 FROM dossiers WHERE id = NEW.suggestion_dossier_id FOR KEY SHARE;
    END IF;
    SELECT visibilite = 'restreint', groupe_acces
    INTO NEW.suggestion_restreinte, NEW.suggestion_groupe
    FROM dossiers
    WHERE id = NEW.suggestion_dossier_id;
    RETURN NEW;
END;
$$;

CREATE TRIGGER messages_deduit_suggestion
    BEFORE INSERT OR UPDATE OF suggestion_dossier_id, suggestion_groupe, suggestion_restreinte ON messages
    FOR EACH ROW EXECUTE FUNCTION deduire_suggestion();

CREATE FUNCTION propager_visibilite_suggestions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.visibilite IS DISTINCT FROM OLD.visibilite
        OR NEW.groupe_acces IS DISTINCT FROM OLD.groupe_acces THEN
        UPDATE messages SET suggestion_groupe = NEW.groupe_acces
        WHERE suggestion_dossier_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER dossiers_visibilite_suggestions
    AFTER UPDATE OF visibilite, groupe_acces ON dossiers
    FOR EACH ROW EXECUTE FUNCTION propager_visibilite_suggestions();

UPDATE messages AS m SET suggestion_groupe = d.groupe_acces
FROM dossiers AS d
WHERE d.id = m.suggestion_dossier_id AND d.visibilite = 'restreint';

-- Qui a changé les droits de quel dossier, et quand. Jamais synchronisé ni rendu par l'API : l'administrateur n'a pas à
-- apprendre l'existence d'un dossier où il n'entre pas.
CREATE TABLE journal_acces_dossiers (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    dossier_id UUID NOT NULL REFERENCES dossiers (id) ON DELETE RESTRICT,
    auteur_id UUID NOT NULL REFERENCES utilisateurs (id) ON DELETE RESTRICT,
    cible_id UUID REFERENCES utilisateurs (id) ON DELETE RESTRICT,
    operation TEXT NOT NULL,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT journal_acces_dossiers_operation_check
        CHECK (operation IN ('restriction', 'ouverture', 'ajout', 'retrait', 'succession'))
);

CREATE INDEX journal_acces_dossiers_dossier_idx ON journal_acces_dossiers (dossier_id, cree_le);
