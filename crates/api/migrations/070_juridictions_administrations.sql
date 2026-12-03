-- Juridictions et administrations (jalon). Ajouts seulement.
-- L'ancienne contrainte contacts_nature_check (physique|morale) n'est pas élargie :
-- nature_annuaire porte la troisième nature « organisme » ; pour un organisme,
-- nature reste 'morale' (valeur technique compatible avec le CHECK existant).

ALTER TABLE contacts ADD COLUMN nature_annuaire TEXT;
ALTER TABLE contacts ADD COLUMN organisme_genre TEXT;
ALTER TABLE contacts ADD COLUMN organisme_type TEXT;
ALTER TABLE contacts ADD COLUMN referentiel_id TEXT;
ALTER TABLE contacts ADD COLUMN nom_brut TEXT;
ALTER TABLE contacts ADD COLUMN adresse_brute TEXT;
ALTER TABLE contacts ADD COLUMN adresse_normalisee TEXT;
ALTER TABLE contacts ADD COLUMN horaires_bruts TEXT;
ALTER TABLE contacts ADD COLUMN horaires_phrase TEXT;
ALTER TABLE contacts ADD COLUMN telephone_public TEXT;
ALTER TABLE contacts ADD COLUMN email_public TEXT;
ALTER TABLE contacts ADD COLUMN site_public TEXT;
ALTER TABLE contacts ADD COLUMN code_insee_siege TEXT;
ALTER TABLE contacts ADD COLUMN codes_insee_ressort JSONB;
ALTER TABLE contacts ADD COLUMN cour_appel_ressort_id UUID REFERENCES contacts (id) ON DELETE RESTRICT;
ALTER TABLE contacts ADD COLUMN statut_referentiel TEXT;
ALTER TABLE contacts ADD COLUMN designation_proposee TEXT;
ALTER TABLE contacts ADD COLUMN designation_etat TEXT;
ALTER TABLE contacts ADD COLUMN designation_auteur_id UUID REFERENCES utilisateurs (id) ON DELETE RESTRICT;
ALTER TABLE contacts ADD COLUMN designation_le TIMESTAMPTZ;

UPDATE contacts SET nature_annuaire = nature WHERE nature_annuaire IS NULL;

ALTER TABLE contacts ALTER COLUMN nature_annuaire SET NOT NULL;

ALTER TABLE contacts ADD CONSTRAINT contacts_nature_annuaire_check
    CHECK (nature_annuaire IN ('physique', 'morale', 'organisme'));
ALTER TABLE contacts ADD CONSTRAINT contacts_organisme_genre_check
    CHECK (
        organisme_genre IS NULL
        OR organisme_genre IN ('juridiction', 'administration')
    );
ALTER TABLE contacts ADD CONSTRAINT contacts_organisme_coherent_check
    CHECK (
        (
            nature_annuaire <> 'organisme'
            AND organisme_genre IS NULL
            AND organisme_type IS NULL
            AND referentiel_id IS NULL
            AND statut_referentiel IS NULL
        )
        OR (
            nature_annuaire = 'organisme'
            AND organisme_genre IS NOT NULL
            AND organisme_type IS NOT NULL
            AND nature = 'morale'
        )
    );
ALTER TABLE contacts ADD CONSTRAINT contacts_statut_referentiel_check
    CHECK (
        statut_referentiel IS NULL
        OR statut_referentiel IN ('actif', 'retire')
    );
ALTER TABLE contacts ADD CONSTRAINT contacts_designation_etat_check
    CHECK (
        designation_etat IS NULL
        OR designation_etat IN ('proposee', 'validee')
    );

CREATE UNIQUE INDEX contacts_referentiel_cabinet_uidx
    ON contacts (cabinet_id, referentiel_id)
    WHERE referentiel_id IS NOT NULL;

CREATE INDEX contacts_nature_annuaire_idx ON contacts (cabinet_id, nature_annuaire);
CREATE INDEX contacts_organisme_type_idx ON contacts (cabinet_id, organisme_type)
    WHERE nature_annuaire = 'organisme';

CREATE TABLE contact_chambres (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    contact_id UUID NOT NULL REFERENCES contacts (id) ON DELETE RESTRICT,
    nom TEXT NOT NULL,
    email TEXT,
    telephone TEXT,
    note TEXT,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT contact_chambres_nom_check CHECK (length(trim(nom)) > 0)
);

CREATE INDEX contact_chambres_contact_idx ON contact_chambres (contact_id);
CREATE INDEX contact_chambres_cabinet_idx ON contact_chambres (cabinet_id);

CREATE TABLE contact_services (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    contact_id UUID NOT NULL REFERENCES contacts (id) ON DELETE RESTRICT,
    nom TEXT NOT NULL,
    email TEXT,
    telephone TEXT,
    note TEXT,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT contact_services_nom_check CHECK (length(trim(nom)) > 0)
);

CREATE INDEX contact_services_contact_idx ON contact_services (contact_id);
CREATE INDEX contact_services_cabinet_idx ON contact_services (cabinet_id);

CREATE TABLE dossier_instances (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    dossier_id UUID NOT NULL REFERENCES dossiers (id) ON DELETE RESTRICT,
    ordre INT NOT NULL,
    degre TEXT NOT NULL,
    juridiction_contact_id UUID REFERENCES contacts (id) ON DELETE RESTRICT,
    chambre TEXT,
    numero_rg TEXT,
    date_saisine DATE,
    acte_saisine TEXT,
    date_decision DATE,
    nature_decision TEXT,
    sens_decision TEXT,
    a_rapprocher BOOLEAN NOT NULL DEFAULT FALSE,
    texte_origine_juridiction TEXT,
    visibilite TEXT NOT NULL,
    groupe_acces UUID,
    restreint BOOLEAN NOT NULL DEFAULT FALSE,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT dossier_instances_ordre_check CHECK (ordre >= 1),
    CONSTRAINT dossier_instances_degre_check
        CHECK (
            degre IN (
                'premiere_instance',
                'appel',
                'cassation',
                'renvoi_apres_cassation',
                'refere',
                'autre'
            )
        ),
    CONSTRAINT dossier_instances_visibilite_check
        CHECK (visibilite IN ('public', 'restreint')),
    CONSTRAINT dossier_instances_restreint_visibilite
        CHECK (restreint = (visibilite = 'restreint')),
    CONSTRAINT dossier_instances_dossier_ordre UNIQUE (dossier_id, ordre)
);

CREATE TRIGGER dossier_instances_deduit_visibilite
    BEFORE INSERT OR UPDATE ON dossier_instances
    FOR EACH ROW EXECUTE FUNCTION deduire_visibilite_fille();

CREATE FUNCTION propager_visibilite_instances() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.visibilite IS DISTINCT FROM OLD.visibilite
        OR NEW.groupe_acces IS DISTINCT FROM OLD.groupe_acces THEN
        UPDATE dossier_instances
        SET visibilite = NEW.visibilite, groupe_acces = NEW.groupe_acces,
            restreint = (NEW.visibilite = 'restreint'),
            revision = revision + 1
        WHERE dossier_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER dossiers_visibilite_instances
    AFTER UPDATE OF visibilite, groupe_acces ON dossiers
    FOR EACH ROW EXECUTE FUNCTION propager_visibilite_instances();

CREATE INDEX dossier_instances_dossier_idx ON dossier_instances (dossier_id);
CREATE INDEX dossier_instances_cabinet_idx ON dossier_instances (cabinet_id);
CREATE INDEX dossier_instances_juridiction_idx ON dossier_instances (juridiction_contact_id)
    WHERE juridiction_contact_id IS NOT NULL;
CREATE INDEX dossier_instances_rg_idx ON dossier_instances (cabinet_id, numero_rg)
    WHERE numero_rg IS NOT NULL;

CREATE TABLE cabinet_referentiel_prefs (
    cabinet_id UUID PRIMARY KEY REFERENCES cabinets (id) ON DELETE RESTRICT,
    types_administration TEXT[] NOT NULL DEFAULT ARRAY['sie', 'tresorerie', 'urssaf', 'cpam', 'prefecture']::TEXT[],
    departements TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    revision BIGINT NOT NULL DEFAULT 1,
    maj_le TIMESTAMPTZ
);

-- Historique des noms publics (renommage référentiel).
CREATE TABLE contact_noms_historiques (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    contact_id UUID NOT NULL REFERENCES contacts (id) ON DELETE RESTRICT,
    ancien_nom TEXT NOT NULL,
    jusqu_au DATE NOT NULL,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX contact_noms_historiques_contact_idx ON contact_noms_historiques (contact_id);
