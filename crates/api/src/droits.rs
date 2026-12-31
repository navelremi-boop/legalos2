//! Droit d'un utilisateur sur un dossier (§ 3.1) : seul endroit de l'API qui en décide. La liste des membres se tient
//! dans `routes/membres_dossier.rs`.
//!
//! Dossier absent, d'un autre cabinet ou restreint hors `dossier_acces` : un seul et même 404, sans rien révéler (règle
//! de l'architecte du 20/10/2026, étendue à toute l'API le 22/10/2026), au rejeu comme à la première demande. Une route
//! contrôle avant d'écrire **et** dans la lecture qui répond ; une liste pose `dossier_ouvert!` dans sa requête.

use sqlx::PgExecutor;
use uuid::Uuid;

use crate::error::ApiError;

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
