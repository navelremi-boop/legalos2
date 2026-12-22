//! Compteurs d'écritures de recette : uniquement si `LEGALOS_MODE=development`.
//! Compte les requêtes mutantes par `idempotence_cle`, sans journaliser le corps.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use axum::body::Body;
use axum::extract::{Path, Request};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Serialize;
use serde_json::Value;
use utoipa::ToSchema;

use crate::config;

static COMPTEURS: OnceLock<Mutex<HashMap<String, u32>>> = OnceLock::new();

fn table() -> &'static Mutex<HashMap<String, u32>> {
    COMPTEURS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn incrementer(cle: &str) {
    if let Ok(mut map) = table().lock() {
        let n = map.entry(cle.to_string()).or_insert(0);
        *n = n.saturating_add(1);
    }
}

const LIMITE_CORPS_JSON: usize = 2 * 1024 * 1024;

fn corps_json(req: &Request) -> bool {
    req.headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().starts_with("application/json"))
}

fn corps_trop_grand(req: &Request) -> bool {
    req.headers()
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok())
        .is_some_and(|n| n > LIMITE_CORPS_JSON)
}

/// Couche : en développement, incrémente le compteur de chaque écriture JSON portant `idempotence_cle`.
/// Les corps bruts (pièces jointes) et les JSON trop grands passent sans être lus.
pub async fn compter(req: Request, next: Next) -> Response {
    if !config::mode_developpement() {
        return next.run(req).await;
    }
    let methode = req.method().clone();
    if !matches!(
        methode,
        axum::http::Method::POST
            | axum::http::Method::PATCH
            | axum::http::Method::PUT
            | axum::http::Method::DELETE
    ) {
        return next.run(req).await;
    }
    if !corps_json(&req) || corps_trop_grand(&req) {
        return next.run(req).await;
    }
    let (parts, body) = req.into_parts();
    let octets = match axum::body::to_bytes(body, LIMITE_CORPS_JSON).await {
        Ok(b) => b,
        Err(_) => {
            return (StatusCode::BAD_REQUEST, "corps illisible").into_response();
        }
    };
    if let Ok(valeur) = serde_json::from_slice::<Value>(&octets) {
        if let Some(cle) = valeur.get("idempotence_cle").and_then(Value::as_str) {
            if !cle.is_empty() {
                incrementer(cle);
            }
        }
    }
    next.run(Request::from_parts(parts, Body::from(octets)))
        .await
}

#[derive(Serialize, ToSchema)]
pub struct CompteurEcriture {
    pub cle: String,
    pub n: u32,
}

#[utoipa::path(
    get,
    path = "/recette/ecritures/{cle}",
    tag = "systeme",
    params(("cle" = String, Path, description = "Clé d'idempotence comptée")),
    responses(
        (status = 200, description = "Compteur de la clé (mode développement)", body = CompteurEcriture),
        (status = 404, description = "Hors mode développement")
    )
)]
pub async fn lire(Path(cle): Path<String>) -> Result<Json<CompteurEcriture>, StatusCode> {
    if !config::mode_developpement() {
        return Err(StatusCode::NOT_FOUND);
    }
    let n = table()
        .lock()
        .ok()
        .and_then(|map| map.get(&cle).copied())
        .unwrap_or(0);
    Ok(Json(CompteurEcriture { cle, n }))
}

#[utoipa::path(
    get,
    path = "/recette/ecritures-prefixe/{prefixe}",
    tag = "systeme",
    params(("prefixe" = String, Path, description = "Préfixe des clés d'idempotence")),
    responses(
        (status = 200, description = "Compteurs dont la clé commence par le préfixe", body = Vec<CompteurEcriture>),
        (status = 404, description = "Hors mode développement")
    )
)]
pub async fn lister_prefixe(
    Path(prefixe): Path<String>,
) -> Result<Json<Vec<CompteurEcriture>>, StatusCode> {
    if !config::mode_developpement() {
        return Err(StatusCode::NOT_FOUND);
    }
    let mut liste = Vec::new();
    if let Ok(map) = table().lock() {
        for (cle, n) in map.iter() {
            if cle.starts_with(&prefixe) {
                liste.push(CompteurEcriture {
                    cle: cle.clone(),
                    n: *n,
                });
            }
        }
    }
    liste.sort_by(|a, b| a.cle.cmp(&b.cle));
    Ok(Json(liste))
}

#[utoipa::path(
    delete,
    path = "/recette/ecritures",
    tag = "systeme",
    responses(
        (status = 204, description = "Compteurs remis à zéro"),
        (status = 404, description = "Hors mode développement")
    )
)]
pub async fn remettre() -> Result<StatusCode, StatusCode> {
    if !config::mode_developpement() {
        return Err(StatusCode::NOT_FOUND);
    }
    if let Ok(mut map) = table().lock() {
        map.clear();
    }
    Ok(StatusCode::NO_CONTENT)
}
