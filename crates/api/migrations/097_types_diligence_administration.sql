-- Types de diligence administrés par le cabinet. Une diligence supprimée ne laisse pas de ligne : l'emploi d'un type se
-- marque donc sur le type, à la première diligence, et ne s'efface plus.
ALTER TABLE types_diligence ADD COLUMN utilise BOOLEAN NOT NULL DEFAULT FALSE;
-- NULL : actif, ou archivé à une date inconnue.
ALTER TABLE types_diligence ADD COLUMN archive_le TIMESTAMPTZ;

-- Reprise : types des diligences, et types remplacés sur une diligence, que le journal nomme.
UPDATE types_diligence AS t
SET utilise = TRUE
WHERE EXISTS (SELECT 1 FROM diligences AS d WHERE d.type_id = t.id)
   OR EXISTS (
        SELECT 1 FROM journal_modifications AS j
        WHERE j.table_cible = 'diligences' AND j.champ = 'type_id' AND j.cabinet_id = t.cabinet_id
          AND t.id::text IN (j.valeur_remplacee, j.valeur_appliquee)
   );

CREATE FUNCTION marquer_type_diligence_utilise() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE types_diligence SET utilise = TRUE WHERE id = NEW.type_id AND NOT utilise;
    RETURN NULL;
END;
$$;

CREATE TRIGGER diligences_marquent_leur_type
    AFTER INSERT OR UPDATE OF type_id ON diligences
    FOR EACH ROW EXECUTE FUNCTION marquer_type_diligence_utilise();

CREATE FUNCTION proteger_type_diligence() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.utilise OR OLD.code = 'temps_passe' THEN
            RAISE EXCEPTION 'type de diligence utilise ou reserve : suppression refusee';
        END IF;
        RETURN OLD;
    END IF;
    IF NEW.code <> OLD.code THEN
        RAISE EXCEPTION 'code d''un type de diligence immuable';
    END IF;
    IF OLD.utilise AND NOT NEW.utilise THEN
        RAISE EXCEPTION 'emploi d''un type de diligence immuable';
    END IF;
    IF (OLD.utilise OR OLD.code = 'temps_passe')
        AND (NEW.unite <> OLD.unite OR NEW.categorie <> OLD.categorie) THEN
        RAISE EXCEPTION 'type de diligence utilise ou reserve : unite et categorie immuables';
    END IF;
    IF OLD.code = 'temps_passe' AND NOT NEW.actif THEN
        RAISE EXCEPTION 'temps passe : jamais archive';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER types_diligence_proteges
    BEFORE UPDATE OR DELETE ON types_diligence
    FOR EACH ROW EXECUTE FUNCTION proteger_type_diligence();
