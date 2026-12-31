-- Une ligne du journal peut nommer un autre dossier que le sien : un lien, une diligence déplacée. Le journal d'un
-- dossier ouvert descend chez tout le cabinet : la ligne porte donc les droits du plus fermé des deux dossiers, à
-- l'écriture comme après un changement de droits de l'un ou de l'autre (relecture du 31/12/2026).

ALTER TABLE journal_modifications ADD COLUMN autre_dossier_id UUID REFERENCES dossiers (id);

CREATE INDEX journal_modifications_autre_dossier_idx ON journal_modifications (autre_dossier_id)
    WHERE autre_dossier_id IS NOT NULL;
CREATE INDEX journal_modifications_autre_groupe_idx ON journal_modifications (groupe_acces)
    WHERE autre_dossier_id IS NOT NULL;

-- Droits de ce qui nomme deux dossiers : le groupe du seul fermé, ou leurs membres communs si les deux le sont.
CREATE FUNCTION droits_communs(p_un UUID, p_autre UUID, OUT o_visibilite TEXT, OUT o_groupe UUID)
LANGUAGE plpgsql AS $$
DECLARE
    un dossiers%ROWTYPE;
    autre dossiers%ROWTYPE;
    emp TEXT;
BEGIN
    SELECT * INTO un FROM dossiers WHERE id = p_un;
    SELECT * INTO autre FROM dossiers WHERE id = p_autre;
    IF un.visibilite = 'restreint' AND autre.visibilite = 'restreint' THEN
        SELECT empreinte_ensemble(array_agg(utilisateur_texte))
        INTO emp
        FROM (
            SELECT utilisateur_texte FROM dossier_acces WHERE dossier_id = p_un
            INTERSECT
            SELECT utilisateur_texte FROM dossier_acces WHERE dossier_id = p_autre
        ) AS communs;
        o_visibilite := 'restreint';
        o_groupe := assurer_groupe_acces(un.cabinet_id, coalesce(emp, ''));
    ELSIF un.visibilite = 'restreint' OR autre.visibilite = 'restreint' THEN
        o_visibilite := 'restreint';
        o_groupe := coalesce(un.groupe_acces, autre.groupe_acces);
    ELSE
        o_visibilite := 'public';
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION deduire_visibilite_lien()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    SELECT cabinet_id INTO NEW.cabinet_id FROM dossiers WHERE id = NEW.dossier_id;
    IF TG_OP = 'INSERT' THEN
        PERFORM verrouiller_acces_cabinet(NEW.cabinet_id);
        PERFORM 1 FROM dossiers WHERE id IN (NEW.dossier_id, NEW.lie_a_id) ORDER BY id FOR KEY SHARE;
    END IF;
    SELECT visibilite = 'restreint' INTO NEW.lie_restreint FROM dossiers WHERE id = NEW.lie_a_id;
    SELECT o_visibilite, o_groupe
    INTO NEW.visibilite, NEW.groupe_acces
    FROM droits_communs(NEW.dossier_id, NEW.lie_a_id);
    NEW.restreint := (NEW.visibilite = 'restreint');
    RETURN NEW;
END;
$$;

CREATE FUNCTION deduire_visibilite_journal_autre_dossier()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.autre_dossier_id IS NULL THEN
        SELECT id INTO NEW.autre_dossier_id
        FROM dossiers
        WHERE cabinet_id = NEW.cabinet_id AND id::text = NEW.valeur_appliquee;
        IF NOT FOUND THEN
            RETURN NEW;
        END IF;
    END IF;
    IF TG_OP = 'INSERT' THEN
        PERFORM verrouiller_acces_cabinet(NEW.cabinet_id);
        PERFORM 1 FROM dossiers WHERE id = NEW.autre_dossier_id FOR KEY SHARE;
    END IF;
    SELECT o_visibilite, o_groupe
    INTO NEW.visibilite, NEW.groupe_acces
    FROM droits_communs(NEW.dossier_id, NEW.autre_dossier_id);
    RETURN NEW;
END;
$$;

-- Après `journal_deduit_visibilite`, par l'ordre des noms : il pose les droits du seul dossier de la ligne.
CREATE TRIGGER journal_deduit_visibilite_autre_dossier
    BEFORE INSERT OR UPDATE ON journal_modifications
    FOR EACH ROW
    WHEN ((NEW.table_cible = 'dossier_liens' AND NEW.champ = 'lie_a_id')
        OR (NEW.table_cible = 'diligences' AND NEW.champ = 'dossier_id'))
    EXECUTE FUNCTION deduire_visibilite_journal_autre_dossier();

CREATE FUNCTION propager_visibilite_journal_autre_dossier() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.visibilite IS DISTINCT FROM OLD.visibilite
        OR NEW.groupe_acces IS DISTINCT FROM OLD.groupe_acces THEN
        UPDATE journal_modifications SET groupe_acces = NEW.groupe_acces
        WHERE autre_dossier_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER dossiers_visibilite_journal_autre_dossier
    AFTER UPDATE OF visibilite, groupe_acces ON dossiers
    FOR EACH ROW EXECUTE FUNCTION propager_visibilite_journal_autre_dossier();

-- Un groupe tenu par une ligne du journal sert encore : ses membres restent.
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
      AND NOT EXISTS (SELECT 1 FROM dossier_liens WHERE groupe_acces = g.id)
      AND NOT EXISTS (
          SELECT 1 FROM journal_modifications WHERE groupe_acces = g.id AND autre_dossier_id IS NOT NULL
      );
END;
$$;

UPDATE journal_modifications SET id = id
WHERE (table_cible = 'dossier_liens' AND champ = 'lie_a_id')
   OR (table_cible = 'diligences' AND champ = 'dossier_id');
