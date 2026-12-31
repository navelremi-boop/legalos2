-- Plateforme agréée : file des envois, états du dépôt, règlements datés et transmis (consigne du 27/12/2026, B et C ;
-- complément du 29/12/2026, C).
--
-- `file_plateforme` : une ligne par envoi, écrite dans la transaction qui le demande, exécutée par
-- `crates/api/src/file_plateforme.rs`. Côté serveur seulement, jamais synchronisée.
--   * `etat` : `en_attente` ; `transmise`, la plateforme a reçu l'envoi ; `refusee`, elle l'a refusé ou rejeté ensuite.
--   * `erreur` : code technique de la dernière tentative, jamais le motif de la plateforme.
--   * `prochaine_lecture_le` : dépôt transmis sur lequel la plateforme ne s'est pas encore prononcée.
--   * un règlement n'a pas de clé ici : la sienne est dans `facture_encaissements`.

CREATE TABLE file_plateforme (
    id UUID PRIMARY KEY,
    rang BIGINT GENERATED ALWAYS AS IDENTITY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    facture_id UUID NOT NULL REFERENCES factures (id) ON DELETE RESTRICT,
    genre TEXT NOT NULL,
    cle_idempotence TEXT,
    encaissement_id UUID REFERENCES facture_encaissements (id) ON DELETE RESTRICT,
    etat TEXT NOT NULL DEFAULT 'en_attente',
    tentatives INTEGER NOT NULL DEFAULT 0,
    prochaine_tentative_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reserve_jusqu_le TIMESTAMPTZ,
    erreur TEXT,
    lectures INTEGER NOT NULL DEFAULT 0,
    prochaine_lecture_le TIMESTAMPTZ,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    transmise_le TIMESTAMPTZ,
    CONSTRAINT file_plateforme_genre_check CHECK (genre IN ('depot', 'e_reporting', 'reglement')),
    CONSTRAINT file_plateforme_etat_check CHECK (etat IN ('en_attente', 'transmise', 'refusee')),
    CONSTRAINT file_plateforme_reglement_check CHECK (
        (genre = 'reglement') = (encaissement_id IS NOT NULL)
        AND (genre = 'reglement') = (cle_idempotence IS NULL)
    ),
    CONSTRAINT file_plateforme_lecture_check
        CHECK (prochaine_lecture_le IS NULL OR (genre = 'depot' AND etat = 'transmise')),
    CONSTRAINT file_plateforme_cle_unique UNIQUE (cle_idempotence),
    CONSTRAINT file_plateforme_encaissement_unique UNIQUE (encaissement_id)
);

-- Un seul dépôt en cours ou abouti par facture ; un dépôt refusé laisse la place à une nouvelle demande.
CREATE UNIQUE INDEX file_plateforme_un_depot_par_facture
    ON file_plateforme (facture_id) WHERE genre <> 'reglement' AND etat <> 'refusee';
CREATE INDEX file_plateforme_a_envoyer
    ON file_plateforme (prochaine_tentative_le, rang) WHERE etat = 'en_attente';
CREATE INDEX file_plateforme_facture_idx ON file_plateforme (facture_id, rang);
CREATE INDEX file_plateforme_a_relire
    ON file_plateforme (prochaine_lecture_le) WHERE prochaine_lecture_le IS NOT NULL;

-- `deposee` s'ajoute aux états admis : reçue par la plateforme, qui ne s'est pas prononcée.
ALTER TABLE factures DROP CONSTRAINT factures_statut_pa_check;
ALTER TABLE factures ADD CONSTRAINT factures_statut_pa_check
    CHECK (statut_pa IS NULL OR statut_pa IN ('acceptee', 'rejetee', 'a_deposer', 'deposee'));
ALTER TABLE factures ADD COLUMN statut_pa_motif TEXT;
ALTER TABLE factures ADD COLUMN statut_pa_le TIMESTAMPTZ;

-- Règlements. Ceux d'avant cette migration gardent une date nulle (« non enregistrée ») et ne sont pas retransmis.
--   * `debours_centimes` : part du règlement hors TVA, le reste est au taux de la facture (F18).
--   * `transmission` : nulle quand le règlement n'a pas à partir.
ALTER TABLE facture_encaissements ADD COLUMN date_reglement DATE;
ALTER TABLE facture_encaissements ADD COLUMN debours_centimes BIGINT;
ALTER TABLE facture_encaissements ADD COLUMN transmission TEXT;
ALTER TABLE facture_encaissements ADD COLUMN transmission_motif TEXT;
ALTER TABLE facture_encaissements ADD CONSTRAINT facture_encaissements_transmission_check
    CHECK (transmission IS NULL OR transmission IN ('a_transmettre', 'transmis', 'refuse'));

-- Provisions imputées sur la facture : elles réduisent son reste dû, sur le poste comme sur le serveur.
ALTER TABLE factures ADD COLUMN provisions_imputees_centimes BIGINT NOT NULL DEFAULT 0;

UPDATE factures AS f
SET provisions_imputees_centimes = i.total
FROM (
    SELECT facture_finale_id, SUM(montant_impute_centimes)::bigint AS total
    FROM facture_provisions_imputees
    GROUP BY facture_finale_id
) AS i
WHERE i.facture_finale_id = f.id;

CREATE FUNCTION cumuler_provisions_imputees() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE factures
    SET provisions_imputees_centimes = provisions_imputees_centimes + NEW.montant_impute_centimes
    WHERE id = NEW.facture_finale_id;
    RETURN NEW;
END;
$$;

CREATE TRIGGER facture_provisions_imputees_cumul
    AFTER INSERT ON facture_provisions_imputees
    FOR EACH ROW EXECUTE FUNCTION cumuler_provisions_imputees();

CREATE INDEX factures_origine_idx ON factures (facture_origine_id) WHERE facture_origine_id IS NOT NULL;
