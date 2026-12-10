-- Garde de profondeur dans le déclencheur de cycle des répertoires (085).
-- Au-delà de 1000 niveaux, refuse plutôt qu'une boucle indéfinie.

CREATE OR REPLACE FUNCTION repertoires_parent_meme_dossier() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    parent_dossier UUID;
    courant UUID;
    profondeur INTEGER := 0;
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
        profondeur := profondeur + 1;
        IF profondeur > 1000 THEN
            RAISE EXCEPTION 'arborescence trop profonde (plus de 1000 niveaux)';
        END IF;
        IF courant = NEW.id THEN
            RAISE EXCEPTION 'déplacement dans sa propre descendance';
        END IF;
        SELECT parent_id INTO courant FROM repertoires WHERE id = courant;
    END LOOP;
    RETURN NEW;
END;
$$;
