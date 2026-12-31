//! Droit d'un utilisateur sur un dossier (§ 3.1) : seul endroit de l'API qui en décide. La liste des membres se tient
//! dans `routes/membres_dossier.rs`. Et droit de changer les droits d'autrui, qui demande une session encore ouverte.
//!
//! Dossier absent, d'un autre cabinet ou restreint hors `dossier_acces` : un seul et même 404, sans rien révéler (règle
//! de l'architecte du 20/10/2026, étendue à toute l'API le 22/10/2026), au rejeu comme à la première demande. Une route
//! contrôle avant d'écrire **et** dans la lecture qui répond ; une liste pose `dossier_ouvert!` dans sa requête.

use sqlx::PgExecutor;
use uuid::Uuid;

use crate::auth::jwt::AccessClaims;
use crate::error::ApiError;

/// Condition SQL : quelqu'un peut ouvrir ce compte. Réinitialisé, ou réactivé après l'avoir été, il n'a plus de mot de
/// passe (`password::INUTILISABLE`) jusqu'à son activation.
macro_rules! compte_ouvert {
    ($compte:literal) => {
        concat!(
            "(",
            $compte,
            ".actif AND ",
            $compte,
            ".password_hash <> '!')"
        )
    };
}
pub(crate) use compte_ouvert;

/// Rôle du porteur, si son compte est ouvert et si son accès suit la dernière fermeture de ses sessions. Toute opération
/// qui change des droits (comptes, membres d'un dossier, d'une boîte partagée) passe par ici : son effet survivrait à
/// l'accès volé qui l'a faite. Dans une transaction, une réinitialisation ou une désactivation attend sa fin.
pub(crate) async fn role_de_session<'e>(
    executeur: impl PgExecutor<'e>,
    claims: &AccessClaims,
) -> Result<Option<String>, ApiError> {
    sqlx::query_scalar(concat!(
        "SELECT u.role FROM utilisateurs u WHERE u.id = $1 AND u.cabinet_id = $2 AND ",
        compte_ouvert!("u"),
        " AND (u.sessions_valides_depuis IS NULL OR u.sessions_valides_depuis <= $3) FOR SHARE"
    ))
    .bind(claims.sub)
    .bind(claims.cabinet_id)
    .bind(claims.emission())
    .fetch_optional(executeur)
    .await
    .map_err(|_| ApiError::internal("Lecture du rôle"))
}

pub(crate) async fn exiger_session<'e>(
    executeur: impl PgExecutor<'e>,
    claims: &AccessClaims,
) -> Result<String, ApiError> {
    match role_de_session(executeur, claims).await? {
        Some(role) => Ok(role),
        // 401 : le compte ou la session du jeton sont fermés, quelle que soit la ressource demandée
        None => Err(ApiError::unauthorized("Session expirée ou invalide")),
    }
}

/// Condition SQL : le dossier est de ce cabinet et ouvert à cet utilisateur.
macro_rules! dossier_ouvert {
    ($dossier:literal, $cabinet:literal, $utilisateur:literal) => {
        concat!(
            "EXISTS (SELECT 1 FROM dossiers d WHERE d.id = ",
            $dossier,
            " AND d.cabinet_id = ",
            $cabinet,
            " AND (d.restreint = FALSE OR EXISTS (SELECT 1 FROM dossier_acces a \
             WHERE a.dossier_id = d.id AND a.utilisateur_id = ",
            $utilisateur,
            ")))"
        )
    };
}
pub(crate) use dossier_ouvert;

pub(crate) async fn dossier_visible<'e>(
    executeur: impl PgExecutor<'e>,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    dossier_id: Uuid,
) -> Result<bool, ApiError> {
    sqlx::query_scalar::<_, bool>(concat!("SELECT ", dossier_ouvert!("$1", "$2", "$3")))
        .bind(dossier_id)
        .bind(cabinet_id)
        .bind(utilisateur_id)
        .fetch_one(executeur)
        .await
        .map_err(|_| ApiError::internal("lecture droit dossier"))
}

pub(crate) async fn exiger_dossier_visible<'e>(
    executeur: impl PgExecutor<'e>,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    dossier_id: Uuid,
) -> Result<(), ApiError> {
    exiger_visible_pour(
        executeur,
        cabinet_id,
        utilisateur_id,
        dossier_id,
        "Dossier introuvable",
    )
    .await
}

/// Comme `exiger_dossier_visible`, pour une ressource fille (répertoire, document, intercalaire, temps…) : le message
/// est celui de la ressource demandée, le même que si elle n'existait pas, pour ne pas révéler qu'elle existe.
pub(crate) async fn exiger_visible_pour<'e>(
    executeur: impl PgExecutor<'e>,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    dossier_id: Uuid,
    introuvable: &'static str,
) -> Result<(), ApiError> {
    if dossier_visible(executeur, cabinet_id, utilisateur_id, dossier_id).await? {
        Ok(())
    } else {
        Err(ApiError::not_found(introuvable))
    }
}
