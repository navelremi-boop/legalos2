//! Création et modification de diligences (jalon Diligences).

use crate::auth::access::AuthAccess;
use crate::conflits::{
    appliquer_champ_i64, appliquer_champ_texte, cle_idempotence, reserver_idempotence,
    valider_base_revision, ContexteChamp,
};
use crate::error::ApiError;
use crate::facturation::{ht_hors_temps_centimes, ht_remise_centimes, ht_temps_centimes};
use crate::routes::temps::exiger_dossier_existant;
use crate::state::AppState;
use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use sqlx::Acquire;
use std::sync::Arc;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerDiligenceRequest {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub date_diligence: String,
    pub type_id: Uuid,
    /// Millièmes : minutes × 1000 pour le temps passé ; sinon quantité × 1000.
    pub quantite_milli: i64,
    pub prix_unitaire_centimes: i64,
    pub description: Option<String>,
    pub facturable: Option<bool>,
    pub origine: Option<String>,
    pub idempotence_cle: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct DiligenceResponse {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub date_diligence: String,
    pub type_id: Uuid,
    pub quantite_milli: i64,
    pub prix_unitaire_centimes: i64,
    pub montant_ht_centimes: i64,
    pub facturable: bool,
    pub etat: String,
    pub revision: i64,
}

#[utoipa::path(
    post,
    path = "/diligences",
    tag = "factures",
    security(("bearer_auth" = [])),
    request_body = CreerDiligenceRequest,
    responses(
        (status = 200, description = "Diligence créée, ou déjà présente (rejeu)", body = DiligenceResponse),
        (status = 400, description = "Champs invalides", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier ou type introuvable", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn creer_diligence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<CreerDiligenceRequest>,
) -> Result<Json<DiligenceResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if !date_civile_ok(&body.date_diligence) {
        return Err(ApiError::bad_request("Date de diligence invalide"));
    }
    if body.quantite_milli == 0 {
        return Err(ApiError::bad_request("Quantité invalide"));
    }
    let origine = body.origine.as_deref().unwrap_or("saisie");
    if !matches!(origine, "saisie" | "chronometre" | "mail" | "reprise") {
        return Err(ApiError::bad_request("Origine invalide"));
    }
    exiger_dossier_existant(&state, claims.cabinet_id, claims.sub, body.dossier_id).await?;

    let type_row = sqlx::query_as::<_, (String,)>(
        r#"
        SELECT code FROM types_diligence
        WHERE id = $1 AND cabinet_id = $2 AND actif
        "#,
    )
    .bind(body.type_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture type diligence"))?
    .ok_or_else(|| ApiError::not_found("Type de diligence introuvable"))?;

    let code = type_row.0;
    let montant = calculer_montant(&code, body.quantite_milli, body.prix_unitaire_centimes)?;
    let facturable = body.facturable.unwrap_or(true);
    let description = body.description.clone().unwrap_or_default();
    let visibilite = sqlx::query_as::<_, (String,)>(
        "SELECT visibilite FROM dossiers WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(body.dossier_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("visibilité dossier"))?
    .ok_or_else(|| ApiError::not_found("Dossier introuvable"))?
    .0;

    sqlx::query(
        r#"
        INSERT INTO diligences (
            id, cabinet_id, dossier_id, date_diligence, intervenant_id, description,
            type_id, quantite_milli, prix_unitaire_centimes, montant_ht_centimes,
            facturable, etat, origine, auteur_id, visibilite, revision
        )
        VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10,
            $11, 'libre', $12, $13, $14, 1
        )
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(body.dossier_id)
    .bind(&body.date_diligence)
    .bind(claims.sub)
    .bind(&description)
    .bind(body.type_id)
    .bind(body.quantite_milli)
    .bind(body.prix_unitaire_centimes)
    .bind(montant)
    .bind(facturable)
    .bind(origine)
    .bind(claims.sub)
    .bind(visibilite)
    .execute(&state.pool)
    .await
    .map_err(|_| ApiError::internal("création diligence"))?;

    charger_diligence(&state, claims.cabinet_id, claims.sub, body.id)
        .await
        .map(Json)
}

async fn charger_diligence(
    state: &AppState,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    id: Uuid,
) -> Result<DiligenceResponse, ApiError> {
    let row = sqlx::query_as::<_, (Uuid, Uuid, String, Uuid, i64, i64, i64, bool, String, i64)>(
        r#"
        SELECT id, dossier_id, date_diligence, type_id, quantite_milli, prix_unitaire_centimes,
               montant_ht_centimes, facturable, etat, revision
        FROM diligences WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture diligence"))?
    .ok_or_else(|| ApiError::not_found("Diligence introuvable"))?;

    exiger_dossier_existant(state, cabinet_id, utilisateur_id, row.1).await?;

    Ok(DiligenceResponse {
        id: row.0,
        dossier_id: row.1,
        date_diligence: row.2,
        type_id: row.3,
        quantite_milli: row.4,
        prix_unitaire_centimes: row.5,
        montant_ht_centimes: row.6,
        facturable: row.7,
        etat: row.8,
        revision: row.9,
    })
}

fn calculer_montant(code: &str, quantite_milli: i64, prix: i64) -> Result<i64, ApiError> {
    if code == "temps_passe" {
        if quantite_milli % 1_000 != 0 {
            return Err(ApiError::bad_request(
                "Pour le temps passé, la quantité doit être un nombre entier de minutes",
            ));
        }
        let minutes = i32::try_from(quantite_milli / 1_000)
            .map_err(|_| ApiError::bad_request("Minutes hors limites"))?;
        return ht_temps_centimes(minutes, prix)
            .ok_or_else(|| ApiError::bad_request("Minutes ou taux invalides"));
    }
    if code == "remise" {
        return ht_remise_centimes(quantite_milli, prix)
            .ok_or_else(|| ApiError::bad_request("Quantité ou prix invalides pour une remise"));
    }
    ht_hors_temps_centimes(quantite_milli, prix)
        .ok_or_else(|| ApiError::bad_request("Quantité ou prix invalides"))
}

fn date_civile_ok(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[8..10].iter().all(u8::is_ascii_digit)
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchDiligenceRequest {
    pub base_revision: i64,
    pub idempotence_cle: String,
    pub description: Option<String>,
    pub quantite_milli: Option<i64>,
    pub prix_unitaire_centimes: Option<i64>,
    pub facturable: Option<bool>,
    pub type_id: Option<Uuid>,
}

#[utoipa::path(
    patch,
    path = "/diligences/{diligence_id}",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("diligence_id" = Uuid, Path, description = "Identifiant de la diligence")),
    request_body = PatchDiligenceRequest,
    responses(
        (status = 200, description = "Diligence libre mise à jour ; montant recalculé", body = DiligenceResponse),
        (status = 400, description = "Champs invalides", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Diligence introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Diligence réservée ou facturée", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn patch_diligence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(diligence_id): axum::extract::Path<Uuid>,
    Json(body): Json<PatchDiligenceRequest>,
) -> Result<Json<DiligenceResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if body.description.is_none()
        && body.quantite_milli.is_none()
        && body.prix_unitaire_centimes.is_none()
        && body.facturable.is_none()
        && body.type_id.is_none()
    {
        return Err(ApiError::bad_request("Aucun champ à appliquer"));
    }

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return charger_diligence(&state, claims.cabinet_id, claims.sub, diligence_id)
            .await
            .map(Json);
    }

    let courant =
        sqlx::query_as::<_, (Uuid, Uuid, Uuid, String, i64, i64, i64, bool, String, i64)>(
            r#"
        SELECT cabinet_id, dossier_id, type_id, description, quantite_milli, prix_unitaire_centimes,
               montant_ht_centimes, facturable, etat, revision
        FROM diligences WHERE id = $1 FOR UPDATE
        "#,
        )
        .bind(diligence_id)
        .fetch_optional(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("lecture diligence"))?
        .ok_or_else(|| ApiError::not_found("Diligence introuvable"))?;

    if courant.0 != claims.cabinet_id {
        return Err(ApiError::not_found("Diligence introuvable"));
    }
    exiger_dossier_existant(&state, claims.cabinet_id, claims.sub, courant.1).await?;
    if courant.8 != "libre" {
        return Err(ApiError::conflict(
            "Cette diligence n'est plus libre et ne peut pas être modifiée.",
        ));
    }
    valider_base_revision(body.base_revision, courant.9)?;

    let mut revision = courant.9;
    let contexte = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: body.base_revision,
        enregistrement_id: diligence_id,
        table_cible: "diligences",
        dossier_id: Some(courant.1),
    };
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "description",
        body.description.as_deref(),
        &courant.3,
        &mut revision,
    )
    .await?;
    appliquer_champ_i64(
        &mut tx,
        &contexte,
        "quantite_milli",
        body.quantite_milli,
        courant.4,
        &mut revision,
    )
    .await?;
    appliquer_champ_i64(
        &mut tx,
        &contexte,
        "prix_unitaire_centimes",
        body.prix_unitaire_centimes,
        courant.5,
        &mut revision,
    )
    .await?;

    let type_actuel = courant.2.to_string();
    let type_nouveau = body.type_id.map(|id| id.to_string());
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "type_id",
        type_nouveau.as_deref(),
        &type_actuel,
        &mut revision,
    )
    .await?;

    let facturable_actuel = if courant.7 { "true" } else { "false" };
    let facturable_nouveau = body
        .facturable
        .map(|b| if b { "true" } else { "false" }.to_string());
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "facturable",
        facturable_nouveau.as_deref(),
        facturable_actuel,
        &mut revision,
    )
    .await?;

    let type_id = body.type_id.unwrap_or(courant.2);
    let quantite = body.quantite_milli.unwrap_or(courant.4);
    let prix = body.prix_unitaire_centimes.unwrap_or(courant.5);
    let description = body.description.as_deref().unwrap_or(&courant.3);
    let facturable = body.facturable.unwrap_or(courant.7);

    let code = sqlx::query_as::<_, (String,)>(
        "SELECT code FROM types_diligence WHERE id = $1 AND cabinet_id = $2 AND actif",
    )
    .bind(type_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture type"))?
    .ok_or_else(|| ApiError::not_found("Type de diligence introuvable"))?
    .0;

    // Temps passé : le taux est figé à l'enregistrement (critère Diligences).
    if code == "temps_passe"
        && body.prix_unitaire_centimes.is_some()
        && body.prix_unitaire_centimes != Some(courant.5)
    {
        return Err(ApiError::bad_request(
            "Le taux d'une diligence de temps passé ne peut pas être modifié.",
        ));
    }

    let montant = calculer_montant(&code, quantite, prix)?;

    if revision != courant.9 {
        sqlx::query(
            r#"
            UPDATE diligences
            SET description = $1, type_id = $2, quantite_milli = $3, prix_unitaire_centimes = $4,
                montant_ht_centimes = $5, facturable = $6, revision = $7, modifie_le = NOW()
            WHERE id = $8
            "#,
        )
        .bind(description)
        .bind(type_id)
        .bind(quantite)
        .bind(prix)
        .bind(montant)
        .bind(facturable)
        .bind(revision)
        .bind(diligence_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("mise à jour diligence"))?;
    }

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    charger_diligence(&state, claims.cabinet_id, claims.sub, diligence_id)
        .await
        .map(Json)
}
