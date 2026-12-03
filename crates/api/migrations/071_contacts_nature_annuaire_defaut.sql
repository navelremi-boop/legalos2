-- Si nature_annuaire est omis à l'INSERT, reprendre nature (physique|morale).
-- Met à jour la reprise des parties (057) qui créait des contacts sans cette colonne.

CREATE OR REPLACE FUNCTION contacts_nature_annuaire_defaut()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.nature_annuaire IS NULL THEN
        NEW.nature_annuaire := NEW.nature;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS contacts_nature_annuaire_defaut_trg ON contacts;
CREATE TRIGGER contacts_nature_annuaire_defaut_trg
    BEFORE INSERT OR UPDATE OF nature, nature_annuaire ON contacts
    FOR EACH ROW
    EXECUTE FUNCTION contacts_nature_annuaire_defaut();

CREATE OR REPLACE FUNCTION reprendre_parties_intervenants() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO contacts (id, cabinet_id, nature, nature_annuaire, nom, type_client, a_completer, revision)
    SELECT
        gen_random_uuid(),
        src.cabinet_id,
        src.nature,
        src.nature,
        src.nom,
        CASE WHEN src.nature = 'morale' THEN 'professionnel' ELSE 'particulier' END,
        TRUE,
        1
    FROM (
        SELECT DISTINCT ON (p.cabinet_id, normaliser_nom_contact(p.nom))
            p.cabinet_id,
            nature_depuis_nom(p.nom) AS nature,
            p.nom
        FROM parties p
        WHERE NOT EXISTS (
            SELECT 1
            FROM contacts c
            WHERE c.cabinet_id = p.cabinet_id
              AND normaliser_nom_contact(c.nom) = normaliser_nom_contact(p.nom)
        )
        ORDER BY p.cabinet_id, normaliser_nom_contact(p.nom), p.id
    ) src;

    INSERT INTO dossier_intervenants (
        id, cabinet_id, dossier_id, contact_id, qualite_id, partie_id, visibilite, groupe_acces, revision
    )
    SELECT
        gen_random_uuid(),
        p.cabinet_id,
        p.dossier_id,
        choisi.contact_id,
        q.id,
        p.id,
        d.visibilite,
        d.groupe_acces,
        1
    FROM parties p
    JOIN dossiers d ON d.id = p.dossier_id
    JOIN qualites q
        ON q.cabinet_id = p.cabinet_id
       AND q.code = CASE p.role
            WHEN 'client' THEN 'client'
            WHEN 'adversaire' THEN 'adversaire'
            WHEN 'confrere' THEN 'avocat'
            ELSE 'autre'
        END
    JOIN LATERAL (
        SELECT COALESCE(
            p.contact_id,
            (
                SELECT c.id
                FROM contacts c
                WHERE c.cabinet_id = p.cabinet_id
                  AND normaliser_nom_contact(c.nom) = normaliser_nom_contact(p.nom)
                ORDER BY c.cree_le, c.id
                LIMIT 1
            )
        ) AS contact_id
    ) choisi ON TRUE
    WHERE choisi.contact_id IS NOT NULL
      AND NOT EXISTS (
          SELECT 1 FROM dossier_intervenants i WHERE i.partie_id = p.id
      );
END;
$$;
