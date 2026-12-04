-- Reprise : les brouillons temps J8 sans ligne `factures` (numero nul) deviennent
-- des factures statut brouillon (même id), pour que `brouillon_id` (FK factures)
-- puisse réserver correctement les diligences reprises.

CREATE OR REPLACE FUNCTION reprendre_temps_diligences() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO factures (
        id,
        cabinet_id,
        dossier_id,
        type,
        statut,
        numero,
        montant_ht_centimes,
        montant_tva_centimes,
        montant_ttc_centimes,
        taux_tva_bp
    )
    SELECT
        bf.id,
        bf.cabinet_id,
        bf.dossier_id,
        'facture',
        'brouillon',
        NULL,
        bf.ht_centimes,
        0,
        bf.ht_centimes,
        2000
    FROM brouillons_facture bf
    WHERE bf.numero IS NULL
      AND NOT EXISTS (SELECT 1 FROM factures f WHERE f.id = bf.id)
    ON CONFLICT (id) DO NOTHING;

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
