//! Conventions d'honoraires synchronisées (jalon Conventions).

use crate::auth::access::AuthAccess;
use crate::conflits::{
    appliquer_champ_texte, cle_idempotence, reserver_idempotence, valider_base_revision,
    ContexteChamp,
};
use crate::droits::{dossier_visible, exiger_dossier_visible, exiger_visible_pour};
use crate::error::ApiError;
use crate::state::AppState;
use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerConventionRequest {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub statut: String,
    pub mode: String,
    pub document_id: Option<Uuid>,
    pub signe_nom: Option<String>,
    pub motif_levee: Option<String>,
    pub levee_le: Option<String>,
    pub date_hors_application: Option<String>,
    pub idempotence_cle: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchConventionRequest {
    pub base_revision: i64,
    pub idempotence_cle: String,
    pub statut: Option<String>,
    pub mode: Option<String>,
    pub document_id: Option<Uuid>,
    pub signe_nom: Option<String>,
    pub motif_levee: Option<String>,
    pub levee_le: Option<String>,
    pub date_hors_application: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ConventionResponse {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub statut: String,
    pub mode: String,
    pub document_id: Option<Uuid>,
    pub signe_nom: Option<String>,
    pub motif_levee: Option<String>,
    pub levee_le: Option<String>,
    pub date_hors_application: Option<String>,
    pub revision: i64,
}

fn statut_ok(v: &str) -> bool {
    matches!(v, "brouillon" | "envoyee" | "signee")
}

fn mode_ok(v: &str) -> bool {
    matches!(v, "temps" | "forfait" | "resultat")
}

fn motif_ok(v: &str) -> bool {
    matches!(
        v,
        "urgence"
            | "hors_application"
            | "aide_juridictionnelle"
            | "premier_rendez_vous"
            | "dossier_interne"
    )
}

fn date_opt_ok(v: Option<&str>) -> bool {
    match v {
        None => true,
        Some("") => true,
        Some(s) => {
            let b = s.as_bytes();
            b.len() == 10
                && b[4] == b'-'
                && b[7] == b'-'
                && b[0..4].iter().all(u8::is_ascii_digit)
                && b[5..7].iter().all(u8::is_ascii_digit)
                && b[8..10].iter().all(u8::is_ascii_digit)
        }
    }
}

#[utoipa::path(
    post,
    path = "/conventions",
    tag = "dossiers",
    security(("bearer_auth" = [])),
    request_body = CreerConventionRequest,
    responses(
        (status = 200, description = "Convention créée, ou déjà présente (rejeu)", body = ConventionResponse),
        (status = 400, description = "Champs invalides", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Identifiant déjà utilisé", body = crate::error::ApiErrorBody),
    )
)]
pub async fn creer_convention(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<CreerConventionRequest>,
) -> Result<Json<ConventionResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if !statut_ok(&body.statut) {
        return Err(ApiError::bad_request("Statut de convention invalide"));
    }
    if !mode_ok(&body.mode) {
        return Err(ApiError::bad_request("Mode de convention invalide"));
    }
    if let Some(ref m) = body.motif_levee {
        if !motif_ok(m) {
            return Err(ApiError::bad_request("Motif de levée invalide"));
        }
    }
    if !date_opt_ok(body.levee_le.as_deref()) || !date_opt_ok(body.date_hors_application.as_deref())
    {
        return Err(ApiError::bad_request("Date invalide"));
    }
    exiger_dossier_visible(&state.pool, claims.cabinet_id, claims.sub, body.dossier_id).await?;

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let existant = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT cabinet_id, dossier_id FROM conventions_honoraires WHERE id = $1",
    )
    .bind(body.id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture convention"))?;
    match existant {
        Some((cabinet, dossier)) if cabinet == claims.cabinet_id && dossier == body.dossier_id => {
            tx.commit()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?;
            return lire(&state.pool, claims.cabinet_id, body.id)
                .await
                .map(Json);
        }
        Some((_, dossier))
            if dossier_visible(&mut *tx, claims.cabinet_id, claims.sub, dossier).await? =>
        {
            return Err(ApiError::conflict("Identifiant déjà utilisé"));
        }
        Some(_) => return Err(ApiError::not_found("Convention introuvable")),
        None => {}
    }
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    let visibilite = sqlx::query_as::<_, (String,)>(
        "SELECT visibilite FROM dossiers WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(body.dossier_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("visibilité dossier"))?
    .ok_or_else(|| ApiError::not_found("Dossier introuvable"))?
    .0;

    let levee = body.levee_le.as_deref().filter(|s| !s.is_empty());
    let hors = body
        .date_hors_application
        .as_deref()
        .filter(|s| !s.is_empty());
    sqlx::query(
        r#"
        INSERT INTO conventions_honoraires (
            id, cabinet_id, dossier_id, statut, mode, document_id, signe_nom,
            motif_levee, levee_le, date_hors_application, visibilite, revision
        )
        VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9::date, $10::date, $11, 1
        )
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(body.dossier_id)
    .bind(&body.statut)
    .bind(&body.mode)
    .bind(body.document_id)
    .bind(body.signe_nom.as_deref())
    .bind(body.motif_levee.as_deref())
    .bind(levee)
    .bind(hors)
    .bind(visibilite)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("création convention"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire(&state.pool, claims.cabinet_id, body.id)
        .await
        .map(Json)
}

#[utoipa::path(
    patch,
    path = "/conventions/{convention_id}",
    tag = "dossiers",
    security(("bearer_auth" = [])),
    params(("convention_id" = Uuid, Path, description = "Identifiant de la convention")),
    request_body = PatchConventionRequest,
    responses(
        (status = 200, description = "Convention modifiée, ou déjà dans cet état (rejeu)", body = ConventionResponse),
        (status = 400, description = "Champs invalides", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Convention introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn patch_convention(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(convention_id): axum::extract::Path<Uuid>,
    Json(body): Json<PatchConventionRequest>,
) -> Result<Json<ConventionResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if let Some(ref s) = body.statut {
        if !statut_ok(s) {
            return Err(ApiError::bad_request("Statut de convention invalide"));
        }
    }
    if let Some(ref m) = body.mode {
        if !mode_ok(m) {
            return Err(ApiError::bad_request("Mode de convention invalide"));
        }
    }
    if let Some(ref m) = body.motif_levee {
        if !motif_ok(m) {
            return Err(ApiError::bad_request("Motif de levée invalide"));
        }
    }
    if !date_opt_ok(body.levee_le.as_deref()) || !date_opt_ok(body.date_hors_application.as_deref())
    {
        return Err(ApiError::bad_request("Date invalide"));
    }

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let ligne = sqlx::query_as::<
        _,
        (
            i64,
            Uuid,
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<Uuid>,
        ),
    >(
        r#"
        SELECT revision, dossier_id, statut, mode, signe_nom, motif_levee,
               levee_le::text, date_hors_application::text, document_id
        FROM conventions_honoraires
        WHERE id = $1 AND cabinet_id = $2
        FOR UPDATE
        "#,
    )
    .bind(convention_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture convention"))?
    .ok_or_else(|| ApiError::not_found("Convention introuvable"))?;

    let (
        revision_actuelle,
        dossier_id,
        statut,
        mode,
        signe_nom,
        motif_levee,
        levee_le,
        date_hors,
        document_id,
    ) = ligne;
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        dossier_id,
        "Convention introuvable",
    )
    .await?;

    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire(&state.pool, claims.cabinet_id, convention_id)
            .await
            .map(Json);
    }
    valider_base_revision(body.base_revision, revision_actuelle)?;

    let contexte = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: body.base_revision,
        enregistrement_id: convention_id,
        table_cible: "conventions_honoraires",
        dossier_id: Some(dossier_id),
    };
    let mut revision = revision_actuelle;
    let mut nouveau_statut = statut;
    let mut nouveau_mode = mode;
    let mut nouveau_signe = signe_nom.unwrap_or_default();
    let mut nouveau_motif = motif_levee.unwrap_or_default();
    let mut nouvelle_levee = levee_le.unwrap_or_default();
    let mut nouveau_hors = date_hors.unwrap_or_default();
    let mut nouveau_doc = document_id.map(|u| u.to_string()).unwrap_or_default();

    if let Some(ref s) = body.statut {
        appliquer_champ_texte(
            &mut tx,
            &contexte,
            "statut",
            Some(s.as_str()),
            &nouveau_statut,
            &mut revision,
        )
        .await?;
        nouveau_statut = s.clone();
    }
    if let Some(ref m) = body.mode {
        appliquer_champ_texte(
            &mut tx,
            &contexte,
            "mode",
            Some(m.as_str()),
            &nouveau_mode,
            &mut revision,
        )
        .await?;
        nouveau_mode = m.clone();
    }
    if let Some(ref s) = body.signe_nom {
        appliquer_champ_texte(
            &mut tx,
            &contexte,
            "signe_nom",
            Some(s.as_str()),
            &nouveau_signe,
            &mut revision,
        )
        .await?;
        nouveau_signe = s.clone();
    }
    if let Some(ref m) = body.motif_levee {
        appliquer_champ_texte(
            &mut tx,
            &contexte,
            "motif_levee",
            Some(m.as_str()),
            &nouveau_motif,
            &mut revision,
        )
        .await?;
        nouveau_motif = m.clone();
    }
    if let Some(ref d) = body.levee_le {
        appliquer_champ_texte(
            &mut tx,
            &contexte,
            "levee_le",
            Some(d.as_str()),
            &nouvelle_levee,
            &mut revision,
        )
        .await?;
        nouvelle_levee = d.clone();
    }
    if let Some(ref d) = body.date_hors_application {
        appliquer_champ_texte(
            &mut tx,
            &contexte,
            "date_hors_application",
            Some(d.as_str()),
            &nouveau_hors,
            &mut revision,
        )
        .await?;
        nouveau_hors = d.clone();
    }
    if let Some(doc) = body.document_id {
        let apres = doc.to_string();
        appliquer_champ_texte(
            &mut tx,
            &contexte,
            "document_id",
            Some(apres.as_str()),
            &nouveau_doc,
            &mut revision,
        )
        .await?;
        nouveau_doc = apres;
    }

    if revision != revision_actuelle {
        let doc_uuid = if nouveau_doc.is_empty() {
            None
        } else {
            Some(
                Uuid::parse_str(&nouveau_doc)
                    .map_err(|_| ApiError::bad_request("Identifiant de document invalide"))?,
            )
        };
        let levee = if nouvelle_levee.is_empty() {
            None
        } else {
            Some(nouvelle_levee.as_str())
        };
        let hors = if nouveau_hors.is_empty() {
            None
        } else {
            Some(nouveau_hors.as_str())
        };
        sqlx::query(
            r#"
            UPDATE conventions_honoraires
            SET statut = $3,
                mode = $4,
                signe_nom = NULLIF($5, ''),
                motif_levee = NULLIF($6, ''),
                levee_le = $7::date,
                date_hors_application = $8::date,
                document_id = $9,
                revision = $10,
                modifie_le = NOW()
            WHERE id = $1 AND cabinet_id = $2
            "#,
        )
        .bind(convention_id)
        .bind(claims.cabinet_id)
        .bind(&nouveau_statut)
        .bind(&nouveau_mode)
        .bind(&nouveau_signe)
        .bind(&nouveau_motif)
        .bind(levee)
        .bind(hors)
        .bind(doc_uuid)
        .bind(revision)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("mise à jour convention"))?;
    }

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire(&state.pool, claims.cabinet_id, convention_id)
        .await
        .map(Json)
}

async fn lire(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    id: Uuid,
) -> Result<ConventionResponse, ApiError> {
    let row = sqlx::query_as::<
        _,
        (
            Uuid,
            Uuid,
            String,
            String,
            Option<Uuid>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            i64,
        ),
    >(
        r#"
        SELECT id, dossier_id, statut, mode, document_id, signe_nom, motif_levee,
               levee_le::text, date_hors_application::text, revision
        FROM conventions_honoraires
        WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture convention"))?
    .ok_or_else(|| ApiError::not_found("Convention introuvable"))?;
    Ok(ConventionResponse {
        id: row.0,
        dossier_id: row.1,
        statut: row.2,
        mode: row.3,
        document_id: row.4,
        signe_nom: row.5,
        motif_levee: row.6,
        levee_le: row.7,
        date_hors_application: row.8,
        revision: row.9,
    })
}
