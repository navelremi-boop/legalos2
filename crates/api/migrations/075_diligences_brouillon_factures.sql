-- Les brouillons préparés depuis les diligences sont des lignes de `factures`
-- (statut brouillon). Les réservations héritées de `brouillons_facture` (J8)
-- sans ligne correspondante dans `factures` repassent libres : le brouillon
-- temps reste jusqu'à J13 ; le registre diligences ne référence plus que `factures`.

UPDATE diligences
SET
    etat = 'libre',
    brouillon_id = NULL,
    revision = revision + 1,
    modifie_le = NOW()
WHERE etat = 'reservee'
  AND brouillon_id IS NOT NULL
  AND NOT EXISTS (
      SELECT 1 FROM factures f WHERE f.id = diligences.brouillon_id
  );

ALTER TABLE diligences
    DROP CONSTRAINT diligences_brouillon_id_fkey;

ALTER TABLE diligences
    ADD CONSTRAINT diligences_brouillon_id_fkey
    FOREIGN KEY (brouillon_id) REFERENCES factures (id) ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION reprendre_temps_diligences() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO diligences (
        id,
        cabinet_id,
        dossier_id,
        date_diligence,
        intervenant_id,
        description,
        type_id,
        quantite_milli,
        prix_unitaire_centimes,
        montant_ht_centimes,
        facturable,
        etat,
        brouillon_id,
        facture_id,
        origine,
        auteur_id,
        historique,
        visibilite,
        groupe_acces,
        revision,
        temps_id,
        cree_le,
        modifie_le
    )
    SELECT
        t.id,
        t.cabinet_id,
        t.dossier_id,
        to_char((t.cree_le AT TIME ZONE 'Europe/Paris')::date, 'YYYY-MM-DD'),
        t.intervenant_id,
        t.libelle,
        td.id,
        (t.minutes::bigint * 1000),
        t.taux_centimes_heure,
        t.ht_centimes,
        TRUE,
        CASE
            WHEN b.statut = 'validee' THEN 'facturee'
            WHEN b.statut = 'brouillon' THEN 'reservee'
            ELSE 'libre'
        END,
        CASE
            WHEN b.statut = 'brouillon' THEN b.facture_id
            ELSE NULL
        END,
        CASE
            WHEN b.statut = 'validee' THEN b.facture_id
            ELSE NULL
        END,
        'reprise',
        t.intervenant_id,
        NULL,
        t.visibilite,
        t.groupe_acces,
        1,
        t.id,
        t.cree_le,
        t.cree_le
    FROM temps_saisis t
    JOIN types_diligence td
        ON td.cabinet_id = t.cabinet_id
       AND td.code = 'temps_passe'
    LEFT JOIN LATERAL (
        SELECT
            f.id AS facture_id,
            f.statut
        FROM brouillons_facture bf
        INNER JOIN factures f ON f.id = bf.id
        WHERE bf.temps_id = t.id
        ORDER BY
            CASE WHEN f.statut = 'validee' THEN 0 ELSE 1 END,
            bf.cree_le DESC
        LIMIT 1
    ) b ON TRUE
    ON CONFLICT (id) DO NOTHING;
END;
$$;
