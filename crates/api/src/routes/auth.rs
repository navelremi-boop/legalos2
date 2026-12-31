use std::sync::Arc;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::auth::access::AuthAccess;
use crate::auth::comptes::{self, Facteur};
use crate::auth::essais::Adresse;
use crate::auth::service;
use crate::error::ApiError;
use crate::state::AppState;

#[derive(Debug, Deserialize, ToSchema)]
pub struct ConnexionRequest {
    /// Adresse e-mail de l'utilisateur (identifiant).
    pub email: String,
    /// Mot de passe en clair (TLS obligatoire en production).
    pub password: String,
    /// Nom affiché du poste (registre des postes).
    pub nom_appareil: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ConnexionResponse {
    /// Indique si une seconde étape TOTP est requise.
    pub totp_requis: bool,
    /// Jeton d'accès court (JWT) si la 2FA n'est pas requise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    /// Jeton de rafraîchissement lié au poste, si le cabinet n'exige pas la 2FA ; absent sinon.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    /// Jeton provisoire pour l'étape TOTP.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct TotpVerifyRequest {
    /// Jeton provisoire émis après la première étape de connexion.
    pub session_token: String,
    /// Code à six chiffres du authenticator.
    pub code_totp: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct TotpVerifyResponse {
    pub access_token: String,
    pub refresh_token: String,
}

#[utoipa::path(
    post,
    path = "/auth/connexion",
    tag = "auth",
    request_body = ConnexionRequest,
    responses(
        (status = 401, description = "Identifiants invalides ou compte désactivé, sans dire lequel", body = crate::error::ApiErrorBody),
        (status = 200, description = "Connexion réussie ou TOTP requis", body = ConnexionResponse)
    )
)]
pub async fn connexion(
    State(state): State<Arc<AppState>>,
    Json(body): Json<ConnexionRequest>,
) -> Result<Json<ConnexionResponse>, ApiError> {
    let result =
        service::connexion(&state, &body.email, &body.password, &body.nom_appareil).await?;
    Ok(Json(ConnexionResponse {
        totp_requis: result.totp_requis,
        access_token: result.access_token,
        refresh_token: result.refresh_token,
        session_token: result.session_token,
    }))
}

#[utoipa::path(
    post,
    path = "/auth/totp/verifier",
    tag = "auth",
    request_body = TotpVerifyRequest,
    responses(
        (status = 401, description = "Code ou session invalide", body = crate::error::ApiErrorBody),
        (status = 200, description = "Jetons émis", body = TotpVerifyResponse)
    )
)]
pub async fn totp_verifier(
    State(state): State<Arc<AppState>>,
    Json(body): Json<TotpVerifyRequest>,
) -> Result<Json<TotpVerifyResponse>, ApiError> {
    let result = service::verifier_totp(&state, &body.session_token, &body.code_totp).await?;
    Ok(Json(TotpVerifyResponse {
        access_token: result.access_token,
        refresh_token: result.refresh_token,
    }))
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CodeSecoursRequest {
    /// Jeton provisoire émis après la première étape de connexion.
    pub session_token: String,
    /// Code de secours à usage unique.
    pub code: String,
}

#[derive(Deserialize, ToSchema)]
pub struct RegenererCodesSecoursRequest {
    pub mot_de_passe: String,
    /// Code du second facteur ; un code de secours n'en donne pas d'autres.
    pub code_totp: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CodesSecoursResponse {
    /// Dix codes, affichés une seule fois. Les précédents ne valent plus.
    pub codes: Vec<String>,
}

#[utoipa::path(
    post,
    path = "/auth/totp/secours",
    tag = "auth",
    request_body = CodeSecoursRequest,
    responses(
        (status = 401, description = "Code ou session invalide", body = crate::error::ApiErrorBody),
        (status = 200, description = "Jetons émis", body = TotpVerifyResponse)
    )
)]
pub async fn totp_secours(
    State(state): State<Arc<AppState>>,
    Json(body): Json<CodeSecoursRequest>,
) -> Result<Json<TotpVerifyResponse>, ApiError> {
    let result = service::verifier_code_secours(&state, &body.session_token, &body.code).await?;
    Ok(Json(TotpVerifyResponse {
        access_token: result.access_token,
        refresh_token: result.refresh_token,
    }))
}

#[utoipa::path(
    post,
    path = "/auth/codes-secours",
    tag = "auth",
    security(("bearer_auth" = [])),
    request_body = RegenererCodesSecoursRequest,
    responses(
        (status = 200, description = "Nouveaux codes, affichés une seule fois", body = CodesSecoursResponse),
        (status = 400, description = "Le compte n'a pas de second facteur", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié, session fermée ou poste révoqué", body = crate::error::ApiErrorBody),
        (status = 403, description = "Mot de passe ou code faux, sans dire lequel", body = crate::error::ApiErrorBody),
        (status = 429, description = "Trop d'essais", body = crate::error::ApiErrorBody),
    )
)]
pub async fn regenerer_codes_secours(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    adresse: Adresse,
    Json(body): Json<RegenererCodesSecoursRequest>,
) -> Result<Json<CodesSecoursResponse>, ApiError> {
    let codes = comptes::regenerer_codes_secours(
        &state,
        &adresse,
        &claims,
        &body.mot_de_passe,
        body.code_totp,
    )
    .await?;
    Ok(Json(CodesSecoursResponse { codes }))
}

#[derive(Deserialize, ToSchema)]
pub struct ActivationRequest {
    /// Code remis par l'administrateur (invitation ou réinitialisation). Casse, espaces et tirets indifférents.
    pub code: String,
    /// Douze caractères au moins.
    pub mot_de_passe: String,
}

#[derive(Serialize, ToSchema)]
pub struct ActivationResponse {
    /// Secret du second facteur, à enregistrer dans l'application d'authentification.
    pub secret_totp_base32: String,
    /// Le même, pour un QR code.
    pub uri_otpauth: String,
}

#[utoipa::path(
    post,
    path = "/auth/activation",
    tag = "auth",
    request_body = ActivationRequest,
    responses(
        (status = 200, description = "Mot de passe retenu et second facteur généré ; le compte reste fermé jusqu'à la confirmation. Recommencer remplace les deux", body = ActivationResponse),
        (status = 400, description = "Mot de passe trop court", body = crate::error::ApiErrorBody),
        (status = 401, description = "Code inconnu, déjà utilisé ou échu", body = crate::error::ApiErrorBody),
        (status = 429, description = "Trop d'essais", body = crate::error::ApiErrorBody),
    )
)]
pub async fn activation(
    State(state): State<Arc<AppState>>,
    adresse: Adresse,
    Json(body): Json<ActivationRequest>,
) -> Result<Json<ActivationResponse>, ApiError> {
    let facteur =
        comptes::choisir_mot_de_passe(&state, &adresse, &body.code, &body.mot_de_passe).await?;
    Ok(Json(ActivationResponse {
        secret_totp_base32: facteur.secret_base32,
        uri_otpauth: facteur.uri,
    }))
}

#[derive(Deserialize, ToSchema)]
pub struct ConfirmerActivationRequest {
    /// Le même code d'activation.
    pub code: String,
    /// Premier code du second facteur.
    pub code_totp: String,
}

#[derive(Serialize, ToSchema)]
pub struct ConfirmerActivationResponse {
    /// Identifiant de connexion.
    pub email: String,
    /// Dix codes, affichés une seule fois.
    pub codes_secours: Vec<String>,
}

#[utoipa::path(
    post,
    path = "/auth/activation/confirmer",
    tag = "auth",
    request_body = ConfirmerActivationRequest,
    responses(
        (status = 200, description = "Compte actif, code d'activation consommé ; la connexion se fait ensuite normalement", body = ConfirmerActivationResponse),
        (status = 400, description = "Aucun mot de passe choisi avec ce code", body = crate::error::ApiErrorBody),
        (status = 401, description = "Code d'activation inconnu, déjà utilisé ou échu, ou code du second facteur faux", body = crate::error::ApiErrorBody),
        (status = 429, description = "Trop d'essais", body = crate::error::ApiErrorBody),
    )
)]
pub async fn confirmer_activation(
    State(state): State<Arc<AppState>>,
    adresse: Adresse,
    Json(body): Json<ConfirmerActivationRequest>,
) -> Result<Json<ConfirmerActivationResponse>, ApiError> {
    let active =
        comptes::confirmer_activation(&state, &adresse, &body.code, &body.code_totp).await?;
    Ok(Json(ConfirmerActivationResponse {
        email: active.email,
        codes_secours: active.codes_secours,
    }))
}

#[derive(Deserialize, ToSchema)]
pub struct ChangerMotDePasseRequest {
    pub ancien_mot_de_passe: String,
    /// Douze caractères au moins.
    pub nouveau_mot_de_passe: String,
    /// Code du second facteur, ou bien `code_secours` : l'un des deux, dès que le compte a un second facteur.
    pub code_totp: Option<String>,
    pub code_secours: Option<String>,
}

#[utoipa::path(
    post,
    path = "/auth/mot-de-passe",
    tag = "auth",
    security(("bearer_auth" = [])),
    request_body = ChangerMotDePasseRequest,
    responses(
        (status = 200, description = "Mot de passe changé, toutes les sessions fermées ; jetons neufs pour ce poste", body = TotpVerifyResponse),
        (status = 400, description = "Nouveau mot de passe trop court, second facteur absent ou en double", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié, session fermée ou poste révoqué", body = crate::error::ApiErrorBody),
        (status = 403, description = "Ancien mot de passe ou second facteur faux, sans dire lequel", body = crate::error::ApiErrorBody),
        (status = 429, description = "Trop d'essais", body = crate::error::ApiErrorBody),
    )
)]
pub async fn changer_mot_de_passe(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    adresse: Adresse,
    Json(body): Json<ChangerMotDePasseRequest>,
) -> Result<Json<TotpVerifyResponse>, ApiError> {
    let facteur = match (body.code_totp, body.code_secours) {
        (Some(code), None) => Some(Facteur::Totp(code)),
        (None, Some(code)) => Some(Facteur::Secours(code)),
        (None, None) => None,
        (Some(_), Some(_)) => {
            return Err(ApiError::bad_request("Un seul second facteur attendu"));
        }
    };
    let jetons = comptes::changer_mot_de_passe(
        &state,
        &adresse,
        &claims,
        &body.ancien_mot_de_passe,
        &body.nouveau_mot_de_passe,
        facteur.as_ref(),
    )
    .await?;
    Ok(Json(TotpVerifyResponse {
        access_token: jetons.access_token,
        refresh_token: jetons.refresh_token,
    }))
}

#[derive(Debug, Serialize, ToSchema)]
pub struct JwksResponse {
    pub keys: Vec<serde_json::Value>,
}

#[utoipa::path(
    get,
    path = "/auth/jwks",
    tag = "auth",
    responses(
        (status = 200, description = "JSON Web Key Set pour PowerSync", body = JwksResponse)
    )
)]
pub async fn jwks(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    Json(service::jwks(&state))
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct RafraichirRequest {
    /// Jeton de rafraîchissement émis après la double authentification, ou à la connexion si le cabinet ne l'exige pas.
    pub refresh_token: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct RafraichirResponse {
    pub access_token: String,
}

#[utoipa::path(
    post,
    path = "/auth/rafraichir",
    tag = "auth",
    request_body = RafraichirRequest,
    responses(
        (status = 401, description = "Jeton refusé, poste révoqué, compte désactivé ou session fermée", body = crate::error::ApiErrorBody),
        (status = 200, description = "Nouveau jeton d'accès", body = RafraichirResponse)
    )
)]
pub async fn rafraichir(
    State(state): State<Arc<AppState>>,
    Json(body): Json<RafraichirRequest>,
) -> Result<Json<RafraichirResponse>, ApiError> {
    let access_token = service::rafraichir_acces(&state, &body.refresh_token).await?;
    Ok(Json(RafraichirResponse { access_token }))
}
