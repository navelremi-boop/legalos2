//! Comptes du cabinet (consigne du 27/12/2026, D) : invitation, activation, mot de passe, réinitialisation, rôle,
//! désactivation.
//!
//! Une opération d'administrateur prend le verrou des comptes du cabinet, relit son droit dessous, puis verrouille le
//! compte visé avant son code. Une activation prend le compte, puis relit le code : celui qu'une réinitialisation, une
//! nouvelle invitation ou une désactivation vient d'éteindre ne sert plus.

use axum::http::StatusCode;
use sqlx::{PgConnection, Postgres, Transaction};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::auth::essais::{self, Adresse};
use crate::auth::jwt::{AccessClaims, Porteur};
use crate::auth::password::{self, exiger_mot_de_passe};
use crate::auth::secours;
use crate::auth::service::{
    code_totp_juste, emettre_jetons, normaliser_email, poste_utilisable, session_ouverte, valider,
    verifier_code, TotpResult, UtilisateurRow,
};
use crate::auth::totp;
use crate::droits::compte_ouvert;
use crate::error::ApiError;
use crate::routes::collaborateurs::exiger_administrateur;
use crate::routes::identite::{valider_identite, Identite};
use crate::routes::membres_dossier;
use crate::state::AppState;

const GROUPES: usize = 5;
const TAILLE_GROUPE: usize = 5;
const EMAIL_MAX: usize = 200;

pub struct CodeEmis {
    pub utilisateur_id: Uuid,
    pub email: String,
    pub role: String,
    pub code: String,
    pub expire_le: String,
}

pub struct SecondFacteur {
    pub secret_base32: String,
    pub uri: String,
}

pub struct CompteActive {
    pub email: String,
    pub codes_secours: Vec<String>,
}

pub enum Facteur {
    Totp(String),
    Secours(String),
}

#[derive(sqlx::FromRow)]
struct Cible {
    id: Uuid,
    email: String,
    role: String,
    actif: bool,
    jamais_active: bool,
}

fn erreur_base(_: sqlx::Error) -> ApiError {
    ApiError::internal("Comptes")
}

fn code_refuse() -> ApiError {
    ApiError::unauthorized("Code d'activation inconnu, déjà utilisé ou échu")
}

// ---------------------------------------------------------------------------------------------
// Opérations de l'administrateur
// ---------------------------------------------------------------------------------------------

async fn ouvrir_operation(
    state: &AppState,
    claims: &AccessClaims,
) -> Result<Transaction<'static, Postgres>, ApiError> {
    let mut tx = state.pool.begin().await.map_err(erreur_base)?;
    crate::verrous::verrouiller_texte(&mut tx, &format!("comptes:{}", claims.cabinet_id))
        .await
        .map_err(erreur_base)?;
    exiger_administrateur(&mut *tx, claims).await?;
    Ok(tx)
}

async fn verrouiller_cible(
    tx: &mut PgConnection,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
) -> Result<Cible, ApiError> {
    sqlx::query_as::<_, Cible>(
        "SELECT id, email, role, actif, jamais_active FROM utilisateurs \
         WHERE id = $1 AND cabinet_id = $2 FOR NO KEY UPDATE",
    )
    .bind(utilisateur_id)
    .bind(cabinet_id)
    .fetch_optional(tx)
    .await
    .map_err(erreur_base)?
    .ok_or_else(|| ApiError::not_found("Utilisateur introuvable"))
}

/// Le cabinet garde un administrateur qui peut se connecter : ni invité, ni désactivé, ni en attente de son code.
async fn exiger_autre_administrateur(
    tx: &mut PgConnection,
    cabinet_id: Uuid,
    cible: &Cible,
) -> Result<(), ApiError> {
    if cible.role != "administrateur" || !cible.actif {
        return Ok(());
    }
    let reste = sqlx::query_scalar::<_, bool>(concat!(
        "SELECT EXISTS (SELECT 1 FROM utilisateurs u WHERE u.cabinet_id = $1 AND u.id <> $2 \
         AND u.role = 'administrateur' AND ",
        compte_ouvert!("u"),
        ")"
    ))
    .bind(cabinet_id)
    .bind(cible.id)
    .fetch_one(tx)
    .await
    .map_err(erreur_base)?;
    if reste {
        Ok(())
    } else {
        Err(ApiError::conflict(
            "Le cabinet doit garder un administrateur actif",
        ))
    }
}

pub fn exiger_role(role: &str) -> Result<(), ApiError> {
    if matches!(role, "administrateur" | "collaborateur") {
        Ok(())
    } else {
        Err(ApiError::bad_request("Rôle inconnu"))
    }
}

fn exiger_email(email: &str) -> Result<(), ApiError> {
    if !email.is_ascii() {
        return Err(ApiError::bad_request(
            "E-mail invalide : lettres sans accent et signes courants seulement",
        ));
    }
    let forme = email.split_once('@').is_some_and(|(nom, domaine)| {
        !nom.is_empty() && !domaine.is_empty() && !domaine.contains('@')
    });
    if !forme
        || email.len() > EMAIL_MAX
        || email.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(ApiError::bad_request("E-mail invalide"));
    }
    Ok(())
}

/// L'utilisateur existe tout de suite, inactif et sans mot de passe utilisable.
pub(crate) async fn inviter(
    state: &AppState,
    claims: &AccessClaims,
    email: &str,
    role: &str,
    identite: &Identite,
) -> Result<CodeEmis, ApiError> {
    let email = normaliser_email(email);
    let mut tx = ouvrir_operation(state, claims).await?;
    exiger_email(&email)?;
    exiger_role(role)?;
    if identite.prenom.is_none() || identite.nom.is_none() {
        return Err(ApiError::bad_request("Prénom et nom requis"));
    }
    valider_identite(identite)?;
    let cible = sqlx::query_as::<_, Cible>(
        r#"
        INSERT INTO utilisateurs (
            id, cabinet_id, email, password_hash, role, actif, jamais_active,
            civilite, prenom, nom, qualite, barreau, toque
        )
        VALUES ($1, $2, $3, $4, $5, FALSE, TRUE, $6, $7, $8, $9, $10, $11)
        RETURNING id, email, role, actif, jamais_active
        "#,
    )
    .bind(Uuid::now_v7())
    .bind(claims.cabinet_id)
    .bind(&email)
    .bind(password::INUTILISABLE)
    .bind(role)
    .bind(identite.civilite.as_deref())
    .bind(identite.prenom.as_deref())
    .bind(identite.nom.as_deref())
    .bind(identite.qualite.as_deref())
    .bind(identite.barreau.as_deref())
    .bind(identite.toque.as_deref())
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| {
        // Le même refus que l'e-mail soit connu ici ou dans un autre cabinet.
        if e.as_database_error()
            .is_some_and(|e| e.is_unique_violation())
        {
            ApiError::conflict("Cette adresse e-mail ne peut pas être invitée")
        } else {
            erreur_base(e)
        }
    })?;
    let emis = emettre_code(state, &mut tx, cible, "invitation").await?;
    journaliser(&mut tx, claims, emis.utilisateur_id, "invitation").await?;
    valider(tx).await?;
    Ok(emis)
}

pub async fn reinviter(
    state: &AppState,
    claims: &AccessClaims,
    utilisateur_id: Uuid,
) -> Result<CodeEmis, ApiError> {
    let mut tx = ouvrir_operation(state, claims).await?;
    let cible = verrouiller_cible(&mut tx, claims.cabinet_id, utilisateur_id).await?;
    if !cible.jamais_active {
        return Err(ApiError::conflict("Ce compte a déjà été activé"));
    }
    let emis = emettre_code(state, &mut tx, cible, "invitation").await?;
    journaliser(&mut tx, claims, utilisateur_id, "invitation").await?;
    valider(tx).await?;
    Ok(emis)
}

/// Mot de passe, second facteur, codes de secours et sessions tombent tout de suite ; un code d'activation les remplace.
pub async fn reinitialiser(
    state: &AppState,
    claims: &AccessClaims,
    utilisateur_id: Uuid,
) -> Result<CodeEmis, ApiError> {
    let mut tx = ouvrir_operation(state, claims).await?;
    let cible = verrouiller_cible(&mut tx, claims.cabinet_id, utilisateur_id).await?;
    if cible.jamais_active {
        return Err(ApiError::conflict(
            "Ce compte n'a jamais été activé : l'invitation se renouvelle",
        ));
    }
    if !cible.actif {
        return Err(ApiError::conflict("Ce compte est désactivé"));
    }
    exiger_autre_administrateur(&mut tx, claims.cabinet_id, &cible).await?;
    sqlx::query(
        "UPDATE utilisateurs SET password_hash = $2, totp_secret_chiffre = NULL, \
         sessions_valides_depuis = clock_timestamp() WHERE id = $1",
    )
    .bind(utilisateur_id)
    .bind(password::INUTILISABLE)
    .execute(&mut *tx)
    .await
    .map_err(erreur_base)?;
    secours::retirer(&mut tx, utilisateur_id).await?;
    let emis = emettre_code(state, &mut tx, cible, "reinitialisation").await?;
    journaliser(&mut tx, claims, utilisateur_id, "reinitialisation").await?;
    valider(tx).await?;
    Ok(emis)
}

/// Les sessions tombent, le code en attente s'éteint. Le successeur reçoit les dossiers restreints que le départ laisserait
/// sans membre actif ; sans successeur, l'administrateur n'en apprend que le nombre. Sans effet sur un compte déjà fermé,
/// sauf cette transmission.
pub async fn desactiver(
    state: &AppState,
    claims: &AccessClaims,
    utilisateur_id: Uuid,
    successeur_id: Option<Uuid>,
) -> Result<(), ApiError> {
    let mut tx = ouvrir_operation(state, claims).await?;
    let cible = verrouiller_cible(&mut tx, claims.cabinet_id, utilisateur_id).await?;
    exiger_autre_administrateur(&mut tx, claims.cabinet_id, &cible).await?;
    membres_dossier::verrouiller_droits_du_cabinet(&mut tx, claims.cabinet_id).await?;
    let seuls = membres_dossier::dossiers_sans_autre_membre(&mut tx, utilisateur_id).await?;
    match successeur_id {
        Some(successeur) => {
            if successeur == utilisateur_id
                || !membres_dossier::sont_actifs(&mut tx, claims.cabinet_id, &[successeur]).await?
            {
                return Err(ApiError::bad_request(
                    "Le successeur doit être un autre utilisateur actif du cabinet",
                ));
            }
            membres_dossier::transmettre(&mut tx, claims, &seuls, successeur).await?;
        }
        None if cible.actif && !seuls.is_empty() => {
            return Err(successeur_requis(seuls.len()));
        }
        None => {}
    }
    let code_eteint = sqlx::query("DELETE FROM codes_activation WHERE utilisateur_id = $1")
        .bind(utilisateur_id)
        .execute(&mut *tx)
        .await
        .map_err(erreur_base)?
        .rows_affected()
        > 0;
    if cible.actif {
        sqlx::query(
            "UPDATE utilisateurs SET actif = FALSE, sessions_valides_depuis = clock_timestamp() WHERE id = $1",
        )
        .bind(utilisateur_id)
        .execute(&mut *tx)
        .await
        .map_err(erreur_base)?;
    }
    if cible.actif || code_eteint {
        journaliser(&mut tx, claims, utilisateur_id, "desactivation").await?;
    }
    valider(tx).await
}

fn successeur_requis(dossiers: usize) -> ApiError {
    let pluriel = if dossiers > 1 { "s" } else { "" };
    ApiError::with_code(
        StatusCode::CONFLICT,
        "successeur_requis",
        format!(
            "Ce collaborateur est le seul membre actif de {dossiers} dossier{pluriel} restreint{pluriel} : \
             désignez un successeur, qui en recevra l'accès"
        ),
    )
}

pub async fn reactiver(
    state: &AppState,
    claims: &AccessClaims,
    utilisateur_id: Uuid,
) -> Result<(), ApiError> {
    let mut tx = ouvrir_operation(state, claims).await?;
    let cible = verrouiller_cible(&mut tx, claims.cabinet_id, utilisateur_id).await?;
    if cible.jamais_active {
        return Err(ApiError::conflict(
            "Ce compte n'a jamais été activé : l'invitation se renouvelle",
        ));
    }
    if !cible.actif {
        sqlx::query("UPDATE utilisateurs SET actif = TRUE WHERE id = $1")
            .bind(utilisateur_id)
            .execute(&mut *tx)
            .await
            .map_err(erreur_base)?;
        journaliser(&mut tx, claims, utilisateur_id, "reactivation").await?;
    }
    valider(tx).await
}

pub async fn changer_role(
    state: &AppState,
    claims: &AccessClaims,
    utilisateur_id: Uuid,
    role: &str,
) -> Result<(), ApiError> {
    let mut tx = ouvrir_operation(state, claims).await?;
    exiger_role(role)?;
    let cible = verrouiller_cible(&mut tx, claims.cabinet_id, utilisateur_id).await?;
    if cible.role != role {
        exiger_autre_administrateur(&mut tx, claims.cabinet_id, &cible).await?;
        sqlx::query("UPDATE utilisateurs SET role = $2 WHERE id = $1")
            .bind(utilisateur_id)
            .bind(role)
            .execute(&mut *tx)
            .await
            .map_err(erreur_base)?;
        let operation = if role == "administrateur" {
            "role_administrateur"
        } else {
            "role_collaborateur"
        };
        journaliser(&mut tx, claims, utilisateur_id, operation).await?;
    }
    valider(tx).await
}

/// Remplace le code du compte, et avec lui l'activation commencée. Le clair n'est que dans la valeur de retour.
async fn emettre_code(
    state: &AppState,
    tx: &mut PgConnection,
    cible: Cible,
    emploi: &str,
) -> Result<CodeEmis, ApiError> {
    let code = secours::tirer_code(GROUPES, TAILLE_GROUPE);
    let empreinte = empreinte_code(state, &code).ok_or_else(|| ApiError::internal("Comptes"))?;
    let expire_le = sqlx::query_scalar::<_, String>(
        r#"
        INSERT INTO codes_activation (utilisateur_id, emploi, empreinte, expire_le)
        VALUES ($1, $2, $3, NOW() + INTERVAL '72 hours')
        ON CONFLICT (utilisateur_id) DO UPDATE SET
            emploi = EXCLUDED.emploi,
            empreinte = EXCLUDED.empreinte,
            expire_le = EXCLUDED.expire_le,
            cree_le = NOW(),
            password_hash = NULL,
            totp_secret_chiffre = NULL
        RETURNING to_char(expire_le AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
        "#,
    )
    .bind(cible.id)
    .bind(emploi)
    .bind(empreinte)
    .fetch_one(tx)
    .await
    .map_err(erreur_base)?;
    Ok(CodeEmis {
        utilisateur_id: cible.id,
        email: cible.email,
        role: cible.role,
        code,
        expire_le,
    })
}

fn empreinte_code(state: &AppState, saisie: &str) -> Option<String> {
    let canonique = secours::normaliser_longueur(saisie, GROUPES * TAILLE_GROUPE)?;
    Some(secours::empreinte(&state.totp_cipher_key, &canonique))
}

async fn journaliser(
    tx: &mut PgConnection,
    claims: &AccessClaims,
    cible_id: Uuid,
    operation: &'static str,
) -> Result<(), ApiError> {
    ecrire_journal(tx, claims.cabinet_id, claims.sub, cible_id, operation).await
}

async fn ecrire_journal(
    tx: &mut PgConnection,
    cabinet_id: Uuid,
    auteur_id: Uuid,
    cible_id: Uuid,
    operation: &'static str,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO journal_comptes (id, cabinet_id, auteur_id, cible_id, operation) VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::now_v7())
    .bind(cabinet_id)
    .bind(auteur_id)
    .bind(cible_id)
    .bind(operation)
    .execute(tx)
    .await
    .map_err(erreur_base)?;
    tracing::info!(cabinet = %cabinet_id, auteur = %auteur_id, cible = %cible_id, operation, "opération sur un compte");
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------------------------

async fn compte_du_code(
    executeur: impl sqlx::PgExecutor<'_>,
    empreinte: &str,
) -> Result<Option<Uuid>, ApiError> {
    sqlx::query_scalar(
        "SELECT utilisateur_id FROM codes_activation WHERE empreinte = $1 AND expire_le > NOW()",
    )
    .bind(empreinte)
    .fetch_optional(executeur)
    .await
    .map_err(erreur_base)
}

/// Première étape : le mot de passe choisi et un secret neuf attendent avec le code. Recommencer les remplace.
pub async fn choisir_mot_de_passe(
    state: &AppState,
    adresse: &Adresse,
    code: &str,
    mot_de_passe: &str,
) -> Result<SecondFacteur, ApiError> {
    exiger_mot_de_passe(mot_de_passe)?;
    essais::compter_adresse(state, adresse).await?;
    let empreinte = empreinte_code(state, code).ok_or_else(code_refuse)?;
    if compte_du_code(&state.pool, &empreinte).await?.is_none() {
        return Err(code_refuse());
    }
    let hash =
        password::hash_password(mot_de_passe).map_err(|_| ApiError::internal("mot de passe"))?;
    let secret_base32 = totp::generer_secret_base32();
    let secret_chiffre =
        totp::chiffrer_secret_totp(secret_base32.as_bytes(), &state.totp_cipher_key)
            .map_err(|_| ApiError::internal("secret TOTP"))?;
    let email = sqlx::query_scalar::<_, String>(
        r#"
        UPDATE codes_activation AS c
        SET password_hash = $2, totp_secret_chiffre = $3
        FROM utilisateurs AS u
        WHERE c.empreinte = $1 AND c.expire_le > NOW() AND u.id = c.utilisateur_id
        RETURNING u.email
        "#,
    )
    .bind(&empreinte)
    .bind(hash)
    .bind(secret_chiffre)
    .fetch_optional(&state.pool)
    .await
    .map_err(erreur_base)?
    .ok_or_else(code_refuse)?;
    essais::oublier_adresse(state, adresse).await?;
    Ok(SecondFacteur {
        uri: crate::install::uri_otpauth(&email, &secret_base32),
        secret_base32,
    })
}

#[derive(sqlx::FromRow)]
struct Attente {
    password_hash: Option<String>,
    totp_secret_chiffre: Option<String>,
    email: String,
    cabinet_id: Uuid,
}

/// Seconde étape : le premier code du second facteur ouvre le compte et consomme le code d'activation.
pub async fn confirmer_activation(
    state: &AppState,
    adresse: &Adresse,
    code: &str,
    code_totp: &str,
) -> Result<CompteActive, ApiError> {
    essais::compter_adresse(state, adresse).await?;
    let empreinte = empreinte_code(state, code).ok_or_else(code_refuse)?;
    let id = compte_du_code(&state.pool, &empreinte)
        .await?
        .ok_or_else(code_refuse)?;
    essais::compter_compte(state, id).await?;

    let mut tx = state.pool.begin().await.map_err(erreur_base)?;
    sqlx::query("SELECT 1 FROM utilisateurs WHERE id = $1 FOR NO KEY UPDATE")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(erreur_base)?;
    let attente = sqlx::query_as::<_, Attente>(
        "SELECT c.password_hash, c.totp_secret_chiffre, u.email, u.cabinet_id \
         FROM codes_activation c JOIN utilisateurs u ON u.id = c.utilisateur_id \
         WHERE c.empreinte = $1 AND c.expire_le > NOW()",
    )
    .bind(&empreinte)
    .fetch_optional(&mut *tx)
    .await
    .map_err(erreur_base)?
    .ok_or_else(code_refuse)?;
    let (Some(hash), Some(secret)) = (attente.password_hash, attente.totp_secret_chiffre) else {
        return Err(ApiError::bad_request("Choisissez d'abord un mot de passe"));
    };
    if !verifier_code(state, &secret, &attente.email, code_totp)? {
        return Err(ApiError::unauthorized("Code TOTP invalide"));
    }
    sqlx::query(
        "UPDATE utilisateurs SET password_hash = $2, totp_secret_chiffre = $3, actif = TRUE, jamais_active = FALSE \
         WHERE id = $1",
    )
    .bind(id)
    .bind(hash)
    .bind(secret)
    .execute(&mut *tx)
    .await
    .map_err(erreur_base)?;
    sqlx::query("DELETE FROM codes_activation WHERE utilisateur_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(erreur_base)?;
    let codes_secours = secours::remplacer(&mut tx, id, &state.totp_cipher_key).await?;
    ecrire_journal(&mut tx, attente.cabinet_id, id, id, "activation").await?;
    valider(tx).await?;
    essais::oublier_compte(state, id).await?;
    essais::oublier_adresse(state, adresse).await?;
    Ok(CompteActive {
        email: attente.email,
        codes_secours,
    })
}

// ---------------------------------------------------------------------------------------------
// Mot de passe et codes de secours, par leur titulaire
// ---------------------------------------------------------------------------------------------

fn session_fermee() -> ApiError {
    ApiError::unauthorized("Session expirée ou invalide")
}

async fn facteur_juste(
    state: &AppState,
    tx: &mut PgConnection,
    user: &UtilisateurRow,
    facteur: Option<&Facteur>,
) -> Result<bool, ApiError> {
    match facteur {
        Some(Facteur::Totp(code)) => code_totp_juste(state, user, code),
        Some(Facteur::Secours(code)) => {
            secours::consommer(tx, user.id, code, &state.totp_cipher_key).await
        }
        None => Ok(true),
    }
}

/// Le porteur prouve qu'il est le titulaire : mot de passe et second facteur, dès que le compte en a un ou que le cabinet
/// l'exige. Rend la transaction où son compte est verrouillé ; `oublier_essais` après sa validation.
async fn exiger_titulaire(
    state: &AppState,
    adresse: &Adresse,
    claims: &AccessClaims,
    mot_de_passe: &str,
    facteur: Option<&Facteur>,
) -> Result<(Transaction<'static, Postgres>, UtilisateurRow), ApiError> {
    if !poste_utilisable(&state.pool, claims.poste_id, claims.sub).await? {
        return Err(session_fermee());
    }
    let mut tx = state.pool.begin().await.map_err(erreur_base)?;
    let lu = session_ouverte(&mut tx, claims.sub, Some(claims.emission()))
        .await?
        .ok_or_else(session_fermee)?;
    valider(tx).await?;
    // Un code de secours remplace un second facteur, il n'en tient pas lieu quand le compte n'en a jamais eu.
    if lu.totp_secret_chiffre.is_none() && (lu.totp_obligatoire || facteur.is_some()) {
        return Err(ApiError::bad_request("Second facteur non configuré"));
    }
    if lu.totp_secret_chiffre.is_some() && facteur.is_none() {
        return Err(ApiError::bad_request("Second facteur requis"));
    }
    essais::compter_compte(state, lu.id).await?;
    essais::compter_adresse(state, adresse).await?;
    let juste = password::verify_password(mot_de_passe, &lu.password_hash);

    let mut tx = state.pool.begin().await.map_err(erreur_base)?;
    let user = session_ouverte(&mut tx, claims.sub, Some(claims.emission()))
        .await?
        .filter(|u| u.password_hash == lu.password_hash)
        .ok_or_else(session_fermee)?;
    if !juste || !facteur_juste(state, &mut tx, &user, facteur).await? {
        // 403 : le compte est celui du jeton ; seule l'opération est refusée, la session continue.
        return Err(ApiError::forbidden("Mot de passe ou code incorrect"));
    }
    Ok((tx, user))
}

async fn oublier_essais(
    state: &AppState,
    adresse: &Adresse,
    utilisateur_id: Uuid,
) -> Result<(), ApiError> {
    essais::oublier_compte(state, utilisateur_id).await?;
    essais::oublier_adresse(state, adresse).await
}

/// Un code de secours vaut second facteur au changement de mot de passe : en obtenir demande donc le mot de passe et un
/// code TOTP, jamais un autre code de secours.
pub async fn regenerer_codes_secours(
    state: &AppState,
    adresse: &Adresse,
    claims: &AccessClaims,
    mot_de_passe: &str,
    code_totp: String,
) -> Result<Vec<String>, ApiError> {
    let facteur = Facteur::Totp(code_totp);
    let (mut tx, user) =
        exiger_titulaire(state, adresse, claims, mot_de_passe, Some(&facteur)).await?;
    let codes = secours::remplacer(&mut tx, user.id, &state.totp_cipher_key).await?;
    valider(tx).await?;
    oublier_essais(state, adresse, user.id).await?;
    Ok(codes)
}

/// Toutes les sessions tombent ; les jetons rendus sont les premiers de la suivante.
pub async fn changer_mot_de_passe(
    state: &AppState,
    adresse: &Adresse,
    claims: &AccessClaims,
    ancien: &str,
    nouveau: &str,
    facteur: Option<&Facteur>,
) -> Result<TotpResult, ApiError> {
    exiger_mot_de_passe(nouveau)?;
    let (mut tx, user) = exiger_titulaire(state, adresse, claims, ancien, facteur).await?;
    let hash = password::hash_password(nouveau).map_err(|_| ApiError::internal("mot de passe"))?;
    let emis_le = sqlx::query_scalar::<_, OffsetDateTime>(
        "UPDATE utilisateurs SET password_hash = $2, sessions_valides_depuis = clock_timestamp() WHERE id = $1 \
         RETURNING sessions_valides_depuis",
    )
    .bind(user.id)
    .bind(hash)
    .fetch_one(&mut *tx)
    .await
    .map_err(erreur_base)?;
    let porteur = Porteur {
        utilisateur_id: user.id,
        cabinet_id: user.cabinet_id,
        poste_id: claims.poste_id,
        emis_le,
    };
    let jetons = emettre_jetons(state, &mut tx, &porteur).await?;
    journaliser(&mut tx, claims, user.id, "mot_de_passe").await?;
    valider(tx).await?;
    oublier_essais(state, adresse, user.id).await?;
    Ok(jetons)
}
