use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, State},
    Json,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::auth::comptes::{self, CodeEmis};
use crate::error::ApiError;
use crate::routes::identite::{lire_profil, net, Identite, ProfilMembreResponse};
use crate::state::AppState;

/// L'invité choisit lui-même son mot de passe ; le serveur génère son second facteur.
#[derive(Debug, Deserialize, ToSchema)]
pub struct InviterCollaborateurRequest {
    /// Enregistré sans espaces autour, en minuscules.
    pub email: String,
    /// `administrateur` ou `collaborateur`.
    pub role: String,
    pub prenom: String,
    pub nom: String,
    /// `madame` ou `monsieur`.
    pub civilite: Option<String>,
    /// `avocat`, `avocat_collaborateur`, `juriste`, `assistant` ou `autre`.
    pub qualite: Option<String>,
    pub barreau: Option<String>,
    pub toque: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct ChangerRoleRequest {
    /// `administrateur` ou `collaborateur`.
    pub role: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct DesactiverUtilisateurRequest {
    /// Utilisateur actif qui reçoit les dossiers restreints dont le compte est le seul membre actif.
    pub successeur_id: Option<Uuid>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CollaborateurResponse {
    pub id: Uuid,
    pub email: String,
    /// `administrateur` ou `collaborateur`.
    pub role: String,
}

#[derive(Serialize, ToSchema)]
pub struct CodeActivationResponse {
    pub utilisateur_id: Uuid,
    pub email: String,
    pub role: String,
    /// À remettre à l'intéressé, affiché une seule fois. À usage unique.
    pub code: String,
    /// Instant UTC, 72 heures après l'émission.
    pub expire_le: String,
}

impl From<CodeEmis> for CodeActivationResponse {
    fn from(emis: CodeEmis) -> Self {
        Self {
            utilisateur_id: emis.utilisateur_id,
            email: emis.email,
            role: emis.role,
            code: emis.code,
            expire_le: emis.expire_le,
        }
    }
}

/// Rôle d'un utilisateur du cabinet de l'appelant ; `None` si l'utilisateur n'existe pas dans ce cabinet.
pub async fn role_de(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
) -> Result<Option<String>, ApiError> {
    sqlx::query_scalar::<_, String>(
        "SELECT role FROM utilisateurs WHERE id = $1 AND cabinet_id = $2 AND actif",
    )
    .bind(utilisateur_id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("Lecture du rôle"))
}

/// Vrai si l'appelant est administrateur de son cabinet.
pub async fn est_administrateur(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
) -> Result<bool, ApiError> {
    Ok(role_de(pool, cabinet_id, utilisateur_id).await?.as_deref() == Some("administrateur"))
}

/// Action réservée aux administrateurs : 403 (la ressource est visible, l'action est interdite). Un accès émis avant la
/// fin des sessions du compte (réinitialisation, nouveau mot de passe) n'administre plus, même s'il n'est pas échu.
pub async fn exiger_administrateur(
    executeur: impl sqlx::PgExecutor<'_>,
    claims: &crate::auth::jwt::AccessClaims,
) -> Result<(), ApiError> {
    let administrateur = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM utilisateurs WHERE id = $1 AND cabinet_id = $2 AND actif \
         AND role = 'administrateur' AND (sessions_valides_depuis IS NULL OR sessions_valides_depuis <= $3))",
    )
    .bind(claims.sub)
    .bind(claims.cabinet_id)
    .bind(claims.emission())
    .fetch_one(executeur)
    .await
    .map_err(|_| ApiError::internal("Lecture du rôle"))?;
    if administrateur {
        Ok(())
    } else {
        // 403 : la ressource (modèles, comptes du cabinet) est visible de tous les utilisateurs du cabinet ; seule l'action
        // est réservée au rôle administrateur.
        Err(ApiError::forbidden(
            "Action réservée aux administrateurs du cabinet",
        ))
    }
}

#[utoipa::path(
    get,
    path = "/collaborateurs",
    tag = "dossiers",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Utilisateurs actifs du cabinet de l'appelant, avec leur rôle", body = Vec<CollaborateurResponse>),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
    )
)]
pub async fn lister_collaborateurs(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
) -> Result<Json<Vec<CollaborateurResponse>>, ApiError> {
    let lignes = sqlx::query_as::<_, (Uuid, String, String)>(
        "SELECT id, email, role FROM utilisateurs WHERE cabinet_id = $1 AND actif ORDER BY email",
    )
    .bind(claims.cabinet_id)
    .fetch_all(&state.pool)
    .await
    .map_err(|_| ApiError::internal("Lecture des collaborateurs"))?;
    Ok(Json(
        lignes
            .into_iter()
            .map(|(id, email, role)| CollaborateurResponse { id, email, role })
            .collect(),
    ))
}

#[utoipa::path(
    post,
    path = "/collaborateurs",
    tag = "comptes",
    security(("bearer_auth" = [])),
    request_body = InviterCollaborateurRequest,
    responses(
        (status = 200, description = "Invité créé, inactif, et son code d'activation, affiché une seule fois", body = CodeActivationResponse),
        (status = 400, description = "E-mail, rôle ou identité refusés", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
        (status = 409, description = "E-mail déjà connu ; rien n'est modifié", body = crate::error::ApiErrorBody),
    )
)]
pub async fn inviter_collaborateur(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<InviterCollaborateurRequest>,
) -> Result<Json<CodeActivationResponse>, ApiError> {
    let texte = |valeur: Option<String>| valeur.as_deref().and_then(net);
    let identite = Identite {
        civilite: texte(body.civilite),
        prenom: net(&body.prenom),
        nom: net(&body.nom),
        qualite: texte(body.qualite),
        barreau: texte(body.barreau),
        toque: texte(body.toque),
    };
    comptes::inviter(&state, &claims, &body.email, &body.role, &identite)
        .await
        .map(|emis| Json(emis.into()))
}

#[utoipa::path(
    post,
    path = "/utilisateurs/{utilisateur_id}/reinviter",
    tag = "comptes",
    security(("bearer_auth" = [])),
    params(("utilisateur_id" = Uuid, Path, description = "Membre invité, jamais activé")),
    responses(
        (status = 200, description = "Nouveau code d'activation, affiché une seule fois ; l'ancien ne vaut plus", body = CodeActivationResponse),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
        (status = 404, description = "Utilisateur introuvable ou d'un autre cabinet", body = crate::error::ApiErrorBody),
        (status = 409, description = "Compte déjà activé", body = crate::error::ApiErrorBody),
    )
)]
pub async fn reinviter_utilisateur(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(utilisateur_id): Path<Uuid>,
) -> Result<Json<CodeActivationResponse>, ApiError> {
    comptes::reinviter(&state, &claims, utilisateur_id)
        .await
        .map(|emis| Json(emis.into()))
}

#[utoipa::path(
    post,
    path = "/utilisateurs/{utilisateur_id}/reinitialiser",
    tag = "comptes",
    security(("bearer_auth" = [])),
    params(("utilisateur_id" = Uuid, Path, description = "Membre actif dont le mot de passe et le second facteur tombent")),
    responses(
        (status = 200, description = "Code d'activation, affiché une seule fois ; mot de passe, second facteur, codes de secours et sessions ne valent plus", body = CodeActivationResponse),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
        (status = 404, description = "Utilisateur introuvable ou d'un autre cabinet", body = crate::error::ApiErrorBody),
        (status = 409, description = "Compte jamais activé ou désactivé, ou dernier administrateur actif", body = crate::error::ApiErrorBody),
    )
)]
pub async fn reinitialiser_utilisateur(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(utilisateur_id): Path<Uuid>,
) -> Result<Json<CodeActivationResponse>, ApiError> {
    comptes::reinitialiser(&state, &claims, utilisateur_id)
        .await
        .map(|emis| Json(emis.into()))
}

#[utoipa::path(
    post,
    path = "/utilisateurs/{utilisateur_id}/desactiver",
    tag = "comptes",
    security(("bearer_auth" = [])),
    params(("utilisateur_id" = Uuid, Path, description = "Membre du cabinet")),
    request_body = Option<DesactiverUtilisateurRequest>,
    responses(
        (status = 200, description = "Compte désactivé, sessions fermées, code en attente éteint ; ou déjà dans cet état", body = ProfilMembreResponse),
        (status = 400, description = "Le successeur n'est pas un autre utilisateur actif du cabinet", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
        (status = 404, description = "Utilisateur introuvable ou d'un autre cabinet", body = crate::error::ApiErrorBody),
        (status = 409, description = "Dernier administrateur actif ; ou `successeur_requis` : seul membre actif de dossiers restreints, dont le message donne le nombre", body = crate::error::ApiErrorBody),
    )
)]
pub async fn desactiver_utilisateur(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(utilisateur_id): Path<Uuid>,
    corps: Bytes,
) -> Result<Json<ProfilMembreResponse>, ApiError> {
    // Le corps est facultatif, avec ou sans en-tête de type.
    let demande = if corps.is_empty() {
        None
    } else {
        serde_json::from_slice::<Option<DesactiverUtilisateurRequest>>(&corps)
            .map_err(|_| ApiError::bad_request("Successeur illisible"))?
    };
    let successeur = demande.and_then(|d| d.successeur_id);
    comptes::desactiver(&state, &claims, utilisateur_id, successeur).await?;
    lire_profil(&state.pool, claims.cabinet_id, utilisateur_id)
        .await
        .map(Json)
}

#[utoipa::path(
    post,
    path = "/utilisateurs/{utilisateur_id}/reactiver",
    tag = "comptes",
    security(("bearer_auth" = [])),
    params(("utilisateur_id" = Uuid, Path, description = "Membre du cabinet")),
    responses(
        (status = 200, description = "Compte actif ; les sessions d'avant la désactivation restent fermées", body = ProfilMembreResponse),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
        (status = 404, description = "Utilisateur introuvable ou d'un autre cabinet", body = crate::error::ApiErrorBody),
        (status = 409, description = "Compte jamais activé", body = crate::error::ApiErrorBody),
    )
)]
pub async fn reactiver_utilisateur(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(utilisateur_id): Path<Uuid>,
) -> Result<Json<ProfilMembreResponse>, ApiError> {
    comptes::reactiver(&state, &claims, utilisateur_id).await?;
    lire_profil(&state.pool, claims.cabinet_id, utilisateur_id)
        .await
        .map(Json)
}

#[utoipa::path(
    patch,
    path = "/utilisateurs/{utilisateur_id}/role",
    tag = "comptes",
    security(("bearer_auth" = [])),
    params(("utilisateur_id" = Uuid, Path, description = "Membre du cabinet")),
    request_body = ChangerRoleRequest,
    responses(
        (status = 200, description = "Rôle changé, ou déjà celui-là", body = ProfilMembreResponse),
        (status = 400, description = "Rôle inconnu", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
        (status = 404, description = "Utilisateur introuvable ou d'un autre cabinet", body = crate::error::ApiErrorBody),
        (status = 409, description = "Dernier administrateur actif", body = crate::error::ApiErrorBody),
    )
)]
pub async fn changer_role_utilisateur(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(utilisateur_id): Path<Uuid>,
    Json(body): Json<ChangerRoleRequest>,
) -> Result<Json<ProfilMembreResponse>, ApiError> {
    comptes::changer_role(&state, &claims, utilisateur_id, &body.role).await?;
    lire_profil(&state.pool, claims.cabinet_id, utilisateur_id)
        .await
        .map(Json)
}
