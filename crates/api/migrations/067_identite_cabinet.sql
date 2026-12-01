-- Identité du cabinet pour la facturation (vendeur du Factur-X et du PDF). Ajouts seulement.
-- Aucune valeur par défaut : tant qu'un champ n'est pas saisi, il reste NULL et la validation d'une facture est refusée.
-- Une ligne par cabinet, créée vide avec le cabinet ; l'écriture passe par l'API (rôle administrateur).

CREATE TABLE identite_cabinet (
    cabinet_id UUID PRIMARY KEY REFERENCES cabinets (id) ON DELETE RESTRICT,
    denomination TEXT,
    forme_juridique TEXT,
    siren TEXT,
    numero_tva TEXT,
    adresse_ligne TEXT,
    code_postal TEXT,
    ville TEXT,
    pays TEXT,
    iban TEXT,
    bic TEXT,
    delai_paiement_jours INTEGER,
    mentions_paiement TEXT,
    revision BIGINT NOT NULL DEFAULT 1,
    modifie_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    -- Indicateur « identité complète » : tous les champs exigés d'un vendeur sont renseignés. Colonne ordinaire
    -- tenue par un déclencheur, et non colonne générée : la réplication logique de PostgreSQL 16 ne publie pas les
    -- colonnes générées, PowerSync ne verrait jamais ses changements. Il descend vers les postes à la place du
    -- détail (qui reste sur le serveur, IBAN compris).
    complete BOOLEAN NOT NULL DEFAULT FALSE,
    CONSTRAINT identite_cabinet_textes_check CHECK (
        (denomination IS NULL OR (denomination = btrim(denomination) AND length(denomination) BETWEEN 1 AND 200))
        AND (forme_juridique IS NULL OR (forme_juridique = btrim(forme_juridique) AND length(forme_juridique) BETWEEN 1 AND 100))
        AND (adresse_ligne IS NULL OR (adresse_ligne = btrim(adresse_ligne) AND length(adresse_ligne) BETWEEN 1 AND 300))
        AND (code_postal IS NULL OR (code_postal = btrim(code_postal) AND length(code_postal) BETWEEN 1 AND 12))
        AND (ville IS NULL OR (ville = btrim(ville) AND length(ville) BETWEEN 1 AND 100))
        AND (mentions_paiement IS NULL OR (mentions_paiement = btrim(mentions_paiement) AND length(mentions_paiement) BETWEEN 1 AND 1000))
    ),
    CONSTRAINT identite_cabinet_siren_check CHECK (siren IS NULL OR siren ~ '^[0-9]{9}$'),
    CONSTRAINT identite_cabinet_tva_check CHECK (numero_tva IS NULL OR numero_tva ~ '^[A-Z]{2}[A-Z0-9]{2,12}$'),
    CONSTRAINT identite_cabinet_pays_check CHECK (pays IS NULL OR pays ~ '^[A-Z]{2}$'),
    CONSTRAINT identite_cabinet_iban_check CHECK (iban IS NULL OR iban ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$'),
    CONSTRAINT identite_cabinet_bic_check CHECK (bic IS NULL OR bic ~ '^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$'),
    CONSTRAINT identite_cabinet_delai_check CHECK (delai_paiement_jours IS NULL OR delai_paiement_jours BETWEEN 0 AND 365)
);

CREATE FUNCTION identite_cabinet_calculer_complete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.complete := NEW.denomination IS NOT NULL
        AND NEW.forme_juridique IS NOT NULL
        AND NEW.siren IS NOT NULL
        AND NEW.numero_tva IS NOT NULL
        AND NEW.adresse_ligne IS NOT NULL
        AND NEW.code_postal IS NOT NULL
        AND NEW.ville IS NOT NULL
        AND NEW.pays IS NOT NULL
        AND NEW.iban IS NOT NULL
        AND NEW.bic IS NOT NULL
        AND NEW.delai_paiement_jours IS NOT NULL;
    RETURN NEW;
END;
$$;

CREATE TRIGGER identite_cabinet_complete
    BEFORE INSERT OR UPDATE ON identite_cabinet
    FOR EACH ROW EXECUTE FUNCTION identite_cabinet_calculer_complete();

INSERT INTO identite_cabinet (cabinet_id) SELECT id FROM cabinets;

CREATE FUNCTION cabinets_identite_apres_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO identite_cabinet (cabinet_id) VALUES (NEW.id) ON CONFLICT (cabinet_id) DO NOTHING;
    RETURN NEW;
END;
$$;

CREATE TRIGGER cabinets_identite
    AFTER INSERT ON cabinets
    FOR EACH ROW EXECUTE FUNCTION cabinets_identite_apres_insert();
