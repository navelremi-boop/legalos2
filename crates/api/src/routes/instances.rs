//! Instances d'un dossier et couche cabinet (chambres, services) des organismes.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::auth::jwt::AccessClaims;
use crate::conflits::{cle_idempotence, reserver_idempotence};
use crate::droits::{exiger_dossier_visible, exiger_visible_pour};
use crate::error::ApiError;
use crate::state::AppState;

const DEGRES: &[&str] = &[
    "premiere_instance",
    "appel",
    "cassation",
    "renvoi_apres_cassation",
    "refere",
    "autre",
];

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerChambreRequest {
    pub id: Uuid,
    pub idempotence_cle: String,
    pub nom: String,
    pub email: Option<String>,
    pub telephone: Option<String>,
    pub note: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchChambreRequest {
    pub base_revision: i64,
    pub nom: Option<String>,
    pub email: Option<String>,
    pub telephone: Option<String>,
    pub note: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ChambreResponse {
    pub id: Uuid,
    pub contact_id: Uuid,
    pub nom: String,
    pub email: Option<String>,
    pub telephone: Option<String>,
    pub note: Option<String>,
    pub revision: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerInstanceRequest {
    pub id: Uuid,
    pub idempotence_cle: String,
    pub ordre: i32,
    pub degre: String,
    pub juridiction_contact_id: Option<Uuid>,
    pub chambre: Option<String>,
    pub numero_rg: Option<String>,
    pub date_saisine: Option<String>,
    pub acte_saisine: Option<String>,
    pub date_decision: Option<String>,
    pub nature_decision: Option<String>,
    pub sens_decision: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchInstanceRequest {
    pub base_revision: i64,
    pub degre: Option<String>,
    pub juridiction_contact_id: Option<Option<Uuid>>,
    pub chambre: Option<String>,
    pub numero_rg: Option<String>,
    pub date_saisine: Option<String>,
    pub acte_saisine: Option<String>,
    pub date_decision: Option<String>,
    pub nature_decision: Option<String>,
    pub sens_decision: Option<String>,
    pub a_rapprocher: Option<bool>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct InstanceResponse {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub ordre: i32,
    pub degre: String,
    pub juridiction_contact_id: Option<Uuid>,
    pub chambre: Option<String>,
    pub numero_rg: Option<String>,
    pub a_rapprocher: bool,
    pub texte_origine_juridiction: Option<String>,
    pub revision: i64,
}

async fn exiger_organisme_juridiction(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    contact_id: Uuid,
) -> Result<(), ApiError> {
    let row = sqlx::query(
        r#"
        SELECT organisme_genre FROM contacts
        WHERE id = $1 AND cabinet_id = $2 AND nature_annuaire = 'organisme'
        "#,
    )
    .bind(contact_id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture juridiction"))?
    .ok_or_else(|| ApiError::not_found("Juridiction introuvable dans l'annuaire du cabinet"))?;
    let genre: String = row
        .try_get("organisme_genre")
        .map_err(|_| ApiError::internal("genre"))?;
    if genre != "juridiction" {
        return Err(ApiError::bad_request(
            "La fiche choisie n'est pas une juridiction",
        ));
    }
    Ok(())
}

#[utoipa::path(
    post,
    path = "/contacts/{contact_id}/chambres",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    request_body = CreerChambreRequest,
    responses((status = 200, description = "Chambre créée", body = ChambreResponse))
)]
pub async fn creer_chambre(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(contact_id): Path<Uuid>,
    Json(body): Json<CreerChambreRequest>,
) -> Result<Json<ChambreResponse>, ApiError> {
    let nom = body.nom.trim();
    if nom.is_empty() {
        return Err(ApiError::bad_request("Nom de chambre requis"));
    }
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let org = sqlx::query_scalar::<_, String>(
        "SELECT organisme_genre FROM contacts WHERE id = $1 AND cabinet_id = $2 AND nature_annuaire = 'organisme'",
    )
    .bind(contact_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture contact"))?
    .ok_or_else(|| ApiError::not_found("Organisme introuvable"))?;
    if org != "juridiction" {
        return Err(ApiError::bad_request(
            "Les chambres ne s'ajoutent qu'à une juridiction",
        ));
    }

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let existant = sqlx::query_scalar::<_, Uuid>("SELECT id FROM contact_chambres WHERE id = $1")
        .bind(body.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lecture chambre"))?;
    if existant.is_some() {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_chambre(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_chambre(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    sqlx::query(
        r#"
        INSERT INTO contact_chambres (id, cabinet_id, contact_id, nom, email, telephone, note, revision)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 1)
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(contact_id)
    .bind(nom)
    .bind(body.email.as_deref())
    .bind(body.telephone.as_deref())
    .bind(body.note.as_deref())
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("création chambre"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_chambre(&state.pool, claims.cabinet_id, body.id)
        .await
        .map(Json)
}

async fn lire_chambre(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    id: Uuid,
) -> Result<ChambreResponse, ApiError> {
    let row = sqlx::query(
        "SELECT id, contact_id, nom, email, telephone, note, revision FROM contact_chambres WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture chambre"))?
    .ok_or_else(|| ApiError::not_found("Chambre introuvable"))?;
    Ok(ChambreResponse {
        id: row.try_get("id").map_err(|_| ApiError::internal("id"))?,
        contact_id: row
            .try_get("contact_id")
            .map_err(|_| ApiError::internal("contact"))?,
        nom: row.try_get("nom").map_err(|_| ApiError::internal("nom"))?,
        email: row.try_get("email").ok(),
        telephone: row.try_get("telephone").ok(),
        note: row.try_get("note").ok(),
        revision: row
            .try_get("revision")
            .map_err(|_| ApiError::internal("revision"))?,
    })
}

#[utoipa::path(
    patch,
    path = "/contact-chambres/{chambre_id}",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    request_body = PatchChambreRequest,
    responses((status = 200, description = "Chambre mise à jour", body = ChambreResponse))
)]
pub async fn patch_chambre(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(chambre_id): Path<Uuid>,
    Json(body): Json<PatchChambreRequest>,
) -> Result<Json<ChambreResponse>, ApiError> {
    if body.base_revision < 1 {
        return Err(ApiError::bad_request("Révision de base invalide"));
    }
    let courant = sqlx::query_scalar::<_, i64>(
        "SELECT revision FROM contact_chambres WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(chambre_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture chambre"))?
    .ok_or_else(|| ApiError::not_found("Chambre introuvable"))?;
    if courant != body.base_revision {
        return Err(ApiError::conflict("La chambre a été modifiée ailleurs"));
    }
    sqlx::query(
        r#"
        UPDATE contact_chambres SET
            nom = COALESCE($3, nom),
            email = COALESCE($4, email),
            telephone = COALESCE($5, telephone),
            note = COALESCE($6, note),
            revision = revision + 1
        WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(chambre_id)
    .bind(claims.cabinet_id)
    .bind(body.nom.as_deref().map(str::trim).filter(|s| !s.is_empty()))
    .bind(body.email.as_deref())
    .bind(body.telephone.as_deref())
    .bind(body.note.as_deref())
    .execute(&state.pool)
    .await
    .map_err(|_| ApiError::internal("maj chambre"))?;
    lire_chambre(&state.pool, claims.cabinet_id, chambre_id)
        .await
        .map(Json)
}

#[utoipa::path(
    post,
    path = "/contacts/{contact_id}/services",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    request_body = CreerChambreRequest,
    responses((status = 200, description = "Service créé", body = ChambreResponse))
)]
pub async fn creer_service(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(contact_id): Path<Uuid>,
    Json(body): Json<CreerChambreRequest>,
) -> Result<Json<ChambreResponse>, ApiError> {
    // Même forme que chambre ; table contact_services.
    let nom = body.nom.trim();
    if nom.is_empty() {
        return Err(ApiError::bad_request("Nom de service requis"));
    }
    let _org = sqlx::query_scalar::<_, String>(
        "SELECT organisme_genre FROM contacts WHERE id = $1 AND cabinet_id = $2 AND nature_annuaire = 'organisme'",
    )
    .bind(contact_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture contact"))?
    .ok_or_else(|| ApiError::not_found("Organisme introuvable"))?;

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    if sqlx::query_scalar::<_, Uuid>("SELECT id FROM contact_services WHERE id = $1")
        .bind(body.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lecture service"))?
        .is_some()
    {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_service(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_service(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    sqlx::query(
        r#"
        INSERT INTO contact_services (id, cabinet_id, contact_id, nom, email, telephone, note, revision)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 1)
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(contact_id)
    .bind(nom)
    .bind(body.email.as_deref())
    .bind(body.telephone.as_deref())
    .bind(body.note.as_deref())
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("création service"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_service(&state.pool, claims.cabinet_id, body.id)
        .await
        .map(Json)
}

async fn lire_service(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    id: Uuid,
) -> Result<ChambreResponse, ApiError> {
    let row = sqlx::query(
        "SELECT id, contact_id, nom, email, telephone, note, revision FROM contact_services WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture service"))?
    .ok_or_else(|| ApiError::not_found("Service introuvable"))?;
    Ok(ChambreResponse {
        id: row.try_get("id").map_err(|_| ApiError::internal("id"))?,
        contact_id: row
            .try_get("contact_id")
            .map_err(|_| ApiError::internal("contact"))?,
        nom: row.try_get("nom").map_err(|_| ApiError::internal("nom"))?,
        email: row.try_get("email").ok(),
        telephone: row.try_get("telephone").ok(),
        note: row.try_get("note").ok(),
        revision: row
            .try_get("revision")
            .map_err(|_| ApiError::internal("revision"))?,
    })
}

#[utoipa::path(
    post,
    path = "/dossiers/{dossier_id}/instances",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    request_body = CreerInstanceRequest,
    responses((status = 200, description = "Instance créée", body = InstanceResponse))
)]
pub async fn creer_instance(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(dossier_id): Path<Uuid>,
    Json(body): Json<CreerInstanceRequest>,
) -> Result<Json<InstanceResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if body.ordre < 1 {
        return Err(ApiError::bad_request("Ordre d'instance invalide"));
    }
    if !DEGRES.contains(&body.degre.as_str()) {
        return Err(ApiError::bad_request("Degré d'instance inconnu"));
    }
    exiger_dossier_visible(&state.pool, claims.cabinet_id, claims.sub, dossier_id).await?;
    if let Some(jid) = body.juridiction_contact_id {
        exiger_organisme_juridiction(&state.pool, claims.cabinet_id, jid).await?;
    }
    let dossier =
        sqlx::query("SELECT visibilite, restreint FROM dossiers WHERE id = $1 AND cabinet_id = $2")
            .bind(dossier_id)
            .bind(claims.cabinet_id)
            .fetch_optional(&state.pool)
            .await
            .map_err(|_| ApiError::internal("lecture dossier"))?
            .ok_or_else(|| ApiError::not_found("Dossier introuvable"))?;
    let visibilite: String = dossier
        .try_get("visibilite")
        .unwrap_or_else(|_| "public".into());
    let restreint: bool = dossier.try_get("restreint").unwrap_or(false);

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    if sqlx::query_scalar::<_, Uuid>("SELECT id FROM dossier_instances WHERE id = $1")
        .bind(body.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lecture instance"))?
        .is_some()
    {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_instance(&state.pool, &claims, body.id).await.map(Json);
    }
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_instance(&state.pool, &claims, body.id).await.map(Json);
    }
    sqlx::query(
        r#"
        INSERT INTO dossier_instances (
            id, cabinet_id, dossier_id, ordre, degre, juridiction_contact_id, chambre,
            numero_rg, date_saisine, acte_saisine, date_decision, nature_decision, sens_decision,
            visibilite, restreint, revision
        ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9::date, $10, $11::date, $12, $13,
            $14, $15, 1
        )
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(dossier_id)
    .bind(body.ordre)
    .bind(&body.degre)
    .bind(body.juridiction_contact_id)
    .bind(body.chambre.as_deref())
    .bind(body.numero_rg.as_deref())
    .bind(body.date_saisine.as_deref())
    .bind(body.acte_saisine.as_deref())
    .bind(body.date_decision.as_deref())
    .bind(body.nature_decision.as_deref())
    .bind(body.sens_decision.as_deref())
    .bind(&visibilite)
    .bind(restreint)
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("dossier_instances_dossier_ordre") {
            ApiError::conflict("Une instance porte déjà cet ordre")
        } else {
            ApiError::internal("création instance")
        }
    })?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_instance(&state.pool, &claims, body.id).await.map(Json)
}

/// Contrôle le dossier de l'instance : un identifiant déjà pris peut être celui d'un autre dossier.
async fn lire_instance(
    pool: &sqlx::PgPool,
    claims: &AccessClaims,
    id: Uuid,
) -> Result<InstanceResponse, ApiError> {
    let row = sqlx::query(
        r#"
        SELECT id, dossier_id, ordre, degre, juridiction_contact_id, chambre, numero_rg,
               a_rapprocher, texte_origine_juridiction, revision
        FROM dossier_instances WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(id)
    .bind(claims.cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture instance"))?
    .ok_or_else(|| ApiError::not_found("Instance introuvable"))?;
    let dossier_id: Uuid = row
        .try_get("dossier_id")
        .map_err(|_| ApiError::internal("dossier"))?;
    exiger_visible_pour(
        pool,
        claims.cabinet_id,
        claims.sub,
        dossier_id,
        "Instance introuvable",
    )
    .await?;
    Ok(InstanceResponse {
        id: row.try_get("id").map_err(|_| ApiError::internal("id"))?,
        dossier_id,
        ordre: row
            .try_get("ordre")
            .map_err(|_| ApiError::internal("ordre"))?,
        degre: row
            .try_get("degre")
            .map_err(|_| ApiError::internal("degre"))?,
        juridiction_contact_id: row.try_get("juridiction_contact_id").ok(),
        chambre: row.try_get("chambre").ok(),
        numero_rg: row.try_get("numero_rg").ok(),
        a_rapprocher: row.try_get("a_rapprocher").unwrap_or(false),
        texte_origine_juridiction: row.try_get("texte_origine_juridiction").ok(),
        revision: row
            .try_get("revision")
            .map_err(|_| ApiError::internal("revision"))?,
    })
}

#[utoipa::path(
    patch,
    path = "/dossier-instances/{instance_id}",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    request_body = PatchInstanceRequest,
    responses((status = 200, description = "Instance mise à jour", body = InstanceResponse))
)]
pub async fn patch_instance(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(instance_id): Path<Uuid>,
    Json(body): Json<PatchInstanceRequest>,
) -> Result<Json<InstanceResponse>, ApiError> {
    if body.base_revision < 1 {
        return Err(ApiError::bad_request("Révision de base invalide"));
    }
    if let Some(ref degre) = body.degre {
        if !DEGRES.contains(&degre.as_str()) {
            return Err(ApiError::bad_request("Degré d'instance inconnu"));
        }
    }
    let (courant, dossier_id) = sqlx::query_as::<_, (i64, Uuid)>(
        "SELECT revision, dossier_id FROM dossier_instances WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(instance_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture instance"))?
    .ok_or_else(|| ApiError::not_found("Instance introuvable"))?;
    exiger_visible_pour(
        &state.pool,
        claims.cabinet_id,
        claims.sub,
        dossier_id,
        "Instance introuvable",
    )
    .await?;
    if let Some(Some(jid)) = body.juridiction_contact_id {
        exiger_organisme_juridiction(&state.pool, claims.cabinet_id, jid).await?;
    }
    if courant != body.base_revision {
        return Err(ApiError::conflict("L'instance a été modifiée ailleurs"));
    }

    // Mise à jour champ par champ pour gérer Option<Option<Uuid>>.
    if let Some(degre) = body.degre.as_deref() {
        sqlx::query(
            "UPDATE dossier_instances SET degre = $2, revision = revision + 1 WHERE id = $1",
        )
        .bind(instance_id)
        .bind(degre)
        .execute(&state.pool)
        .await
        .map_err(|_| ApiError::internal("maj degré"))?;
    }
    if let Some(jur) = body.juridiction_contact_id {
        sqlx::query(
            "UPDATE dossier_instances SET juridiction_contact_id = $2, a_rapprocher = FALSE, texte_origine_juridiction = NULL, revision = revision + 1 WHERE id = $1",
        )
        .bind(instance_id)
        .bind(jur)
        .execute(&state.pool)
        .await
        .map_err(|_| ApiError::internal("maj juridiction"))?;
    }
    if let Some(chambre) = body.chambre.as_deref() {
        sqlx::query(
            "UPDATE dossier_instances SET chambre = $2, revision = revision + 1 WHERE id = $1",
        )
        .bind(instance_id)
        .bind(chambre)
        .execute(&state.pool)
        .await
        .map_err(|_| ApiError::internal("maj chambre"))?;
    }
    if let Some(rg) = body.numero_rg.as_deref() {
        sqlx::query(
            "UPDATE dossier_instances SET numero_rg = $2, revision = revision + 1 WHERE id = $1",
        )
        .bind(instance_id)
        .bind(rg)
        .execute(&state.pool)
        .await
        .map_err(|_| ApiError::internal("maj rg"))?;
    }
    if let Some(a) = body.a_rapprocher {
        sqlx::query(
            "UPDATE dossier_instances SET a_rapprocher = $2, revision = revision + 1 WHERE id = $1",
        )
        .bind(instance_id)
        .bind(a)
        .execute(&state.pool)
        .await
        .map_err(|_| ApiError::internal("maj rapprochement"))?;
    }
    lire_instance(&state.pool, &claims, instance_id)
        .await
        .map(Json)
}
