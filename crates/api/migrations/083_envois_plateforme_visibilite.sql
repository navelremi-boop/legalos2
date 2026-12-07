-- Visibilité des dépôts PA, copiée de la facture, pour un flux sans jointure (Tableau de bord).

ALTER TABLE envois_plateforme ADD COLUMN cabinet_id UUID;
ALTER TABLE envois_plateforme ADD COLUMN visibilite TEXT;
ALTER TABLE envois_plateforme ADD COLUMN groupe_acces UUID;

UPDATE envois_plateforme AS e
SET cabinet_id = f.cabinet_id, visibilite = f.visibilite, groupe_acces = f.groupe_acces
FROM factures AS f
WHERE f.id = e.facture_id;

ALTER TABLE envois_plateforme ALTER COLUMN cabinet_id SET NOT NULL;
ALTER TABLE envois_plateforme ALTER COLUMN visibilite SET NOT NULL;

ALTER TABLE envois_plateforme ADD CONSTRAINT envois_plateforme_cabinet_fk
    FOREIGN KEY (cabinet_id) REFERENCES cabinets (id) ON DELETE RESTRICT;

ALTER TABLE envois_plateforme ADD CONSTRAINT envois_plateforme_visibilite_check
    CHECK (visibilite IN ('public', 'restreint'));

CREATE FUNCTION deduire_envoi_plateforme() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_cab UUID;
    v_vis TEXT;
    v_groupe UUID;
BEGIN
    SELECT cabinet_id, visibilite, groupe_acces
    INTO v_cab, v_vis, v_groupe
    FROM factures
    WHERE id = NEW.facture_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'facture introuvable pour l''envoi plateforme';
    END IF;
    NEW.cabinet_id := v_cab;
    NEW.visibilite := v_vis;
    NEW.groupe_acces := v_groupe;
    RETURN NEW;
END;
$$;

CREATE TRIGGER envois_plateforme_deduit_visibilite
    BEFORE INSERT OR UPDATE OF facture_id ON envois_plateforme
    FOR EACH ROW EXECUTE FUNCTION deduire_envoi_plateforme();

CREATE FUNCTION propager_visibilite_envois_plateforme() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.visibilite IS DISTINCT FROM OLD.visibilite
        OR NEW.groupe_acces IS DISTINCT FROM OLD.groupe_acces THEN
        UPDATE envois_plateforme
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces
        WHERE facture_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER factures_visibilite_envois_plateforme
    AFTER UPDATE OF visibilite, groupe_acces ON factures
    FOR EACH ROW EXECUTE FUNCTION propager_visibilite_envois_plateforme();
