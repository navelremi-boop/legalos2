-- Comptes : invitation, activation, validité des sessions, limites d'essais (consigne du 27/12/2026, D).
--
-- utilisateurs :
--   * `jamais_active` : invité qui n'a pas encore choisi son mot de passe. Les comptes d'avant ne le sont pas.
--   * `sessions_valides_depuis` : un jeton émis avant cet instant ne se renouvelle plus. Nul : rien à refuser, les
--     jetons d'avant cette migration restent valables.
--   * `email_en_double` : l'e-mail d'un compte plus ancien, aux majuscules et aux espaces près. Rien n'est tranché ni
--     fusionné ; tout compte nouveau est tenu à l'unicité, contre ceux-là aussi.
-- `password_hash` vaut « ! » tant qu'aucun mot de passe n'ouvre le compte (invitation, réinitialisation en cours).

ALTER TABLE utilisateurs ADD COLUMN jamais_active BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE utilisateurs ADD COLUMN sessions_valides_depuis TIMESTAMPTZ;
ALTER TABLE utilisateurs ADD COLUMN email_en_double BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE utilisateurs ADD CONSTRAINT utilisateurs_jamais_active_check CHECK (NOT (jamais_active AND actif));

UPDATE utilisateurs AS u
SET email_en_double = TRUE
WHERE EXISTS (
    SELECT 1 FROM utilisateurs AS ancien
    WHERE lower(btrim(ancien.email)) = lower(btrim(u.email))
      AND (ancien.cree_le, ancien.id) < (u.cree_le, u.id)
);

DO $$
DECLARE
    doubles BIGINT;
BEGIN
    SELECT COUNT(*) INTO doubles FROM utilisateurs WHERE email_en_double;
    IF doubles > 0 THEN
        RAISE WARNING 'comptes : % compte(s) partagent l''e-mail d''un compte plus ancien (utilisateurs.email_en_double), à départager', doubles;
    END IF;
END $$;

CREATE UNIQUE INDEX utilisateurs_email_normalise_unique
    ON utilisateurs (lower(btrim(email))) WHERE NOT email_en_double;

-- Code d'activation en cours, un par compte. Il disparaît quand il a servi. Mot de passe et second facteur choisis à la
-- première étape attendent ici : rien n'atteint le compte avant la confirmation.
CREATE TABLE codes_activation (
    utilisateur_id UUID PRIMARY KEY REFERENCES utilisateurs (id) ON DELETE CASCADE,
    emploi TEXT NOT NULL,
    empreinte TEXT NOT NULL,
    expire_le TIMESTAMPTZ NOT NULL,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    password_hash TEXT,
    totp_secret_chiffre TEXT,
    CONSTRAINT codes_activation_emploi_check CHECK (emploi IN ('invitation', 'reinitialisation')),
    CONSTRAINT codes_activation_choix_check CHECK ((password_hash IS NULL) = (totp_secret_chiffre IS NULL)),
    CONSTRAINT codes_activation_empreinte_unique UNIQUE (empreinte)
);

-- Qui, quoi, sur qui, quand. Ni e-mail, ni code, ni secret.
CREATE TABLE journal_comptes (
    id UUID PRIMARY KEY,
    cabinet_id UUID NOT NULL REFERENCES cabinets (id) ON DELETE RESTRICT,
    auteur_id UUID NOT NULL REFERENCES utilisateurs (id) ON DELETE RESTRICT,
    cible_id UUID NOT NULL REFERENCES utilisateurs (id) ON DELETE RESTRICT,
    operation TEXT NOT NULL,
    cree_le TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT journal_comptes_operation_check CHECK (operation IN (
        'invitation', 'activation', 'mot_de_passe', 'reinitialisation', 'desactivation', 'reactivation',
        'role_administrateur', 'role_collaborateur'
    ))
);

CREATE INDEX journal_comptes_cabinet_idx ON journal_comptes (cabinet_id, cree_le);

-- Essais d'un secret, par compte et par adresse. `cle` est une empreinte : l'adresse n'est pas rangée en clair.
CREATE TABLE essais_secrets (
    cle TEXT PRIMARY KEY,
    echecs INTEGER NOT NULL,
    dernier_le TIMESTAMPTZ NOT NULL,
    bloque_jusqu_le TIMESTAMPTZ
);
