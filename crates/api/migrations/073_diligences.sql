-- Diligences : types par cabinet et registre par dossier. Ajouts seulement.
-- temps_saisis reste en place (reprise idempotente, lecture seule jusqu'à J13).

CREATE TABLE types_diligence (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    code TEXT NOT NULL,
    categorie TEXT NOT NULL,
    libelle TEXT NOT NULL,
    unite TEXT NOT NULL,
    prix_defaut_centimes BIGINT NOT NULL DEFAULT 0,
    actif BOOLEAN NOT NULL DEFAULT TRUE,
    systeme BOOLEAN NOT NULL DEFAULT FALSE,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT types_diligence_cabinet_code UNIQUE (cabinet_id, code),
    CONSTRAINT types_diligence_categorie_check CHECK (
        categorie IN ('honoraires', 'frais', 'debours')
    ),
    CONSTRAINT types_diligence_unite_check CHECK (
        unite IN ('heure', 'forfait', 'page', 'envoi', 'km', 'unite', 'acte')
    ),
    CONSTRAINT types_diligence_code_check CHECK (btrim(code) <> ''),
    CONSTRAINT types_diligence_libelle_check CHECK (btrim(libelle) <> '')
);

CREATE INDEX types_diligence_cabinet_idx ON types_diligence (cabinet_id);

CREATE FUNCTION inserer_types_diligence_cabinet(p_cabinet UUID) RETURNS void
LANGUAGE sql AS $$
    INSERT INTO types_diligence (
        id, cabinet_id, code, categorie, libelle, unite, prix_defaut_centimes, systeme
    )
    SELECT gen_random_uuid(), p_cabinet, v.code, v.categorie, v.libelle, v.unite, v.prix, v.systeme
    FROM (VALUES
        ('temps_passe', 'honoraires', 'temps passé', 'heure', 0::bigint, TRUE),
        ('forfait', 'honoraires', 'forfait', 'forfait', 0::bigint, FALSE),
        ('resultat', 'honoraires', 'résultat', 'forfait', 0::bigint, FALSE),
        ('remise', 'honoraires', 'remise', 'forfait', 0::bigint, FALSE),
        ('copies', 'frais', 'copies', 'page', 15::bigint, FALSE),
        ('frais_postaux', 'frais', 'frais postaux', 'envoi', 0::bigint, FALSE),
        ('indemnites_km', 'frais', 'indemnités kilométriques', 'km', 0::bigint, FALSE),
        ('traduction', 'frais', 'traduction', 'page', 0::bigint, FALSE),
        ('frais_divers', 'frais', 'frais divers', 'unite', 0::bigint, FALSE),
        ('droit_plaidoirie', 'debours', 'droit de plaidoirie', 'acte', 1300::bigint, FALSE),
        ('droit_appel', 'debours', 'droit d''appel', 'acte', 22500::bigint, FALSE),
        ('frais_greffe', 'debours', 'frais de greffe', 'acte', 0::bigint, FALSE),
        ('commissaire_justice', 'debours', 'commissaire de justice', 'acte', 0::bigint, FALSE),
        ('publicite_legale', 'debours', 'publicité légale', 'acte', 0::bigint, FALSE),
        ('debours_divers', 'debours', 'débours divers', 'unite', 0::bigint, FALSE)
    ) AS v(code, categorie, libelle, unite, prix, systeme)
    ON CONFLICT (cabinet_id, code) DO NOTHING;
$$;

CREATE FUNCTION cabinets_types_diligence_apres_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM inserer_types_diligence_cabinet(NEW.id);
    RETURN NEW;
END;
$$;

CREATE TRIGGER cabinets_types_diligence
    AFTER INSERT ON cabinets
    FOR EACH ROW EXECUTE FUNCTION cabinets_types_diligence_apres_insert();

SELECT inserer_types_diligence_cabinet(id) FROM cabinets;

CREATE TABLE diligences (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    dossier_id UUID NOT NULL REFERENCES dossiers (id) ON DELETE RESTRICT,
    date_diligence TEXT NOT NULL,
    intervenant_id UUID NOT NULL REFERENCES utilisateurs (id) ON DELETE RESTRICT,
    description TEXT NOT NULL DEFAULT '',
    type_id UUID NOT NULL REFERENCES types_diligence (id) ON DELETE RESTRICT,
    -- Quantité : minutes pour le temps passé ; sinon nombre à trois décimales (stocké en millièmes).
    quantite_milli BIGINT NOT NULL,
    prix_unitaire_centimes BIGINT NOT NULL,
    montant_ht_centimes BIGINT NOT NULL,
    facturable BOOLEAN NOT NULL DEFAULT TRUE,
    etat TEXT NOT NULL DEFAULT 'libre',
    brouillon_id UUID REFERENCES brouillons_facture (id) ON DELETE RESTRICT,
    facture_id UUID REFERENCES factures (id) ON DELETE RESTRICT,
    origine TEXT NOT NULL DEFAULT 'saisie',
    auteur_id UUID NOT NULL REFERENCES utilisateurs (id) ON DELETE RESTRICT,
    historique TEXT,
    visibilite TEXT NOT NULL,
    groupe_acces UUID,
    revision BIGINT NOT NULL DEFAULT 1,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    modifie_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT diligences_date_check CHECK (date_diligence ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
    CONSTRAINT diligences_quantite_check CHECK (quantite_milli <> 0),
    CONSTRAINT diligences_etat_check CHECK (etat IN ('libre', 'reservee', 'facturee')),
    CONSTRAINT diligences_origine_check CHECK (
        origine IN ('saisie', 'chronometre', 'mail', 'reprise')
    ),
    CONSTRAINT diligences_visibilite_check CHECK (visibilite IN ('public', 'restreint')),
    CONSTRAINT diligences_etat_brouillon CHECK (
        (etat = 'libre' AND brouillon_id IS NULL AND facture_id IS NULL)
        OR (etat = 'reservee' AND brouillon_id IS NOT NULL AND facture_id IS NULL)
        OR (etat = 'facturee' AND facture_id IS NOT NULL)
    )
);

CREATE INDEX diligences_dossier_idx ON diligences (dossier_id);
CREATE INDEX diligences_cabinet_idx ON diligences (cabinet_id);
CREATE INDEX diligences_type_idx ON diligences (type_id);
CREATE INDEX diligences_etat_idx ON diligences (cabinet_id, etat);

CREATE TRIGGER diligences_deduit_visibilite
    BEFORE INSERT OR UPDATE ON diligences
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
    END IF;
    RETURN NEW;
END;
$$;

-- Diligence facturée : immuable (comme une facture validée).
CREATE FUNCTION figer_diligence_facturee() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.etat = 'facturee' THEN
        RAISE EXCEPTION 'diligence facturee immuable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER diligences_immuables
    BEFORE UPDATE ON diligences
    FOR EACH ROW
    EXECUTE FUNCTION figer_diligence_facturee();
