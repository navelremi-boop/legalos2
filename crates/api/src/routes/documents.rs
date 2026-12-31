use std::collections::BTreeMap;
use std::sync::Arc;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::Acquire;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::auth::jwt::AccessClaims;
use crate::conflits::{
    appliquer_champ_i32, appliquer_champ_texte, cle_idempotence, reserver_idempotence,
    valider_base_revision, ContexteChamp,
};
use crate::droits::{exiger_dossier_visible, exiger_visible_pour};
use crate::error::ApiError;
use crate::state::AppState;
use crate::texte_document::extraire_texte;

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerDocumentRequest {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub nom: String,
    pub idempotence_cle: String,
    /// Absent ou nul = racine du dossier.
    #[serde(default)]
    pub repertoire_id: Option<Uuid>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchDocumentRequest {
    pub base_revision: i64,
    pub idempotence_cle: String,
    pub nom: Option<String>,
    /// Absent = inchangé ; `null` JSON = racine.
    #[serde(default)]
    pub repertoire_id: Option<Option<Uuid>>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct DocumentResponse {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub nom: String,
    pub repertoire_id: Option<Uuid>,
    pub revision: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerRepertoireRequest {
    pub id: Uuid,
    pub dossier_id: Uuid,
    #[serde(default)]
    pub parent_id: Option<Uuid>,
    pub nom: String,
    pub idempotence_cle: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchRepertoireRequest {
    pub base_revision: i64,
    pub idempotence_cle: String,
    pub nom: Option<String>,
    /// Absent = inchangé ; `null` JSON = racine.
    #[serde(default)]
    pub parent_id: Option<Option<Uuid>>,
    pub ordre: Option<i32>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct RepertoireResponse {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub nom: String,
    pub ordre: i32,
    pub revision: i64,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct DepotDocument {
    pub document_id: Uuid,
    pub numero: i32,
    pub methode: &'static str,
    pub url: String,
    pub entetes: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize, ToSchema, Default)]
pub struct PreparerVersionRequest {
    #[serde(default)]
    pub base_numero: Option<i32>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct ScellerVersionRequest {
    pub empreinte: String,
    pub idempotence_cle: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CorbeilleRequest {
    pub idempotence_cle: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct VersionScellee {
    pub document_id: Uuid,
    pub numero: i32,
    pub empreinte: String,
    pub taille: i64,
    pub parent_numero: Option<i32>,
    pub divergence: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct LectureDocument {
    pub url: String,
}

#[utoipa::path(
    post,
    path = "/repertoires",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = CreerRepertoireRequest,
    responses((status = 200, description = "Répertoire créé", body = RepertoireResponse))
)]
pub async fn creer_repertoire(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<CreerRepertoireRequest>,
) -> Result<Json<RepertoireResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let nom = valider_nom_classeur(&body.nom)?;
    exiger_dossier_visible(&state.pool, claims.cabinet_id, claims.sub, body.dossier_id).await?;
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
        return lire_repertoire(&state, &claims, body.id).await.map(Json);
    }
    if let Some(parent_id) = body.parent_id {
        verifier_parent_repertoire(&mut tx, &claims, body.dossier_id, parent_id, None).await?;
    }
    verifier_nom_libre_sous_chemise(
        &mut tx,
        claims.cabinet_id,
        body.dossier_id,
        body.parent_id,
        nom,
        None,
        None,
    )
    .await?;
    let ordre = prochain_ordre_repertoire(&mut tx, body.dossier_id, body.parent_id).await?;
    let insere = sqlx::query(
        r#"
        INSERT INTO repertoires (
            id, cabinet_id, dossier_id, parent_id, nom, ordre, visibilite, dossier_texte, revision
        )
        SELECT $1, $2, dossiers.id, $3, $4, $5, dossiers.visibilite, dossiers.id::text, 1
        FROM dossiers
        WHERE dossiers.id = $6 AND dossiers.cabinet_id = $2
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(body.parent_id)
    .bind(nom)
    .bind(ordre)
    .bind(body.dossier_id)
    .execute(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("création répertoire"))?;
    if insere.rows_affected() != 1 {
        let deja = sqlx::query_as::<_, (Uuid,)>(
            "SELECT id FROM repertoires WHERE id = $1 AND cabinet_id = $2",
        )
        .bind(body.id)
        .bind(claims.cabinet_id)
        .fetch_optional(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("lecture répertoire"))?;
        if deja.is_none() {
            return Err(ApiError::not_found("Dossier introuvable"));
        }
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_repertoire(&state, &claims, body.id).await.map(Json)
}

#[utoipa::path(
    patch,
    path = "/repertoires/{repertoire_id}",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = PatchRepertoireRequest,
    responses((status = 200, description = "Répertoire mis à jour", body = RepertoireResponse))
)]
pub async fn patch_repertoire(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(repertoire_id): axum::extract::Path<Uuid>,
    Json(body): Json<PatchRepertoireRequest>,
) -> Result<Json<RepertoireResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let nom_saisi = match &body.nom {
        Some(n) => Some(valider_nom_classeur(n)?.to_owned()),
        None => None,
    };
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
        return lire_repertoire(&state, &claims, repertoire_id)
            .await
            .map(Json);
    }
    // Lecture sans verrou de ligne : l'id dossier sert au verrou consultatif avant
    // le FOR UPDATE, sinon A→B / B→A concurrentes s'interbloquent (FK vs FOR UPDATE).
    let dossier_vu = sqlx::query_as::<_, (Uuid,)>(
        "SELECT dossier_id FROM repertoires WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(repertoire_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture répertoire"))?
    .ok_or_else(|| ApiError::not_found("Répertoire introuvable"))?
    .0;
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        dossier_vu,
        "Répertoire introuvable",
    )
    .await?;
    // Avant le contrôle de cycle : sérialise les déplacements du même dossier.
    if body.parent_id.is_some() {
        crate::verrous::verrouiller_uuid(&mut tx, dossier_vu)
            .await
            .map_err(|_| ApiError::internal("verrou dossier"))?;
    }
    let courant = sqlx::query_as::<_, (Uuid, Option<Uuid>, String, i32, i32)>(
        r#"
        SELECT dossier_id, parent_id, nom, ordre, revision
        FROM repertoires
        WHERE id = $1 AND cabinet_id = $2
        FOR UPDATE
        "#,
    )
    .bind(repertoire_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture répertoire"))?
    .ok_or_else(|| ApiError::not_found("Répertoire introuvable"))?;
    let revision_courante = i64::from(courant.4);
    valider_base_revision(body.base_revision, revision_courante)?;
    let mut revision = revision_courante;
    let contexte = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: body.base_revision,
        enregistrement_id: repertoire_id,
        table_cible: "repertoires",
        dossier_id: Some(courant.0),
    };
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "nom",
        nom_saisi.as_deref(),
        &courant.2,
        &mut revision,
    )
    .await?;
    let parent_actuel = courant.1.map(|u| u.to_string()).unwrap_or_default();
    let parent_nouveau_str: Option<String> = match &body.parent_id {
        None => None,
        Some(None) => Some(String::new()),
        Some(Some(id)) => Some(id.to_string()),
    };
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "parent_id",
        parent_nouveau_str.as_deref(),
        &parent_actuel,
        &mut revision,
    )
    .await?;
    appliquer_champ_i32(
        &mut tx,
        &contexte,
        "ordre",
        body.ordre,
        courant.3,
        &mut revision,
    )
    .await?;
    let nom_f = nom_saisi.as_deref().unwrap_or(&courant.2);
    let parent_f = match &body.parent_id {
        None => courant.1,
        Some(v) => *v,
    };
    let ordre_f = body.ordre.unwrap_or(courant.3);
    if body.parent_id.is_some() {
        if let Some(parent_id) = parent_f {
            verifier_parent_repertoire(&mut tx, &claims, courant.0, parent_id, Some(repertoire_id))
                .await?;
        }
    }
    if nom_saisi.is_some() || body.parent_id.is_some() {
        verifier_nom_libre_sous_chemise(
            &mut tx,
            claims.cabinet_id,
            courant.0,
            parent_f,
            nom_f,
            Some(repertoire_id),
            None,
        )
        .await?;
    }
    if revision != revision_courante {
        sqlx::query(
            r#"
            UPDATE repertoires
            SET nom = $1, parent_id = $2, ordre = $3, revision = $4
            WHERE id = $5
            "#,
        )
        .bind(nom_f)
        .bind(parent_f)
        .bind(ordre_f)
        .bind(i32::try_from(revision).map_err(|_| ApiError::internal("révision"))?)
        .bind(repertoire_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(erreur_maj_repertoire)?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_repertoire(&state, &claims, repertoire_id)
        .await
        .map(Json)
}

#[utoipa::path(
    post,
    path = "/documents",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = CreerDocumentRequest,
    responses((status = 200, description = "Dépôt de la version 1", body = DepotDocument))
)]
pub async fn creer_document(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<CreerDocumentRequest>,
) -> Result<Json<DepotDocument>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let nom = valider_nom_classeur(&body.nom)?;
    exiger_dossier_visible(&state.pool, claims.cabinet_id, claims.sub, body.dossier_id).await?;
    if let Some(repertoire_id) = body.repertoire_id {
        verifier_repertoire_du_dossier(&state, claims.cabinet_id, body.dossier_id, repertoire_id)
            .await?;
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
        return depot(&state, &claims, body.id, 1).await.map(Json);
    }
    let deja =
        sqlx::query_as::<_, (Uuid,)>("SELECT id FROM documents WHERE id = $1 AND cabinet_id = $2")
            .bind(body.id)
            .bind(claims.cabinet_id)
            .fetch_optional(
                tx.acquire()
                    .await
                    .map_err(|_| ApiError::internal("Transaction"))?,
            )
            .await
            .map_err(|_| ApiError::internal("lecture document"))?;
    if deja.is_some() {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return depot(&state, &claims, body.id, 1).await.map(Json);
    }
    verifier_nom_libre_sous_chemise(
        &mut tx,
        claims.cabinet_id,
        body.dossier_id,
        body.repertoire_id,
        nom,
        None,
        Some(body.id),
    )
    .await?;
    let insere = sqlx::query(
        r#"
        INSERT INTO documents (
            id, cabinet_id, dossier_id, nom, repertoire_id, revision, visibilite, dossier_texte
        )
        SELECT $1, $2, dossiers.id, $4, $5, 1, dossiers.visibilite, dossiers.id::text
        FROM dossiers
        WHERE dossiers.id = $3 AND dossiers.cabinet_id = $2
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(body.dossier_id)
    .bind(nom)
    .bind(body.repertoire_id)
    .execute(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("création document"))?;
    if insere.rows_affected() == 0 {
        let present = sqlx::query_as::<_, (Uuid,)>(
            "SELECT id FROM documents WHERE id = $1 AND cabinet_id = $2",
        )
        .bind(body.id)
        .bind(claims.cabinet_id)
        .fetch_optional(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("lecture document"))?;
        if present.is_none() {
            return Err(ApiError::not_found("Dossier introuvable"));
        }
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    depot(&state, &claims, body.id, 1).await.map(Json)
}

#[utoipa::path(
    patch,
    path = "/documents/{document_id}",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = PatchDocumentRequest,
    responses((status = 200, description = "Document mis à jour", body = DocumentResponse))
)]
pub async fn patch_document(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(document_id): axum::extract::Path<Uuid>,
    Json(body): Json<PatchDocumentRequest>,
) -> Result<Json<DocumentResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let nom_saisi = match &body.nom {
        Some(n) => Some(valider_nom_classeur(n)?.to_owned()),
        None => None,
    };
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
        return lire_document(&state, &claims, document_id).await.map(Json);
    }
    let courant = sqlx::query_as::<_, (Uuid, Option<Uuid>, String, i32)>(
        r#"
        SELECT dossier_id, repertoire_id, nom, revision
        FROM documents
        WHERE id = $1 AND cabinet_id = $2
        FOR UPDATE
        "#,
    )
    .bind(document_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture document"))?
    .ok_or_else(|| ApiError::not_found("Document introuvable"))?;
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        courant.0,
        "Document introuvable",
    )
    .await?;
    let revision_courante = i64::from(courant.3);
    valider_base_revision(body.base_revision, revision_courante)?;
    let mut revision = revision_courante;
    let contexte = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: body.base_revision,
        enregistrement_id: document_id,
        table_cible: "documents",
        dossier_id: Some(courant.0),
    };
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "nom",
        nom_saisi.as_deref(),
        &courant.2,
        &mut revision,
    )
    .await?;
    let rep_actuel = courant.1.map(|u| u.to_string()).unwrap_or_default();
    let rep_nouveau: Option<String> = match &body.repertoire_id {
        None => None,
        Some(None) => Some(String::new()),
        Some(Some(id)) => Some(id.to_string()),
    };
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "repertoire_id",
        rep_nouveau.as_deref(),
        &rep_actuel,
        &mut revision,
    )
    .await?;
    let nom_f = nom_saisi.as_deref().unwrap_or(&courant.2);
    let rep_f = match &body.repertoire_id {
        None => courant.1,
        Some(v) => *v,
    };
    if let Some(repertoire_id) = rep_f {
        let ok = sqlx::query_as::<_, (Uuid,)>(
            r#"
            SELECT id FROM repertoires
            WHERE id = $1 AND dossier_id = $2 AND cabinet_id = $3
              AND supprime_le IS NULL
            "#,
        )
        .bind(repertoire_id)
        .bind(courant.0)
        .bind(claims.cabinet_id)
        .fetch_optional(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("lecture répertoire"))?;
        if ok.is_none() {
            return Err(ApiError::bad_request("Répertoire hors dossier"));
        }
    }
    if nom_saisi.is_some() || body.repertoire_id.is_some() {
        verifier_nom_libre_sous_chemise(
            &mut tx,
            claims.cabinet_id,
            courant.0,
            rep_f,
            nom_f,
            None,
            Some(document_id),
        )
        .await?;
    }
    if revision != revision_courante {
        sqlx::query(
            r#"
            UPDATE documents
            SET nom = $1, repertoire_id = $2, revision = $3
            WHERE id = $4
            "#,
        )
        .bind(nom_f)
        .bind(rep_f)
        .bind(i32::try_from(revision).map_err(|_| ApiError::internal("révision"))?)
        .bind(document_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("mise à jour document"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_document(&state, &claims, document_id).await.map(Json)
}

#[utoipa::path(
    post,
    path = "/repertoires/{repertoire_id}/corbeille",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = CorbeilleRequest,
    responses(
        (status = 200, description = "Répertoire mis en corbeille (idempotent)", body = RepertoireResponse),
        (status = 400, description = "Clé d'idempotence manquante", body = crate::error::ApiErrorBody),
        (status = 404, description = "Répertoire introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn corbeille_repertoire(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(repertoire_id): axum::extract::Path<Uuid>,
    Json(body): Json<CorbeilleRequest>,
) -> Result<Json<RepertoireResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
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
        return lire_repertoire(&state, &claims, repertoire_id)
            .await
            .map(Json);
    }
    let courant = sqlx::query_as::<_, (Uuid, Option<Uuid>, bool)>(
        r#"
        SELECT dossier_id, parent_id, (supprime_le IS NOT NULL)
        FROM repertoires
        WHERE id = $1 AND cabinet_id = $2
        FOR UPDATE
        "#,
    )
    .bind(repertoire_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture répertoire"))?
    .ok_or_else(|| ApiError::not_found("Répertoire introuvable"))?;
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        courant.0,
        "Répertoire introuvable",
    )
    .await?;
    if !courant.2 {
        let maintenant = time::OffsetDateTime::now_utc();
        sqlx::query(
            r#"
            UPDATE repertoires
            SET parent_avant = parent_id,
                supprime_le = $1,
                supprime_par = $2,
                revision = revision + 1
            WHERE id = $3 AND supprime_le IS NULL
            "#,
        )
        .bind(maintenant)
        .bind(claims.sub)
        .bind(repertoire_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("corbeille répertoire"))?;
        sqlx::query(
            r#"
            WITH RECURSIVE descendance AS (
                SELECT id FROM repertoires WHERE id = $1
                UNION ALL
                SELECT r.id
                FROM repertoires r
                INNER JOIN descendance d ON r.parent_id = d.id
            )
            UPDATE repertoires
            SET parent_avant = COALESCE(parent_avant, parent_id),
                supprime_le = $2,
                supprime_par = $3,
                revision = revision + 1
            WHERE id IN (SELECT id FROM descendance WHERE id <> $1)
              AND cabinet_id = $4
              AND dossier_id = $5
              AND supprime_le IS NULL
            "#,
        )
        .bind(repertoire_id)
        .bind(maintenant)
        .bind(claims.sub)
        .bind(claims.cabinet_id)
        .bind(courant.0)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("corbeille descendants"))?;
        sqlx::query(
            r#"
            WITH RECURSIVE descendance AS (
                SELECT id FROM repertoires WHERE id = $1
                UNION ALL
                SELECT r.id
                FROM repertoires r
                INNER JOIN descendance d ON r.parent_id = d.id
            )
            UPDATE documents
            SET parent_avant = COALESCE(parent_avant, repertoire_id),
                supprime_le = $2,
                supprime_par = $3,
                revision = revision + 1
            WHERE dossier_id = $4
              AND cabinet_id = $5
              AND repertoire_id IN (SELECT id FROM descendance)
              AND supprime_le IS NULL
            "#,
        )
        .bind(repertoire_id)
        .bind(maintenant)
        .bind(claims.sub)
        .bind(courant.0)
        .bind(claims.cabinet_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("corbeille documents"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_repertoire(&state, &claims, repertoire_id)
        .await
        .map(Json)
}

#[utoipa::path(
    post,
    path = "/repertoires/{repertoire_id}/restaurer",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = CorbeilleRequest,
    responses(
        (status = 200, description = "Répertoire restauré (idempotent)", body = RepertoireResponse),
        (status = 400, description = "Clé d'idempotence manquante", body = crate::error::ApiErrorBody),
        (status = 404, description = "Répertoire introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn restaurer_repertoire(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(repertoire_id): axum::extract::Path<Uuid>,
    Json(body): Json<CorbeilleRequest>,
) -> Result<Json<RepertoireResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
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
        return lire_repertoire(&state, &claims, repertoire_id)
            .await
            .map(Json);
    }
    let courant = sqlx::query_as::<_, (Uuid, Option<Uuid>, Option<Uuid>, String, bool)>(
        r#"
        SELECT dossier_id, parent_id, parent_avant, nom, (supprime_le IS NOT NULL)
        FROM repertoires
        WHERE id = $1 AND cabinet_id = $2
        FOR UPDATE
        "#,
    )
    .bind(repertoire_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture répertoire"))?
    .ok_or_else(|| ApiError::not_found("Répertoire introuvable"))?;
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        courant.0,
        "Répertoire introuvable",
    )
    .await?;
    if courant.4 {
        let parent_cible =
            parent_restauration_valide(&mut tx, claims.cabinet_id, courant.0, courant.2).await?;
        let nom = nom_libre_avec_suffixe_repertoire(
            &mut tx,
            claims.cabinet_id,
            courant.0,
            parent_cible,
            &courant.3,
            Some(repertoire_id),
        )
        .await?;
        sqlx::query(
            r#"
            UPDATE repertoires
            SET parent_id = $1,
                nom = $2,
                parent_avant = NULL,
                supprime_le = NULL,
                supprime_par = NULL,
                revision = revision + 1
            WHERE id = $3
            "#,
        )
        .bind(parent_cible)
        .bind(&nom)
        .bind(repertoire_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("restauration répertoire"))?;
        sqlx::query(
            r#"
            WITH RECURSIVE descendance AS (
                SELECT id FROM repertoires WHERE id = $1
                UNION ALL
                SELECT r.id
                FROM repertoires r
                INNER JOIN descendance d ON r.parent_id = d.id
            )
            UPDATE repertoires
            SET parent_avant = NULL,
                supprime_le = NULL,
                supprime_par = NULL,
                revision = revision + 1
            WHERE id IN (SELECT id FROM descendance WHERE id <> $1)
              AND cabinet_id = $2
              AND dossier_id = $3
              AND supprime_le IS NOT NULL
            "#,
        )
        .bind(repertoire_id)
        .bind(claims.cabinet_id)
        .bind(courant.0)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("restauration descendants"))?;
        sqlx::query(
            r#"
            WITH RECURSIVE descendance AS (
                SELECT id FROM repertoires WHERE id = $1
                UNION ALL
                SELECT r.id
                FROM repertoires r
                INNER JOIN descendance d ON r.parent_id = d.id
            )
            UPDATE documents
            SET parent_avant = NULL,
                supprime_le = NULL,
                supprime_par = NULL,
                revision = revision + 1
            WHERE dossier_id = $2
              AND cabinet_id = $3
              AND repertoire_id IN (SELECT id FROM descendance)
              AND supprime_le IS NOT NULL
            "#,
        )
        .bind(repertoire_id)
        .bind(courant.0)
        .bind(claims.cabinet_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("restauration documents"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_repertoire(&state, &claims, repertoire_id)
        .await
        .map(Json)
}

#[utoipa::path(
    post,
    path = "/documents/{document_id}/corbeille",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = CorbeilleRequest,
    responses(
        (status = 200, description = "Document mis en corbeille (idempotent)", body = DocumentResponse),
        (status = 400, description = "Clé d'idempotence manquante", body = crate::error::ApiErrorBody),
        (status = 404, description = "Document introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn corbeille_document(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(document_id): axum::extract::Path<Uuid>,
    Json(body): Json<CorbeilleRequest>,
) -> Result<Json<DocumentResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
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
        return lire_document(&state, &claims, document_id).await.map(Json);
    }
    let courant = sqlx::query_as::<_, (Uuid, Option<Uuid>, bool)>(
        r#"
        SELECT dossier_id, repertoire_id, (supprime_le IS NOT NULL)
        FROM documents
        WHERE id = $1 AND cabinet_id = $2
        FOR UPDATE
        "#,
    )
    .bind(document_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture document"))?
    .ok_or_else(|| ApiError::not_found("Document introuvable"))?;
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        courant.0,
        "Document introuvable",
    )
    .await?;
    if !courant.2 {
        sqlx::query(
            r#"
            UPDATE documents
            SET parent_avant = repertoire_id,
                supprime_le = $1,
                supprime_par = $2,
                revision = revision + 1
            WHERE id = $3 AND supprime_le IS NULL
            "#,
        )
        .bind(time::OffsetDateTime::now_utc())
        .bind(claims.sub)
        .bind(document_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("corbeille document"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_document(&state, &claims, document_id).await.map(Json)
}

#[utoipa::path(
    post,
    path = "/documents/{document_id}/restaurer",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = CorbeilleRequest,
    responses(
        (status = 200, description = "Document restauré (idempotent)", body = DocumentResponse),
        (status = 400, description = "Clé d'idempotence manquante", body = crate::error::ApiErrorBody),
        (status = 404, description = "Document introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn restaurer_document(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(document_id): axum::extract::Path<Uuid>,
    Json(body): Json<CorbeilleRequest>,
) -> Result<Json<DocumentResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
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
        return lire_document(&state, &claims, document_id).await.map(Json);
    }
    let courant = sqlx::query_as::<_, (Uuid, Option<Uuid>, Option<Uuid>, String, bool)>(
        r#"
        SELECT dossier_id, repertoire_id, parent_avant, nom, (supprime_le IS NOT NULL)
        FROM documents
        WHERE id = $1 AND cabinet_id = $2
        FOR UPDATE
        "#,
    )
    .bind(document_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture document"))?
    .ok_or_else(|| ApiError::not_found("Document introuvable"))?;
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        courant.0,
        "Document introuvable",
    )
    .await?;
    if courant.4 {
        let parent_cible =
            parent_restauration_valide(&mut tx, claims.cabinet_id, courant.0, courant.2).await?;
        let nom = nom_libre_avec_suffixe_document(
            &mut tx,
            claims.cabinet_id,
            courant.0,
            parent_cible,
            &courant.3,
            Some(document_id),
        )
        .await?;
        sqlx::query(
            r#"
            UPDATE documents
            SET repertoire_id = $1,
                nom = $2,
                parent_avant = NULL,
                supprime_le = NULL,
                supprime_par = NULL,
                revision = revision + 1
            WHERE id = $3
            "#,
        )
        .bind(parent_cible)
        .bind(&nom)
        .bind(document_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("restauration document"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_document(&state, &claims, document_id).await.map(Json)
}

#[utoipa::path(
    post,
    path = "/documents/{document_id}/versions",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = PreparerVersionRequest,
    responses((status = 200, description = "Dépôt de la version suivante", body = DepotDocument))
)]
pub async fn preparer_version(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(document_id): axum::extract::Path<Uuid>,
    octets: axum::body::Bytes,
) -> Result<Json<DepotDocument>, ApiError> {
    verifier_document(&state, claims.cabinet_id, claims.sub, document_id).await?;
    // Corps optionnel : s6 envoie POST sans corps (Content-Type JSON possible).
    let req = if octets.is_empty() {
        PreparerVersionRequest::default()
    } else {
        serde_json::from_slice::<PreparerVersionRequest>(&octets)
            .map_err(|_| ApiError::bad_request("Corps de préparation invalide"))?
    };
    let base_numero = req.base_numero;
    if let Some(base) = base_numero {
        if base < 1 {
            return Err(ApiError::bad_request("base_numero invalide"));
        }
        let existe = sqlx::query_as::<_, (i32,)>(
            "SELECT numero FROM document_versions WHERE document_id = $1 AND numero = $2",
        )
        .bind(document_id)
        .bind(base)
        .fetch_optional(&state.pool)
        .await
        .map_err(|_| ApiError::internal("lecture version"))?;
        if existe.is_none() {
            return Err(ApiError::bad_request("Version de base inconnue"));
        }
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    // Verrou transactionnel : deux préparations concurrentes obtiennent des numéros distincts.
    crate::verrous::verrouiller_versions_document(&mut tx, document_id)
        .await
        .map_err(|_| ApiError::internal("verrou version"))?;
    let numero = sqlx::query_as::<_, (i32,)>(
        r#"
        SELECT GREATEST(
            COALESCE((SELECT MAX(numero) FROM document_versions WHERE document_id = $1), 0),
            COALESCE((SELECT MAX(numero) FROM document_versions_en_cours WHERE document_id = $1), 0)
        ) + 1
        "#,
    )
    .bind(document_id)
    .fetch_one(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("numéro de version"))?
    .0;
    sqlx::query(
        r#"
        INSERT INTO document_versions_en_cours (document_id, numero, parent_numero)
        VALUES ($1, $2, $3)
        ON CONFLICT (document_id, numero) DO UPDATE SET parent_numero = EXCLUDED.parent_numero
        "#,
    )
    .bind(document_id)
    .bind(numero)
    .bind(base_numero)
    .execute(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("préparation version"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    depot(&state, &claims, document_id, numero).await.map(Json)
}

#[utoipa::path(
    post,
    path = "/documents/{document_id}/versions/{numero}/sceller",
    tag = "documents",
    security(("bearer_auth" = [])),
    request_body = ScellerVersionRequest,
    responses((status = 200, description = "Version enregistrée", body = VersionScellee))
)]
pub async fn sceller_version(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path((document_id, numero)): axum::extract::Path<(Uuid, i32)>,
    Json(body): Json<ScellerVersionRequest>,
) -> Result<Json<VersionScellee>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    verifier_document(&state, claims.cabinet_id, claims.sub, document_id).await?;
    let existante = sqlx::query_as::<_, (String, i64, Option<i32>)>(
        "SELECT empreinte, taille, parent_numero FROM document_versions WHERE document_id = $1 AND numero = $2",
    )
    .bind(document_id)
    .bind(numero)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture version"))?;
    if let Some((empreinte, taille, parent_numero)) = existante {
        let divergence = calculer_divergence(&state, document_id, numero, parent_numero).await?;
        return Ok(Json(VersionScellee {
            document_id,
            numero,
            empreinte,
            taille,
            parent_numero,
            divergence,
        }));
    }
    let parent_numero = sqlx::query_as::<_, (Option<i32>,)>(
        "SELECT parent_numero FROM document_versions_en_cours WHERE document_id = $1 AND numero = $2",
    )
    .bind(document_id)
    .bind(numero)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture préparation"))?
    .map(|r| r.0)
    .unwrap_or(None);
    let stockage = state
        .stockage
        .as_ref()
        .ok_or_else(|| ApiError::internal("stockage absent"))?;
    let octets = stockage
        .lire(&cle_objet(document_id, numero))
        .await
        .map_err(|err| ApiError::bad_request(format!("lecture stockage : {err}")))?;
    let empreinte = hex::encode(Sha256::digest(&octets));
    if empreinte != body.empreinte.trim().to_lowercase() {
        return Err(ApiError::bad_request(
            "Empreinte différente du fichier déposé",
        ));
    }
    let taille = i64::try_from(octets.len()).unwrap_or(0);
    let limite = i64::try_from(state.document_taille_max_octets).unwrap_or(i64::MAX);
    if taille > limite {
        return Err(ApiError::bad_request(format!(
            "document trop volumineux : la limite de l'instance est de {limite} octets"
        )));
    }
    let nom = sqlx::query_as::<_, (String,)>(
        "SELECT nom FROM documents WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(document_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture document"))?
    .map(|r| r.0)
    .unwrap_or_default();
    let texte = extraire_texte(&nom, &octets);
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    sqlx::query(
        r#"
        INSERT INTO document_versions (
            id, document_id, numero, empreinte, taille, auteur_id, cle_objet,
            cabinet_id, dossier_id, visibilite, dossier_texte, texte, parent_numero
        )
        SELECT $1, $2, $3, $4, $5, $6, $7, cabinet_id, dossier_id, visibilite, dossier_texte, $8, $9
        FROM documents WHERE id = $2
        "#,
    )
    .bind(Uuid::now_v7())
    .bind(document_id)
    .bind(numero)
    .bind(&empreinte)
    .bind(taille)
    .bind(claims.sub)
    .bind(cle_objet(document_id, numero))
    .bind(&texte)
    .bind(parent_numero)
    .execute(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("scellement"))?;
    sqlx::query("DELETE FROM document_versions_en_cours WHERE document_id = $1 AND numero = $2")
        .bind(document_id)
        .bind(numero)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("nettoyage préparation"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let divergence = calculer_divergence(&state, document_id, numero, parent_numero).await?;
    Ok(Json(VersionScellee {
        document_id,
        numero,
        empreinte,
        taille,
        parent_numero,
        divergence,
    }))
}

#[utoipa::path(
    get,
    path = "/documents/{document_id}/versions/{numero}",
    tag = "documents",
    security(("bearer_auth" = [])),
    responses((status = 200, description = "Lien de lecture", body = LectureDocument))
)]
pub async fn lire_version(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path((document_id, numero)): axum::extract::Path<(Uuid, i32)>,
) -> Result<Json<LectureDocument>, ApiError> {
    verifier_document(&state, claims.cabinet_id, claims.sub, document_id).await?;
    let presente = sqlx::query_as::<_, (i32,)>(
        "SELECT numero FROM document_versions WHERE document_id = $1 AND numero = $2",
    )
    .bind(document_id)
    .bind(numero)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture version"))?;
    if presente.is_none() {
        return Err(ApiError::bad_request("Version inconnue"));
    }
    let stockage = state
        .stockage
        .as_ref()
        .ok_or_else(|| ApiError::internal("stockage absent"))?;
    let url = stockage
        .url_lecture(&cle_objet(document_id, numero))
        .await
        .map_err(|_| ApiError::internal("lien de lecture"))?;
    Ok(Json(LectureDocument { url }))
}

/// Lien d'écriture vers le stockage : jamais rendu sans le droit sur le document, au rejeu compris.
async fn depot(
    state: &AppState,
    claims: &AccessClaims,
    document_id: Uuid,
    numero: i32,
) -> Result<DepotDocument, ApiError> {
    verifier_document(state, claims.cabinet_id, claims.sub, document_id).await?;
    let stockage = state
        .stockage
        .as_ref()
        .ok_or_else(|| ApiError::internal("stockage absent"))?;
    let cle = cle_objet(document_id, numero);
    let scellee = sqlx::query_as::<_, (i32,)>(
        "SELECT numero FROM document_versions WHERE document_id = $1 AND numero = $2",
    )
    .bind(document_id)
    .bind(numero)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture version"))?;
    if scellee.is_some() {
        return Err(ApiError::conflict("Version déjà scellée"));
    }
    if stockage
        .existe(&cle)
        .await
        .map_err(|_| ApiError::internal("lecture stockage"))?
    {
        return Err(ApiError::conflict("Objet déjà présent"));
    }
    let url = stockage
        .url_depot(&cle)
        .await
        .map_err(|_| ApiError::internal("lien de dépôt"))?;
    Ok(DepotDocument {
        document_id,
        numero,
        methode: "PUT",
        url,
        entetes: BTreeMap::new(),
    })
}

async fn verifier_document(
    state: &AppState,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    document_id: Uuid,
) -> Result<(), ApiError> {
    let dossier = sqlx::query_as::<_, (Uuid,)>(
        "SELECT dossier_id FROM documents WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(document_id)
    .bind(cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture document"))?
    .ok_or_else(|| ApiError::not_found("Document introuvable"))?;
    exiger_visible_pour(
        &state.pool,
        cabinet_id,
        utilisateur_id,
        dossier.0,
        "Document introuvable",
    )
    .await?;
    Ok(())
}

async fn verifier_repertoire_du_dossier(
    state: &AppState,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    repertoire_id: Uuid,
) -> Result<(), ApiError> {
    let ok = sqlx::query_as::<_, (Uuid,)>(
        r#"
        SELECT id FROM repertoires
        WHERE id = $1 AND dossier_id = $2 AND cabinet_id = $3
          AND supprime_le IS NULL
        "#,
    )
    .bind(repertoire_id)
    .bind(dossier_id)
    .bind(cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture répertoire"))?;
    if ok.is_none() {
        return Err(ApiError::bad_request("Répertoire hors dossier"));
    }
    Ok(())
}

async fn verifier_parent_repertoire(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    claims: &AccessClaims,
    dossier_id: Uuid,
    parent_id: Uuid,
    exclus: Option<Uuid>,
) -> Result<(), ApiError> {
    let parent = sqlx::query_as::<_, (Uuid, Option<Uuid>, bool)>(
        r#"
        SELECT dossier_id, parent_id, (supprime_le IS NOT NULL)
        FROM repertoires
        WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(parent_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture parent"))?
    .ok_or_else(|| ApiError::not_found("Répertoire parent introuvable"))?;
    if parent.0 != dossier_id {
        exiger_visible_pour(
            &mut **tx,
            claims.cabinet_id,
            claims.sub,
            parent.0,
            "Répertoire parent introuvable",
        )
        .await?;
        return Err(ApiError::bad_request("Répertoire parent hors dossier"));
    }
    if parent.2 {
        return Err(ApiError::bad_request(
            "répertoire parent déjà dans la corbeille",
        ));
    }
    if let Some(id) = exclus {
        let mut courant = Some(parent_id);
        while let Some(courant_id) = courant {
            if courant_id == id {
                return Err(ApiError::bad_request(
                    "déplacement dans sa propre descendance",
                ));
            }
            courant = sqlx::query_as::<_, (Option<Uuid>,)>(
                "SELECT parent_id FROM repertoires WHERE id = $1",
            )
            .bind(courant_id)
            .fetch_optional(
                tx.acquire()
                    .await
                    .map_err(|_| ApiError::internal("Transaction"))?,
            )
            .await
            .map_err(|_| ApiError::internal("parcours parent"))?
            .and_then(|r| r.0);
        }
    }
    Ok(())
}

fn erreur_maj_repertoire(err: sqlx::Error) -> ApiError {
    if let sqlx::Error::Database(db) = &err {
        let message = db.message();
        if message.contains("descendance")
            || message.contains("profondeur")
            || message.contains("hors dossier")
            || message.contains("introuvable")
        {
            return ApiError::bad_request(message.to_owned());
        }
    }
    ApiError::internal("mise à jour répertoire")
}

const CARACTERES_INTERDITS_NOM: &[char] = &['\\', '/', ':', '*', '?', '"', '<', '>', '|'];

fn valider_nom_classeur(nom: &str) -> Result<&str, ApiError> {
    let nom = nom.trim();
    if nom.is_empty() {
        return Err(ApiError::bad_request("nom vide"));
    }
    if nom.chars().any(|c| CARACTERES_INTERDITS_NOM.contains(&c)) {
        return Err(ApiError::bad_request(
            r#"caractères \ / : * ? " < > | interdits dans le nom"#,
        ));
    }
    Ok(nom)
}

async fn prochain_ordre_repertoire(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    dossier_id: Uuid,
    parent_id: Option<Uuid>,
) -> Result<i32, ApiError> {
    let max = sqlx::query_scalar::<_, Option<i32>>(
        r#"
        SELECT MAX(ordre) FROM repertoires
        WHERE dossier_id = $1
          AND parent_id IS NOT DISTINCT FROM $2
          AND supprime_le IS NULL
        "#,
    )
    .bind(dossier_id)
    .bind(parent_id)
    .fetch_one(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("ordre répertoire"))?;
    Ok(max.unwrap_or(-1).saturating_add(1))
}

async fn verifier_nom_libre_sous_chemise(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    parent_id: Option<Uuid>,
    nom: &str,
    exclus_repertoire: Option<Uuid>,
    exclus_document: Option<Uuid>,
) -> Result<(), ApiError> {
    let conflit_repertoire = sqlx::query_scalar::<_, bool>(
        r#"
        SELECT EXISTS (
            SELECT 1 FROM repertoires
            WHERE cabinet_id = $1
              AND dossier_id = $2
              AND parent_id IS NOT DISTINCT FROM $3
              AND lower(nom) = lower($4)
              AND supprime_le IS NULL
              AND ($5::uuid IS NULL OR id <> $5)
        )
        "#,
    )
    .bind(cabinet_id)
    .bind(dossier_id)
    .bind(parent_id)
    .bind(nom)
    .bind(exclus_repertoire)
    .fetch_one(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("unicité nom répertoire"))?;
    if conflit_repertoire {
        return Err(ApiError::bad_request(
            "nom déjà pris dans la même sous-chemise",
        ));
    }
    let conflit_document = sqlx::query_scalar::<_, bool>(
        r#"
        SELECT EXISTS (
            SELECT 1 FROM documents
            WHERE cabinet_id = $1
              AND dossier_id = $2
              AND repertoire_id IS NOT DISTINCT FROM $3
              AND lower(nom) = lower($4)
              AND supprime_le IS NULL
              AND ($5::uuid IS NULL OR id <> $5)
        )
        "#,
    )
    .bind(cabinet_id)
    .bind(dossier_id)
    .bind(parent_id)
    .bind(nom)
    .bind(exclus_document)
    .fetch_one(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("unicité nom document"))?;
    if conflit_document {
        return Err(ApiError::bad_request(
            "nom déjà pris dans la même sous-chemise",
        ));
    }
    Ok(())
}

async fn calculer_divergence(
    state: &AppState,
    document_id: Uuid,
    numero: i32,
    parent_numero: Option<i32>,
) -> Result<bool, ApiError> {
    let Some(parent) = parent_numero else {
        return Ok(false);
    };
    let autre = sqlx::query_scalar::<_, bool>(
        r#"
        SELECT EXISTS (
            SELECT 1 FROM document_versions
            WHERE document_id = $1
              AND numero <> $2
              AND parent_numero = $3
        )
        "#,
    )
    .bind(document_id)
    .bind(numero)
    .bind(parent)
    .fetch_one(&state.pool)
    .await
    .map_err(|_| ApiError::internal("divergence"))?;
    Ok(autre)
}

/// Contrôle le dossier du répertoire : un rejeu répond sans repasser par les contrôles de la route.
async fn lire_repertoire(
    state: &AppState,
    claims: &AccessClaims,
    repertoire_id: Uuid,
) -> Result<RepertoireResponse, ApiError> {
    let row = sqlx::query_as::<_, (Uuid, Option<Uuid>, String, i32, i32)>(
        r#"
        SELECT dossier_id, parent_id, nom, ordre, revision
        FROM repertoires
        WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(repertoire_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture répertoire"))?
    .ok_or_else(|| ApiError::not_found("Répertoire introuvable"))?;
    exiger_visible_pour(
        &state.pool,
        claims.cabinet_id,
        claims.sub,
        row.0,
        "Répertoire introuvable",
    )
    .await?;
    Ok(RepertoireResponse {
        id: repertoire_id,
        dossier_id: row.0,
        parent_id: row.1,
        nom: row.2,
        ordre: row.3,
        revision: i64::from(row.4),
    })
}

/// Contrôle le dossier du document : un rejeu répond sans repasser par les contrôles de la route.
async fn lire_document(
    state: &AppState,
    claims: &AccessClaims,
    document_id: Uuid,
) -> Result<DocumentResponse, ApiError> {
    let row = sqlx::query_as::<_, (Uuid, Option<Uuid>, String, i32)>(
        r#"
        SELECT dossier_id, repertoire_id, nom, revision
        FROM documents
        WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(document_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture document"))?
    .ok_or_else(|| ApiError::not_found("Document introuvable"))?;
    exiger_visible_pour(
        &state.pool,
        claims.cabinet_id,
        claims.sub,
        row.0,
        "Document introuvable",
    )
    .await?;
    Ok(DocumentResponse {
        id: document_id,
        dossier_id: row.0,
        repertoire_id: row.1,
        nom: row.2,
        revision: i64::from(row.3),
    })
}

fn cle_objet(document_id: Uuid, numero: i32) -> String {
    format!("documents/{document_id}/v{numero}")
}

async fn parent_restauration_valide(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    parent_avant: Option<Uuid>,
) -> Result<Option<Uuid>, ApiError> {
    let Some(parent_id) = parent_avant else {
        return Ok(None);
    };
    let ok = sqlx::query_scalar::<_, bool>(
        r#"
        SELECT EXISTS (
            SELECT 1 FROM repertoires
            WHERE id = $1
              AND cabinet_id = $2
              AND dossier_id = $3
              AND supprime_le IS NULL
        )
        "#,
    )
    .bind(parent_id)
    .bind(cabinet_id)
    .bind(dossier_id)
    .fetch_one(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture parent restauration"))?;
    if ok {
        Ok(Some(parent_id))
    } else {
        Ok(None)
    }
}

async fn nom_libre_avec_suffixe_repertoire(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    parent_id: Option<Uuid>,
    nom: &str,
    exclus: Option<Uuid>,
) -> Result<String, ApiError> {
    if !nom_pris_sous_chemise(tx, cabinet_id, dossier_id, parent_id, nom, exclus, None).await? {
        return Ok(nom.to_owned());
    }
    for n in 2_i32..=10_000 {
        let candidat = format!("{nom} ({n})");
        if !nom_pris_sous_chemise(
            tx, cabinet_id, dossier_id, parent_id, &candidat, exclus, None,
        )
        .await?
        {
            return Ok(candidat);
        }
    }
    Err(ApiError::internal("suffixe répertoire"))
}

async fn nom_libre_avec_suffixe_document(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    repertoire_id: Option<Uuid>,
    nom: &str,
    exclus: Option<Uuid>,
) -> Result<String, ApiError> {
    if !nom_pris_sous_chemise(tx, cabinet_id, dossier_id, repertoire_id, nom, None, exclus).await? {
        return Ok(nom.to_owned());
    }
    for n in 2_i32..=10_000 {
        let candidat = nom_document_suffixe(nom, n);
        if !nom_pris_sous_chemise(
            tx,
            cabinet_id,
            dossier_id,
            repertoire_id,
            &candidat,
            None,
            exclus,
        )
        .await?
        {
            return Ok(candidat);
        }
    }
    Err(ApiError::internal("suffixe document"))
}

async fn nom_pris_sous_chemise(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    parent_id: Option<Uuid>,
    nom: &str,
    exclus_repertoire: Option<Uuid>,
    exclus_document: Option<Uuid>,
) -> Result<bool, ApiError> {
    let conflit_repertoire = sqlx::query_scalar::<_, bool>(
        r#"
        SELECT EXISTS (
            SELECT 1 FROM repertoires
            WHERE cabinet_id = $1
              AND dossier_id = $2
              AND parent_id IS NOT DISTINCT FROM $3
              AND lower(nom) = lower($4)
              AND supprime_le IS NULL
              AND ($5::uuid IS NULL OR id <> $5)
        )
        "#,
    )
    .bind(cabinet_id)
    .bind(dossier_id)
    .bind(parent_id)
    .bind(nom)
    .bind(exclus_repertoire)
    .fetch_one(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("unicité nom répertoire"))?;
    if conflit_repertoire {
        return Ok(true);
    }
    let conflit_document = sqlx::query_scalar::<_, bool>(
        r#"
        SELECT EXISTS (
            SELECT 1 FROM documents
            WHERE cabinet_id = $1
              AND dossier_id = $2
              AND repertoire_id IS NOT DISTINCT FROM $3
              AND lower(nom) = lower($4)
              AND supprime_le IS NULL
              AND ($5::uuid IS NULL OR id <> $5)
        )
        "#,
    )
    .bind(cabinet_id)
    .bind(dossier_id)
    .bind(parent_id)
    .bind(nom)
    .bind(exclus_document)
    .fetch_one(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("unicité nom document"))?;
    Ok(conflit_document)
}

fn nom_document_suffixe(nom: &str, n: i32) -> String {
    if let Some((stem, ext)) = nom.rsplit_once('.') {
        if !stem.is_empty() && !ext.is_empty() && !ext.contains(['/', '\\']) {
            return format!("{stem} ({n}).{ext}");
        }
    }
    format!("{nom} ({n})")
}

/// Sous-chemise cible des pièces jointes classées (règle du modèle), ou `None` = racine.
/// Même logique que `destinationParRegle(..., "pieces_jointes")` côté poste : identifiant
/// d'origine du modèle ; absente, renommée hors dossier, ou à la corbeille → racine.
pub(crate) async fn destination_pieces_jointes(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    dossier_id: Uuid,
) -> Result<Option<Uuid>, ApiError> {
    let type_dossier = sqlx::query_scalar::<_, Option<String>>(
        "SELECT type_dossier FROM dossiers WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(dossier_id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("type dossier"))?
    .flatten();
    let Some(type_dossier) = type_dossier.filter(|t| !t.is_empty()) else {
        return Ok(None);
    };
    let cible_modele = sqlx::query_scalar::<_, Option<Uuid>>(
        r#"
        SELECT repertoire_pieces_jointes_id
        FROM modeles_arborescence
        WHERE cabinet_id = $1 AND type_dossier = $2
        LIMIT 1
        "#,
    )
    .bind(cabinet_id)
    .bind(&type_dossier)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("règle pièces jointes"))?
    .flatten();
    let Some(cible_modele) = cible_modele else {
        return Ok(None);
    };
    let repertoire = sqlx::query_scalar::<_, Uuid>(
        r#"
        SELECT id FROM repertoires
        WHERE dossier_id = $1
          AND origine_modele_sous_chemise_id = $2
          AND supprime_le IS NULL
        LIMIT 1
        "#,
    )
    .bind(dossier_id)
    .bind(cible_modele)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("sous-chemise pièces jointes"))?;
    Ok(repertoire)
}

/// Octets déjà prêts à sceller (jamais vides).
pub(crate) struct PieceADeposer {
    pub nom: String,
    pub octets: Vec<u8>,
}

/// Crée un document scellé (version 1) avec les octets fournis, déjà écrits dans le stockage.
/// Refuse tout contenu vide. Nom déjà pris → suffixe « (2) », etc.
pub(crate) async fn deposer_pieces_scellees(
    state: &AppState,
    cabinet_id: Uuid,
    auteur_id: Uuid,
    dossier_id: Uuid,
    repertoire_id: Option<Uuid>,
    pieces: &[PieceADeposer],
) -> Result<Vec<(Uuid, String, String, i64)>, ApiError> {
    if pieces.is_empty() {
        return Ok(Vec::new());
    }
    let stockage = state
        .stockage
        .as_ref()
        .ok_or_else(|| ApiError::internal("stockage absent"))?;
    let limite = state.document_taille_max_octets;
    let mut prepares = Vec::with_capacity(pieces.len());
    for piece in pieces {
        if piece.octets.is_empty() {
            // Jamais de document à 0 octet.
            continue;
        }
        let taille_u = piece.octets.len() as u64;
        if taille_u > limite {
            return Err(ApiError::bad_request(format!(
                "document trop volumineux : la limite de l'instance est de {limite} octets"
            )));
        }
        let nom = assainir_nom_piece(&piece.nom);
        let document_id = Uuid::now_v7();
        let cle = cle_objet(document_id, 1);
        stockage
            .ecrire(&cle, piece.octets.clone())
            .await
            .map_err(|_| ApiError::internal("écriture stockage"))?;
        let empreinte = hex::encode(Sha256::digest(&piece.octets));
        let taille = i64::try_from(piece.octets.len()).unwrap_or(0);
        let texte = extraire_texte(&nom, &piece.octets);
        prepares.push((document_id, nom, empreinte, taille, texte, cle));
    }
    if prepares.is_empty() {
        return Ok(Vec::new());
    }

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let mut deposes = Vec::with_capacity(prepares.len());
    for (document_id, nom_brut, empreinte, taille, texte, cle) in prepares {
        let nom = nom_libre_avec_suffixe_document(
            &mut tx,
            cabinet_id,
            dossier_id,
            repertoire_id,
            &nom_brut,
            Some(document_id),
        )
        .await?;
        let insere = sqlx::query(
            r#"
            INSERT INTO documents (
                id, cabinet_id, dossier_id, nom, repertoire_id, revision, visibilite, dossier_texte
            )
            SELECT $1, $2, dossiers.id, $4, $5, 1, dossiers.visibilite, dossiers.id::text
            FROM dossiers
            WHERE dossiers.id = $3 AND dossiers.cabinet_id = $2
            "#,
        )
        .bind(document_id)
        .bind(cabinet_id)
        .bind(dossier_id)
        .bind(&nom)
        .bind(repertoire_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("création document pièce jointe"))?;
        if insere.rows_affected() == 0 {
            return Err(ApiError::not_found("Dossier introuvable"));
        }
        sqlx::query(
            r#"
            INSERT INTO document_versions (
                id, document_id, numero, empreinte, taille, auteur_id, cle_objet,
                cabinet_id, dossier_id, visibilite, dossier_texte, texte, parent_numero
            )
            SELECT $1, $2, 1, $3, $4, $5, $6, cabinet_id, dossier_id, visibilite, dossier_texte, $7, NULL
            FROM documents WHERE id = $2
            "#,
        )
        .bind(Uuid::now_v7())
        .bind(document_id)
        .bind(&empreinte)
        .bind(taille)
        .bind(auteur_id)
        .bind(&cle)
        .bind(&texte)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("scellement pièce jointe"))?;
        deposes.push((document_id, nom, empreinte, taille));
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(deposes)
}

fn assainir_nom_piece(nom: &str) -> String {
    let trim = nom.trim();
    let base = if trim.is_empty() {
        "piece-jointe"
    } else {
        trim
    };
    let assaini: String = base
        .chars()
        .map(|c| {
            if CARACTERES_INTERDITS_NOM.contains(&c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let assaini = assaini.trim().trim_matches('.');
    if assaini.is_empty() {
        "piece-jointe".to_owned()
    } else {
        assaini.to_owned()
    }
}
