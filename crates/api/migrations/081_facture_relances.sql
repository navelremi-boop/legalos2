-- Relances de facture (PLAN Facturation, suite) : historique par facture, envoi via la file SMTP après validation.

CREATE TABLE facture_relances (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    facture_id UUID NOT NULL REFERENCES factures (id) ON DELETE RESTRICT,
    niveau INTEGER NOT NULL,
    modele_id UUID REFERENCES modeles_message (id) ON DELETE SET NULL,
    envoi_id UUID NOT NULL REFERENCES file_envoi (id) ON DELETE RESTRICT,
    destinataire TEXT NOT NULL,
    objet TEXT NOT NULL,
    auteur_id UUID NOT NULL REFERENCES utilisateurs (id) ON DELETE RESTRICT,
    idempotence_cle TEXT NOT NULL,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT facture_relances_niveau_check CHECK (niveau >= 1),
    CONSTRAINT facture_relances_destinataire_non_vide CHECK (btrim(destinataire) <> ''),
    CONSTRAINT facture_relances_objet_non_vide CHECK (btrim(objet) <> ''),
    CONSTRAINT facture_relances_facture_niveau UNIQUE (facture_id, niveau),
    CONSTRAINT facture_relances_idempotence UNIQUE (cabinet_id, idempotence_cle)
);

CREATE INDEX facture_relances_facture_idx ON facture_relances (facture_id, cree_le);
