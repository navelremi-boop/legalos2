//! Membres d'un dossier restreint (consigne du 27/12/2026, E) : lire, ajouter, retirer, restreindre, rouvrir.
//!
//! Seuls les membres du dossier y ont accès ; un administrateur qui n'en est pas reçoit le 404 d'un dossier inconnu. Un
//! dossier restreint garde toujours un membre actif : tout changement prend d'abord le verrou des droits du cabinet, la
//! désactivation d'un compte aussi (`auth/comptes.rs`).

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, Postgres, Transaction};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::auth::jwt::AccessClaims;
use crate::droits::{compte_ouvert, exiger_dossier_visible, exiger_session};
use crate::error::ApiError;
use crate::state::AppState;

#[derive(Debug, Deserialize, ToSchema)]
pub struct RestreindreDossierRequest {
    /// Autres membres ; l'auteur de la demande l'est toujours.
    #[serde(default)]
    pub membres: Vec<Uuid>,
}

#[derive(Debug, Serialize, sqlx::FromRow, ToSchema)]
pub struct MembreDossier {
    pub utilisateur_id: Uuid,
    pub prenom: Option<String>,
    pub nom: Option<String>,
    pub email: String,
    /// Faux : compte désactivé ou en réinitialisation, qui ne peut pas ouvrir le dossier.
    pub actif: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct MembresDossierResponse {
    pub dossier_id: Uuid,
    pub restreint: bool,
    /// Vide pour un dossier ouvert : tout le cabinet y a accès.
    pub membres: Vec<MembreDossier>,
}

fn erreur_base(_: sqlx::Error) -> ApiError {
    ApiError::internal("Membres du dossier")
}

/// À prendre avant tout verrou de dossier. L'accès peut survivre quelques minutes au compte : un compte désactivé ne
/// doit pas devenir le seul membre d'un dossier. Le compte avant les droits, comme une désactivation : dans l'autre
/// ordre, les deux s'attendraient.
pub(crate) async fn verrouiller_droits(
    tx: &mut PgConnection,
    claims: &AccessClaims,
) -> Result<(), ApiError> {
    exiger_session(&mut *tx, claims).await?;
    verrouiller_droits_du_cabinet(tx, claims.cabinet_id).await
}

pub(crate) async fn verrouiller_droits_du_cabinet(
    tx: &mut PgConnection,
    cabinet_id: Uuid,
) -> Result<(), ApiError> {
    sqlx::query("SELECT verrouiller_acces_cabinet($1)")
        .bind(cabinet_id)
        .execute(tx)
        .await
        .map_err(erreur_base)?;
    Ok(())
}

/// Groupes d'accès différents d'une même personne. Chacun est un seau de plus pour son poste, et le service de
/// synchronisation refuse tout au-delà de 1 000 seaux, retraits compris (`docs/sync-streams.md`, § 2). Ce qui donne un
/// accès s'arrête à la première limite ; un retrait, qui peut laisser un groupe de plus à ceux qui restent, à la seconde.
pub(crate) const GROUPES_PAR_PERSONNE: i64 = 500;
const GROUPES_PAR_PERSONNE_AU_RETRAIT: i64 = 800;

/// Personnes déjà à la limite avant un changement. Sous le verrou des droits.
pub(crate) struct Charge {
    cabinet_id: Uuid,
    limite: i64,
    avant: HashMap<String, i64>,
}

impl Charge {
    pub(crate) async fn lire(
        tx: &mut PgConnection,
        cabinet_id: Uuid,
        limite: i64,
    ) -> Result<Self, ApiError> {
        Ok(Self {
            cabinet_id,
            limite,
            avant: personnes_a_la_limite(tx, cabinet_id, limite).await?,
        })
    }

    /// Le changement n'a fait passer la limite à personne ; ceux qui l'avaient déjà passée n'ont rien de plus.
    pub(crate) async fn verifier(self, tx: &mut PgConnection) -> Result<(), ApiError> {
        let apres = personnes_a_la_limite(tx, self.cabinet_id, self.limite).await?;
        let depasse = apres
            .iter()
            .any(|(personne, groupes)| groupes > self.avant.get(personne).unwrap_or(&self.limite));
        if depasse {
            Err(ApiError::conflict(
                "Une des personnes concernées a déjà accès à trop de dossiers restreints différents : son poste ne \
                 pourrait plus se synchroniser",
            ))
        } else {
            Ok(())
        }
    }
}

async fn personnes_a_la_limite(
    tx: &mut PgConnection,
    cabinet_id: Uuid,
    limite: i64,
) -> Result<HashMap<String, i64>, ApiError> {
    let lignes: Vec<(String, i64)> = sqlx::query_as(
        "SELECT m.utilisateur_texte, COUNT(*) FROM groupe_acces_membres m JOIN groupes_acces g ON g.id = m.groupe_id \
         WHERE g.cabinet_id = $1 GROUP BY 1 HAVING COUNT(*) >= $2",
    )
    .bind(cabinet_id)
    .bind(limite)
    .fetch_all(tx)
    .await
    .map_err(erreur_base)?;
    Ok(lignes.into_iter().collect())
}

/// Tous du cabinet, avec un compte que quelqu'un peut ouvrir.
pub(crate) async fn sont_actifs(
    tx: &mut PgConnection,
    cabinet_id: Uuid,
    utilisateurs: &[Uuid],
) -> Result<bool, ApiError> {
    sqlx::query_scalar(concat!(
        "SELECT NOT EXISTS (SELECT 1 FROM unnest($1::uuid[]) AS voulu(id) WHERE NOT EXISTS \
         (SELECT 1 FROM utilisateurs u WHERE u.id = voulu.id AND u.cabinet_id = $2 AND ",
        compte_ouvert!("u"),
        "))"
    ))
    .bind(utilisateurs)
    .bind(cabinet_id)
    .fetch_one(tx)
    .await
    .map_err(erreur_base)
}

async fn exiger_actifs(
    tx: &mut PgConnection,
    cabinet_id: Uuid,
    utilisateurs: &[Uuid],
) -> Result<(), ApiError> {
    if sont_actifs(tx, cabinet_id, utilisateurs).await? {
        Ok(())
    } else {
        Err(ApiError::bad_request(
            "Un membre doit être un utilisateur actif du cabinet",
        ))
    }
}

/// Ouvre la transaction d'un changement ; rend l'état du dossier, qui ne bouge plus jusqu'à sa fin.
async fn ouvrir_changement(
    state: &AppState,
    claims: &AccessClaims,
    dossier_id: Uuid,
) -> Result<(Transaction<'static, Postgres>, bool), ApiError> {
    let mut tx = state.pool.begin().await.map_err(erreur_base)?;
    verrouiller_droits(&mut tx, claims).await?;
    exiger_dossier_visible(&mut *tx, claims.cabinet_id, claims.sub, dossier_id).await?;
    let restreint = sqlx::query_scalar("SELECT restreint FROM dossiers WHERE id = $1 FOR UPDATE")
        .bind(dossier_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(erreur_base)?;
    Ok((tx, restreint))
}

async fn valider(tx: Transaction<'static, Postgres>) -> Result<(), ApiError> {
    tx.commit().await.map_err(erreur_base)
}

/// Faux s'il l'était déjà.
pub(crate) async fn ajouter(
    tx: &mut PgConnection,
    dossier_id: Uuid,
    utilisateur_id: Uuid,
) -> Result<bool, ApiError> {
    sqlx::query(
        "INSERT INTO dossier_acces (dossier_id, utilisateur_id, dossier_texte, utilisateur_texte) \
         VALUES ($1, $2, $1::text, $2::text) ON CONFLICT DO NOTHING",
    )
    .bind(dossier_id)
    .bind(utilisateur_id)
    .execute(tx)
    .await
    .map(|fait| fait.rows_affected() > 0)
    .map_err(erreur_base)
}

async fn journaliser(
    tx: &mut PgConnection,
    claims: &AccessClaims,
    dossier_id: Uuid,
    cible_id: Option<Uuid>,
    operation: &'static str,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO journal_acces_dossiers (id, cabinet_id, dossier_id, auteur_id, cible_id, operation) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(Uuid::now_v7())
    .bind(claims.cabinet_id)
    .bind(dossier_id)
    .bind(claims.sub)
    .bind(cible_id)
    .bind(operation)
    .execute(tx)
    .await
    .map_err(erreur_base)?;
    Ok(())
}

async fn reponse(
    tx: &mut PgConnection,
    dossier_id: Uuid,
) -> Result<MembresDossierResponse, ApiError> {
    let restreint = sqlx::query_scalar("SELECT restreint FROM dossiers WHERE id = $1")
        .bind(dossier_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(erreur_base)?;
    let membres = sqlx::query_as(concat!(
        "SELECT a.utilisateur_id, u.prenom, u.nom, u.email, ",
        compte_ouvert!("u"),
        " AS actif FROM dossier_acces a \
         JOIN utilisateurs u ON u.id = a.utilisateur_id WHERE a.dossier_id = $1 ORDER BY u.nom, u.prenom, u.id",
    ))
    .bind(dossier_id)
    .fetch_all(tx)
    .await
    .map_err(erreur_base)?;
    Ok(MembresDossierResponse {
        dossier_id,
        restreint,
        membres,
    })
}

/// Dossiers restreints du compte où personne d'autre n'est actif. Sous le verrou des droits.
pub(crate) async fn dossiers_sans_autre_membre(
    tx: &mut PgConnection,
    utilisateur_id: Uuid,
) -> Result<Vec<Uuid>, ApiError> {
    sqlx::query_scalar(concat!(
        "SELECT a.dossier_id FROM dossier_acces a JOIN dossiers d ON d.id = a.dossier_id AND d.restreint \
         WHERE a.utilisateur_id = $1 AND NOT EXISTS (SELECT 1 FROM dossier_acces autre \
         JOIN utilisateurs u ON u.id = autre.utilisateur_id AND ",
        compte_ouvert!("u"),
        " WHERE autre.dossier_id = a.dossier_id AND autre.utilisateur_id <> $1) ORDER BY 1",
    ))
    .bind(utilisateur_id)
    .fetch_all(tx)
    .await
    .map_err(erreur_base)
}

pub(crate) async fn transmettre(
    tx: &mut PgConnection,
    claims: &AccessClaims,
    dossiers: &[Uuid],
    successeur_id: Uuid,
) -> Result<(), ApiError> {
    let charge = Charge::lire(tx, claims.cabinet_id, GROUPES_PAR_PERSONNE).await?;
    for dossier_id in dossiers {
        ajouter(tx, *dossier_id, successeur_id).await?;
        journaliser(tx, claims, *dossier_id, Some(successeur_id), "succession").await?;
    }
    charge.verifier(tx).await
}

#[utoipa::path(
    get,
    path = "/dossiers/{dossier_id}/membres",
    tag = "dossiers",
    security(("bearer_auth" = [])),
    params(("dossier_id" = Uuid, Path, description = "Dossier")),
    responses(
        (status = 200, description = "Membres du dossier", body = MembresDossierResponse),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable, ou dont vous n'êtes pas membre", body = crate::error::ApiErrorBody),
    )
)]
pub async fn lire_membres(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(dossier_id): Path<Uuid>,
) -> Result<Json<MembresDossierResponse>, ApiError> {
    let mut tx = state.pool.begin().await.map_err(erreur_base)?;
    verrouiller_droits_du_cabinet(&mut tx, claims.cabinet_id).await?;
    exiger_dossier_visible(&mut *tx, claims.cabinet_id, claims.sub, dossier_id).await?;
    let membres = reponse(&mut tx, dossier_id).await?;
    valider(tx).await?;
    Ok(Json(membres))
}

#[utoipa::path(
    put,
    path = "/dossiers/{dossier_id}/membres/{utilisateur_id}",
    tag = "dossiers",
    security(("bearer_auth" = [])),
    params(
        ("dossier_id" = Uuid, Path, description = "Dossier restreint"),
        ("utilisateur_id" = Uuid, Path, description = "Utilisateur actif du cabinet"),
    ),
    responses(
        (status = 200, description = "Membre ajouté, ou déjà membre", body = MembresDossierResponse),
        (status = 400, description = "Utilisateur inconnu, désactivé ou d'un autre cabinet", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable, ou dont vous n'êtes pas membre", body = crate::error::ApiErrorBody),
        (status = 409, description = "Dossier ouvert à tout le cabinet, ou trop d'accès restreints différents pour l'un des membres", body = crate::error::ApiErrorBody),
    )
)]
pub async fn ajouter_membre(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path((dossier_id, utilisateur_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<MembresDossierResponse>, ApiError> {
    let (mut tx, restreint) = ouvrir_changement(&state, &claims, dossier_id).await?;
    exiger_restreint(restreint)?;
    exiger_actifs(&mut tx, claims.cabinet_id, &[utilisateur_id]).await?;
    let charge = Charge::lire(&mut tx, claims.cabinet_id, GROUPES_PAR_PERSONNE).await?;
    if ajouter(&mut tx, dossier_id, utilisateur_id).await? {
        journaliser(&mut tx, &claims, dossier_id, Some(utilisateur_id), "ajout").await?;
    }
    charge.verifier(&mut tx).await?;
    let membres = reponse(&mut tx, dossier_id).await?;
    valider(tx).await?;
    Ok(Json(membres))
}

fn exiger_restreint(restreint: bool) -> Result<(), ApiError> {
    if restreint {
        Ok(())
    } else {
        Err(ApiError::conflict(
            "Ce dossier est ouvert à tout le cabinet : il n'a pas de membres",
        ))
    }
}

#[utoipa::path(
    delete,
    path = "/dossiers/{dossier_id}/membres/{utilisateur_id}",
    tag = "dossiers",
    security(("bearer_auth" = [])),
    params(
        ("dossier_id" = Uuid, Path, description = "Dossier restreint"),
        ("utilisateur_id" = Uuid, Path, description = "Membre à retirer, soi-même compris"),
    ),
    responses(
        (status = 204, description = "Membre retiré, ou déjà absent"),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable, ou dont vous n'êtes pas membre", body = crate::error::ApiErrorBody),
        (status = 409, description = "Dernier membre actif, dossier ouvert à tout le cabinet, ou trop d'accès restreints différents pour l'un de ceux qui restent", body = crate::error::ApiErrorBody),
    )
)]
pub async fn retirer_membre(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path((dossier_id, utilisateur_id)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode, ApiError> {
    let (mut tx, restreint) = ouvrir_changement(&state, &claims, dossier_id).await?;
    exiger_restreint(restreint)?;
    let charge = Charge::lire(&mut tx, claims.cabinet_id, GROUPES_PAR_PERSONNE_AU_RETRAIT).await?;
    let retires =
        sqlx::query("DELETE FROM dossier_acces WHERE dossier_id = $1 AND utilisateur_id = $2")
            .bind(dossier_id)
            .bind(utilisateur_id)
            .execute(&mut *tx)
            .await
            .map_err(erreur_base)?
            .rows_affected();
    if retires > 0 {
        charge.verifier(&mut tx).await?;
        let reste: bool = sqlx::query_scalar(concat!(
            "SELECT EXISTS (SELECT 1 FROM dossier_acces a JOIN utilisateurs u ON u.id = a.utilisateur_id \
             WHERE a.dossier_id = $1 AND ",
            compte_ouvert!("u"),
            ")"
        ))
        .bind(dossier_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(erreur_base)?;
        if !reste {
            return Err(ApiError::conflict(
                "Un dossier restreint garde au moins un membre actif",
            ));
        }
        journaliser(
            &mut tx,
            &claims,
            dossier_id,
            Some(utilisateur_id),
            "retrait",
        )
        .await?;
    }
    valider(tx).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/dossiers/{dossier_id}/restreindre",
    tag = "dossiers",
    security(("bearer_auth" = [])),
    params(("dossier_id" = Uuid, Path, description = "Dossier ouvert")),
    request_body = RestreindreDossierRequest,
    responses(
        (status = 200, description = "Dossier restreint à ses membres, ou déjà restreint avec tous ceux de la liste", body = MembresDossierResponse),
        (status = 400, description = "Utilisateur inconnu, désactivé ou d'un autre cabinet", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable, ou dont vous n'êtes pas membre", body = crate::error::ApiErrorBody),
        (status = 409, description = "Dossier déjà restreint, avec d'autres membres, ou trop d'accès restreints différents pour l'un des membres", body = crate::error::ApiErrorBody),
    )
)]
pub async fn restreindre_dossier(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(dossier_id): Path<Uuid>,
    Json(corps): Json<RestreindreDossierRequest>,
) -> Result<Json<MembresDossierResponse>, ApiError> {
    let (mut tx, restreint) = ouvrir_changement(&state, &claims, dossier_id).await?;
    exiger_actifs(&mut tx, claims.cabinet_id, &corps.membres).await?;
    if restreint {
        let membres = reponse(&mut tx, dossier_id).await?;
        let connus = |id: &Uuid| membres.membres.iter().any(|m| m.utilisateur_id == *id);
        if !corps.membres.iter().all(connus) {
            return Err(ApiError::conflict(
                "Ce dossier est déjà restreint : ajoutez ses membres un par un",
            ));
        }
        return Ok(Json(membres));
    }
    let charge = Charge::lire(&mut tx, claims.cabinet_id, GROUPES_PAR_PERSONNE).await?;
    journaliser(&mut tx, &claims, dossier_id, None, "restriction").await?;
    ajouter(&mut tx, dossier_id, claims.sub).await?;
    for membre in &corps.membres {
        if ajouter(&mut tx, dossier_id, *membre).await? {
            journaliser(&mut tx, &claims, dossier_id, Some(*membre), "ajout").await?;
        }
    }
    // Le groupe est posé avec la visibilité : les lignes filles ne sont réécrites qu'une fois.
    sqlx::query(
        "UPDATE dossiers SET restreint = TRUE, visibilite = 'restreint', groupe_acces = assurer_groupe_acces(\
         cabinet_id, (SELECT empreinte_ensemble(array_agg(utilisateur_texte)) FROM dossier_acces WHERE dossier_id = $1)) \
         WHERE id = $1",
    )
    .bind(dossier_id)
    .execute(&mut *tx)
    .await
    .map_err(erreur_base)?;
    charge.verifier(&mut tx).await?;
    let membres = reponse(&mut tx, dossier_id).await?;
    valider(tx).await?;
    Ok(Json(membres))
}

#[utoipa::path(
    post,
    path = "/dossiers/{dossier_id}/rouvrir",
    tag = "dossiers",
    security(("bearer_auth" = [])),
    params(("dossier_id" = Uuid, Path, description = "Dossier restreint")),
    responses(
        (status = 200, description = "Dossier ouvert à tout le cabinet, ou déjà ouvert ; sa liste de membres est oubliée", body = MembresDossierResponse),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable, ou dont vous n'êtes pas membre", body = crate::error::ApiErrorBody),
    )
)]
pub async fn rouvrir_dossier(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(dossier_id): Path<Uuid>,
) -> Result<Json<MembresDossierResponse>, ApiError> {
    let (mut tx, restreint) = ouvrir_changement(&state, &claims, dossier_id).await?;
    if restreint {
        for requete in [
            "UPDATE dossiers SET restreint = FALSE, visibilite = 'public', groupe_acces = NULL WHERE id = $1",
            "DELETE FROM dossier_acces WHERE dossier_id = $1",
        ] {
            sqlx::query(requete)
                .bind(dossier_id)
                .execute(&mut *tx)
                .await
                .map_err(erreur_base)?;
        }
        journaliser(&mut tx, &claims, dossier_id, None, "ouverture").await?;
    }
    let membres = reponse(&mut tx, dossier_id).await?;
    valider(tx).await?;
    Ok(Json(membres))
}
