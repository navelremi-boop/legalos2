use std::sync::Arc;

use axum::extract::State;
use axum::Json;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::state::AppState;

pub const API_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub struct HealthResponse {
    pub status: &'static str,
    pub version: &'static str,
    /// Origine publique du stockage de l'instance (téléchargement et dépôt des documents).
    pub stockage_origine: Option<String>,
}

#[utoipa::path(
    get,
    path = "/health",
    tag = "systeme",
    responses(
        (status = 200, description = "Service opérationnel", body = HealthResponse)
    )
)]
pub async fn health(State(state): State<Arc<AppState>>) -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok",
        version: API_VERSION,
        stockage_origine: state.stockage_origine.clone(),
    })
}
