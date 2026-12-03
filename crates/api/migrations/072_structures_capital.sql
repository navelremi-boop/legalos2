-- Structures et capital : états datés, catégories de titres, participations.
-- Ajouts seulement.

ALTER TABLE contacts ADD COLUMN regime_vote TEXT;
ALTER TABLE contacts ADD COLUMN regime_vote_texte TEXT;
ALTER TABLE contacts ADD CONSTRAINT contacts_regime_vote_check
    CHECK (
        regime_vote IS NULL
        OR regime_vote IN ('legal', 'statutaire')
    );

CREATE TABLE capital_etats (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    societe_id UUID NOT NULL REFERENCES contacts (id) ON DELETE RESTRICT,
    date_effet TEXT NOT NULL,
    montant_centimes BIGINT NOT NULL,
    monnaie TEXT NOT NULL DEFAULT 'EUR',
    capital_variable BOOLEAN NOT NULL DEFAULT FALSE,
    nature_titres TEXT NOT NULL,
    source TEXT,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT capital_etats_date_check CHECK (date_effet ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
    CONSTRAINT capital_etats_montant_check CHECK (montant_centimes >= 0),
    CONSTRAINT capital_etats_nature_check CHECK (
        nature_titres IN ('parts_sociales', 'actions')
    ),
    CONSTRAINT capital_etats_unique_date UNIQUE (societe_id, date_effet)
);

CREATE INDEX capital_etats_societe_idx ON capital_etats (societe_id);
CREATE INDEX capital_etats_cabinet_idx ON capital_etats (cabinet_id);

CREATE TABLE categories_titres (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    capital_etat_id UUID NOT NULL REFERENCES capital_etats (id) ON DELETE RESTRICT,
    libelle TEXT NOT NULL,
    nombre_titres BIGINT NOT NULL,
    voix_par_titre INTEGER NOT NULL DEFAULT 1,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT categories_titres_libelle_check CHECK (btrim(libelle) <> ''),
    CONSTRAINT categories_titres_nombre_check CHECK (nombre_titres >= 0),
    CONSTRAINT categories_titres_voix_check CHECK (voix_par_titre >= 0),
    CONSTRAINT categories_titres_unique_libelle UNIQUE (capital_etat_id, libelle)
);

CREATE INDEX categories_titres_etat_idx ON categories_titres (capital_etat_id);

CREATE TABLE participation_groupes (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    societe_id UUID NOT NULL REFERENCES contacts (id) ON DELETE RESTRICT,
    genre TEXT NOT NULL,
    nombre_titres BIGINT NOT NULL,
    categorie_libelle TEXT NOT NULL,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT participation_groupes_genre_check CHECK (
        genre IN ('demembrement', 'indivision')
    ),
    CONSTRAINT participation_groupes_nombre_check CHECK (nombre_titres > 0),
    CONSTRAINT participation_groupes_libelle_check CHECK (btrim(categorie_libelle) <> '')
);

CREATE INDEX participation_groupes_societe_idx ON participation_groupes (societe_id);

CREATE TABLE participations (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    societe_id UUID NOT NULL REFERENCES contacts (id) ON DELETE RESTRICT,
    detenteur_id UUID NOT NULL REFERENCES contacts (id) ON DELETE RESTRICT,
    categorie_libelle TEXT NOT NULL,
    nombre_titres BIGINT NOT NULL,
    mode TEXT NOT NULL,
    groupe_id UUID REFERENCES participation_groupes (id) ON DELETE RESTRICT,
    date_entree TEXT NOT NULL,
    date_sortie TEXT,
    origine TEXT NOT NULL DEFAULT 'autre',
    source TEXT,
    note TEXT,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT participations_distinct CHECK (societe_id <> detenteur_id),
    CONSTRAINT participations_libelle_check CHECK (btrim(categorie_libelle) <> ''),
    CONSTRAINT participations_nombre_check CHECK (nombre_titres > 0),
    CONSTRAINT participations_mode_check CHECK (
        mode IN (
            'pleine_propriete',
            'nue_propriete',
            'usufruit',
            'indivision'
        )
    ),
    CONSTRAINT participations_origine_check CHECK (
        origine IN (
            'souscription',
            'cession',
            'donation',
            'succession',
            'apport',
            'autre'
        )
    ),
    CONSTRAINT participations_date_entree_check CHECK (
        date_entree ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    ),
    CONSTRAINT participations_date_sortie_check CHECK (
        date_sortie IS NULL
        OR (
            date_sortie ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
            AND date_sortie > date_entree
        )
    ),
    CONSTRAINT participations_groupe_mode_check CHECK (
        (groupe_id IS NULL AND mode = 'pleine_propriete')
        OR (
            groupe_id IS NOT NULL
            AND mode IN ('nue_propriete', 'usufruit', 'indivision')
        )
    )
);

CREATE INDEX participations_societe_idx ON participations (societe_id);
CREATE INDEX participations_detenteur_idx ON participations (detenteur_id);
CREATE INDEX participations_groupe_idx ON participations (groupe_id);
CREATE INDEX participations_cabinet_idx ON participations (cabinet_id);
