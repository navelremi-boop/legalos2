-- Modèles d'arborescence par cabinet et type de dossier (Classeur Documents).
-- Types de dossier élargis ; seed Contentieux / Conseil / Recouvrement / Procédure collective.

ALTER TABLE dossiers DROP CONSTRAINT dossiers_type_dossier_check;
ALTER TABLE dossiers ADD CONSTRAINT dossiers_type_dossier_check
    CHECK (type_dossier IN (
        'contentieux',
        'conseil',
        'recouvrement',
        'procedure_collective',
        'autre'
    ));

CREATE TABLE modeles_arborescence (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    type_dossier TEXT NOT NULL,
    nom TEXT NOT NULL,
    repertoire_pieces_jointes_id UUID NULL,
    repertoire_fusion_id UUID NULL,
    repertoire_import_id UUID NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT modeles_arborescence_cabinet_type UNIQUE (cabinet_id, type_dossier),
    CONSTRAINT modeles_arborescence_type_check CHECK (type_dossier IN (
        'contentieux',
        'conseil',
        'recouvrement',
        'procedure_collective'
    )),
    CONSTRAINT modeles_arborescence_nom_check CHECK (btrim(nom) <> '')
);

CREATE INDEX modeles_arborescence_cabinet_idx ON modeles_arborescence (cabinet_id);

CREATE TABLE modele_sous_chemises (
    id UUID PRIMARY KEY,
    modele_id UUID NOT NULL REFERENCES modeles_arborescence (id) ON DELETE RESTRICT,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    parent_id UUID REFERENCES modele_sous_chemises (id) ON DELETE RESTRICT,
    nom TEXT NOT NULL,
    ordre INTEGER NOT NULL DEFAULT 0,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT modele_sous_chemises_nom_check CHECK (btrim(nom) <> '')
);

CREATE INDEX modele_sous_chemises_modele_idx ON modele_sous_chemises (modele_id);
CREATE INDEX modele_sous_chemises_parent_idx ON modele_sous_chemises (parent_id);

ALTER TABLE modeles_arborescence
    ADD CONSTRAINT modeles_arborescence_pj_fkey
    FOREIGN KEY (repertoire_pieces_jointes_id) REFERENCES modele_sous_chemises (id) ON DELETE RESTRICT;
ALTER TABLE modeles_arborescence
    ADD CONSTRAINT modeles_arborescence_fusion_fkey
    FOREIGN KEY (repertoire_fusion_id) REFERENCES modele_sous_chemises (id) ON DELETE RESTRICT;
ALTER TABLE modeles_arborescence
    ADD CONSTRAINT modeles_arborescence_import_fkey
    FOREIGN KEY (repertoire_import_id) REFERENCES modele_sous_chemises (id) ON DELETE RESTRICT;

-- Lien d'origine pour retrouver une sous-chemise de destination par identifiant de modèle.
ALTER TABLE repertoires
    ADD COLUMN origine_modele_sous_chemise_id UUID
    REFERENCES modele_sous_chemises (id) ON DELETE RESTRICT;

CREATE FUNCTION inserer_modeles_arborescence_cabinet(p_cabinet UUID) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_modele UUID;
    v_proc UUID;
    v_pi UUID;
    v_app UUID;
    v_pieces UUID;
    v_corr UUID;
    v_courriers UUID;
    v_pj UUID;
    v_fact UUID;
    v_notes UUID;
    v_projets UUID;
    v_versions UUID;
    v_infos UUID;
    v_corr_c UUID;
    v_fact_c UUID;
    v_creance UUID;
    v_mise UUID;
    v_proc_r UUID;
    v_inj UUID;
    v_exec UUID;
    v_corr_r UUID;
    v_fact_r UUID;
    v_decl UUID;
    v_proc_pc UUID;
    v_corr_pc UUID;
    v_fact_pc UUID;
BEGIN
    -- Contentieux
    IF NOT EXISTS (
        SELECT 1 FROM modeles_arborescence
        WHERE cabinet_id = p_cabinet AND type_dossier = 'contentieux'
    ) THEN
        v_modele := gen_random_uuid();
        v_proc := gen_random_uuid();
        v_pi := gen_random_uuid();
        v_app := gen_random_uuid();
        v_pieces := gen_random_uuid();
        v_corr := gen_random_uuid();
        v_courriers := gen_random_uuid();
        v_pj := gen_random_uuid();
        v_fact := gen_random_uuid();
        v_notes := gen_random_uuid();
        INSERT INTO modeles_arborescence (id, cabinet_id, type_dossier, nom)
        VALUES (v_modele, p_cabinet, 'contentieux', 'Contentieux');
        INSERT INTO modele_sous_chemises (id, modele_id, cabinet_id, parent_id, nom, ordre) VALUES
            (v_proc, v_modele, p_cabinet, NULL, 'Procédure', 0),
            (v_pi, v_modele, p_cabinet, v_proc, 'Première instance', 0),
            (v_app, v_modele, p_cabinet, v_proc, 'Appel', 1),
            (v_pieces, v_modele, p_cabinet, NULL, 'Pièces', 1),
            (v_corr, v_modele, p_cabinet, NULL, 'Correspondance', 2),
            (v_courriers, v_modele, p_cabinet, v_corr, 'Courriers envoyés', 0),
            (v_pj, v_modele, p_cabinet, v_corr, 'Pièces jointes reçues', 1),
            (v_fact, v_modele, p_cabinet, NULL, 'Facturation', 3),
            (v_notes, v_modele, p_cabinet, NULL, 'Notes internes', 4);
        UPDATE modeles_arborescence
        SET repertoire_pieces_jointes_id = v_pj,
            repertoire_fusion_id = v_proc,
            repertoire_import_id = NULL
        WHERE id = v_modele;
    END IF;

    -- Conseil
    IF NOT EXISTS (
        SELECT 1 FROM modeles_arborescence
        WHERE cabinet_id = p_cabinet AND type_dossier = 'conseil'
    ) THEN
        v_modele := gen_random_uuid();
        v_projets := gen_random_uuid();
        v_versions := gen_random_uuid();
        v_infos := gen_random_uuid();
        v_corr_c := gen_random_uuid();
        v_fact_c := gen_random_uuid();
        INSERT INTO modeles_arborescence (id, cabinet_id, type_dossier, nom)
        VALUES (v_modele, p_cabinet, 'conseil', 'Conseil');
        INSERT INTO modele_sous_chemises (id, modele_id, cabinet_id, parent_id, nom, ordre) VALUES
            (v_projets, v_modele, p_cabinet, NULL, 'Projets d’actes', 0),
            (v_versions, v_modele, p_cabinet, NULL, 'Versions échangées', 1),
            (v_infos, v_modele, p_cabinet, NULL, 'Informations reçues du client', 2),
            (v_corr_c, v_modele, p_cabinet, NULL, 'Correspondance', 3),
            (v_fact_c, v_modele, p_cabinet, NULL, 'Facturation', 4);
        UPDATE modeles_arborescence
        SET repertoire_pieces_jointes_id = v_corr_c,
            repertoire_fusion_id = v_projets,
            repertoire_import_id = NULL
        WHERE id = v_modele;
    END IF;

    -- Recouvrement
    IF NOT EXISTS (
        SELECT 1 FROM modeles_arborescence
        WHERE cabinet_id = p_cabinet AND type_dossier = 'recouvrement'
    ) THEN
        v_modele := gen_random_uuid();
        v_creance := gen_random_uuid();
        v_mise := gen_random_uuid();
        v_proc_r := gen_random_uuid();
        v_inj := gen_random_uuid();
        v_exec := gen_random_uuid();
        v_corr_r := gen_random_uuid();
        v_fact_r := gen_random_uuid();
        INSERT INTO modeles_arborescence (id, cabinet_id, type_dossier, nom)
        VALUES (v_modele, p_cabinet, 'recouvrement', 'Recouvrement');
        INSERT INTO modele_sous_chemises (id, modele_id, cabinet_id, parent_id, nom, ordre) VALUES
            (v_creance, v_modele, p_cabinet, NULL, 'Créance et justificatifs', 0),
            (v_mise, v_modele, p_cabinet, NULL, 'Mise en demeure', 1),
            (v_proc_r, v_modele, p_cabinet, NULL, 'Procédure', 2),
            (v_inj, v_modele, p_cabinet, v_proc_r, 'Injonction de payer', 0),
            (v_exec, v_modele, p_cabinet, v_proc_r, 'Exécution', 1),
            (v_corr_r, v_modele, p_cabinet, NULL, 'Correspondance', 3),
            (v_fact_r, v_modele, p_cabinet, NULL, 'Facturation', 4);
        UPDATE modeles_arborescence
        SET repertoire_pieces_jointes_id = v_corr_r,
            repertoire_fusion_id = v_proc_r,
            repertoire_import_id = NULL
        WHERE id = v_modele;
    END IF;

    -- Procédure collective
    IF NOT EXISTS (
        SELECT 1 FROM modeles_arborescence
        WHERE cabinet_id = p_cabinet AND type_dossier = 'procedure_collective'
    ) THEN
        v_modele := gen_random_uuid();
        v_decl := gen_random_uuid();
        v_proc_pc := gen_random_uuid();
        v_corr_pc := gen_random_uuid();
        v_fact_pc := gen_random_uuid();
        INSERT INTO modeles_arborescence (id, cabinet_id, type_dossier, nom)
        VALUES (v_modele, p_cabinet, 'procedure_collective', 'Procédure collective');
        INSERT INTO modele_sous_chemises (id, modele_id, cabinet_id, parent_id, nom, ordre) VALUES
            (v_decl, v_modele, p_cabinet, NULL, 'Déclaration de créance', 0),
            (v_proc_pc, v_modele, p_cabinet, NULL, 'Procédure', 1),
            (v_corr_pc, v_modele, p_cabinet, NULL, 'Correspondance', 2),
            (v_fact_pc, v_modele, p_cabinet, NULL, 'Facturation', 3);
        UPDATE modeles_arborescence
        SET repertoire_pieces_jointes_id = v_corr_pc,
            repertoire_fusion_id = v_proc_pc,
            repertoire_import_id = NULL
        WHERE id = v_modele;
    END IF;
END;
$$;

CREATE FUNCTION cabinets_modeles_arborescence_apres_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM inserer_modeles_arborescence_cabinet(NEW.id);
    RETURN NEW;
END;
$$;

CREATE TRIGGER cabinets_modeles_arborescence
    AFTER INSERT ON cabinets
    FOR EACH ROW EXECUTE FUNCTION cabinets_modeles_arborescence_apres_insert();

SELECT inserer_modeles_arborescence_cabinet(id) FROM cabinets;
