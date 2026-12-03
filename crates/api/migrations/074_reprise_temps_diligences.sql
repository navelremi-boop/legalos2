-- Reprise des temps saisis vers le registre des diligences. Ajouts seulement.
-- temps_saisis reste ; une diligence par ligne, même identifiant, origine « reprise ».

ALTER TABLE diligences
    ADD COLUMN temps_id UUID REFERENCES temps_saisis (id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX diligences_temps_id_uidx ON diligences (temps_id)
    WHERE temps_id IS NOT NULL;

CREATE FUNCTION reprendre_temps_diligences() RETURNS void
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
            WHEN b.facture_ok THEN 'facturee'
            WHEN b.id IS NOT NULL THEN 'reservee'
            ELSE 'libre'
        END,
        CASE
            WHEN b.facture_ok THEN NULL
            WHEN b.id IS NOT NULL THEN b.id
            ELSE NULL
        END,
        CASE
            WHEN b.facture_ok THEN b.id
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
            bf.id,
            bf.numero,
            EXISTS (SELECT 1 FROM factures f WHERE f.id = bf.id) AS facture_ok
        FROM brouillons_facture bf
        WHERE bf.temps_id = t.id
        ORDER BY
            CASE WHEN bf.numero IS NOT NULL THEN 0 ELSE 1 END,
            bf.cree_le DESC
        LIMIT 1
    ) b ON TRUE
    ON CONFLICT (id) DO NOTHING;
END;
$$;

SELECT reprendre_temps_diligences();
