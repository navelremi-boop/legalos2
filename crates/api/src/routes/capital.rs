//! États du capital et participations.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use sqlx::Row;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::capital::refuser_si_excedent;
use crate::conflits::{cle_idempotence, reserver_idempotence};
use crate::error::ApiError;
use crate::state::AppState;

#[derive(Debug, Deserialize, ToSchema)]
pub struct CategorieTitresRequest {
    pub id: Uuid,
    pub libelle: String,
    pub nombre_titres: i64,
    #[serde(default = "voix_defaut")]
    pub voix_par_titre: i32,
}

fn voix_defaut() -> i32 {
    1
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerEtatCapitalRequest {
    pub id: Uuid,
    pub date_effet: String,
    pub montant_centimes: i64,
    #[serde(default = "eur")]
    pub monnaie: String,
    #[serde(default)]
    pub capital_variable: bool,
    pub nature_titres: String,
    pub source: Option<String>,
    pub categories: Vec<CategorieTitresRequest>,
    pub idempotence_cle: String,
}

fn eur() -> String {
    "EUR".to_string()
}

#[derive(Debug, Serialize, ToSchema)]
pub struct EtatCapitalResponse {
    pub id: Uuid,
    pub societe_id: Uuid,
    pub date_effet: String,
    pub montant_centimes: i64,
    pub monnaie: String,
    pub capital_variable: bool,
    pub nature_titres: String,
    pub source: Option<String>,
    pub revision: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerParticipationRequest {
    pub id: Uuid,
    pub detenteur_id: Uuid,
    pub categorie_libelle: String,
    pub nombre_titres: i64,
    pub mode: String,
    pub groupe_id: Option<Uuid>,
    pub date_entree: String,
    pub date_sortie: Option<String>,
    #[serde(default = "origine_autre")]
    pub origine: String,
    pub source: Option<String>,
    pub note: Option<String>,
    pub idempotence_cle: String,
}

fn origine_autre() -> String {
    "autre".to_string()
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerGroupeParticipationRequest {
    pub id: Uuid,
    pub genre: String,
    pub nombre_titres: i64,
    pub categorie_libelle: String,
    pub idempotence_cle: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ParticipationResponse {
    pub id: Uuid,
    pub societe_id: Uuid,
    pub detenteur_id: Uuid,
    pub categorie_libelle: String,
    pub nombre_titres: i64,
    pub mode: String,
    pub groupe_id: Option<Uuid>,
    pub date_entree: String,
    pub date_sortie: Option<String>,
    pub revision: i64,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct GroupeParticipationResponse {
    pub id: Uuid,
    pub societe_id: Uuid,
    pub genre: String,
    pub nombre_titres: i64,
    pub categorie_libelle: String,
    pub revision: i64,
}

fn date_valide(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
}

async fn societe_morale(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    contact_id: Uuid,
) -> Result<(), ApiError> {
    let row = sqlx::query(
        "SELECT nature, nature_annuaire FROM contacts WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(contact_id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture contact"))?
    .ok_or_else(|| ApiError::not_found("Contact introuvable"))?;
    let nature: String = row
        .try_get("nature")
        .map_err(|_| ApiError::internal("nature"))?;
    let nature_annuaire: Option<String> = row.try_get("nature_annuaire").ok();
    if nature != "morale" || nature_annuaire.as_deref() == Some("organisme") {
        return Err(ApiError::bad_request(
            "Le capital ne s'enregistre que pour une personne morale du cabinet",
        ));
    }
    Ok(())
}

#[utoipa::path(
    post,
    path = "/contacts/{contact_id}/capital-etats",
    tag = "contacts",
    security(("bearer_auth" = [])),
    request_body = CreerEtatCapitalRequest,
    responses(
        (status = 200, description = "État du capital créé", body = EtatCapitalResponse),
        (status = 400, description = "Refus", body = crate::error::ApiErrorBody),
    )
)]
pub async fn creer_etat_capital(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(contact_id): Path<Uuid>,
    Json(body): Json<CreerEtatCapitalRequest>,
) -> Result<Json<EtatCapitalResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if !date_valide(&body.date_effet) {
        return Err(ApiError::bad_request("Date d'effet invalide (AAAA-MM-JJ)"));
    }
    if body.montant_centimes < 0 {
        return Err(ApiError::bad_request("Montant du capital invalide"));
    }
    if body.nature_titres != "parts_sociales" && body.nature_titres != "actions" {
        return Err(ApiError::bad_request(
            "Nature des titres : parts_sociales ou actions",
        ));
    }
    if body.categories.is_empty() {
        return Err(ApiError::bad_request("Au moins une catégorie de titres"));
    }
    for cat in &body.categories {
        if cat.libelle.trim().is_empty() {
            return Err(ApiError::bad_request("Libellé de catégorie requis"));
        }
        if cat.nombre_titres < 0 || cat.voix_par_titre < 0 {
            return Err(ApiError::bad_request("Nombre de titres ou voix invalide"));
        }
    }
    societe_morale(&state.pool, claims.cabinet_id, contact_id).await?;

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let existant = sqlx::query_scalar::<_, Uuid>("SELECT id FROM capital_etats WHERE id = $1")
        .bind(body.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lecture état"))?;
    if existant.is_some() {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_etat(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_etat(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    sqlx::query(
        r#"
        INSERT INTO capital_etats (
            id, cabinet_id, societe_id, date_effet, montant_centimes, monnaie,
            capital_variable, nature_titres, source, revision
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1)
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(contact_id)
    .bind(&body.date_effet)
    .bind(body.montant_centimes)
    .bind(&body.monnaie)
    .bind(body.capital_variable)
    .bind(&body.nature_titres)
    .bind(body.source.as_deref())
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("capital_etats_unique_date") {
            ApiError::bad_request("Un état existe déjà pour cette date")
        } else {
            ApiError::internal("création état capital")
        }
    })?;
    for cat in &body.categories {
        sqlx::query(
            r#"
            INSERT INTO categories_titres (
                id, cabinet_id, capital_etat_id, libelle, nombre_titres, voix_par_titre, revision
            ) VALUES ($1, $2, $3, $4, $5, $6, 1)
            "#,
        )
        .bind(cat.id)
        .bind(claims.cabinet_id)
        .bind(body.id)
        .bind(cat.libelle.trim())
        .bind(cat.nombre_titres)
        .bind(cat.voix_par_titre)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("création catégorie"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    lire_etat(&state.pool, claims.cabinet_id, body.id)
        .await
        .map(Json)
}

async fn lire_etat(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    id: Uuid,
) -> Result<EtatCapitalResponse, ApiError> {
    let row = sqlx::query(
        r#"
        SELECT id, societe_id, date_effet, montant_centimes, monnaie, capital_variable,
               nature_titres, source, revision
        FROM capital_etats WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture état"))?
    .ok_or_else(|| ApiError::not_found("État du capital introuvable"))?;
    Ok(EtatCapitalResponse {
        id: row.try_get("id").map_err(|_| ApiError::internal("id"))?,
        societe_id: row
            .try_get("societe_id")
            .map_err(|_| ApiError::internal("societe"))?,
        date_effet: row
            .try_get("date_effet")
            .map_err(|_| ApiError::internal("date"))?,
        montant_centimes: row
            .try_get("montant_centimes")
            .map_err(|_| ApiError::internal("montant"))?,
        monnaie: row
            .try_get("monnaie")
            .map_err(|_| ApiError::internal("monnaie"))?,
        capital_variable: row
            .try_get("capital_variable")
            .map_err(|_| ApiError::internal("variable"))?,
        nature_titres: row
            .try_get("nature_titres")
            .map_err(|_| ApiError::internal("nature"))?,
        source: row.try_get("source").ok(),
        revision: row
            .try_get("revision")
            .map_err(|_| ApiError::internal("revision"))?,
    })
}

#[utoipa::path(
    post,
    path = "/contacts/{contact_id}/participation-groupes",
    tag = "contacts",
    security(("bearer_auth" = [])),
    request_body = CreerGroupeParticipationRequest,
    responses((status = 200, description = "Groupe créé", body = GroupeParticipationResponse))
)]
pub async fn creer_groupe_participation(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(contact_id): Path<Uuid>,
    Json(body): Json<CreerGroupeParticipationRequest>,
) -> Result<Json<GroupeParticipationResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if body.genre != "demembrement" && body.genre != "indivision" {
        return Err(ApiError::bad_request("Genre : demembrement ou indivision"));
    }
    if body.nombre_titres <= 0 || body.categorie_libelle.trim().is_empty() {
        return Err(ApiError::bad_request("Groupe de participation invalide"));
    }
    societe_morale(&state.pool, claims.cabinet_id, contact_id).await?;

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    if sqlx::query_scalar::<_, Uuid>("SELECT id FROM participation_groupes WHERE id = $1")
        .bind(body.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lecture groupe"))?
        .is_some()
    {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_groupe(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_groupe(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    sqlx::query(
        r#"
        INSERT INTO participation_groupes (
            id, cabinet_id, societe_id, genre, nombre_titres, categorie_libelle, revision
        ) VALUES ($1, $2, $3, $4, $5, $6, 1)
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(contact_id)
    .bind(&body.genre)
    .bind(body.nombre_titres)
    .bind(body.categorie_libelle.trim())
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("création groupe"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire_groupe(&state.pool, claims.cabinet_id, body.id)
        .await
        .map(Json)
}

async fn lire_groupe(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    id: Uuid,
) -> Result<GroupeParticipationResponse, ApiError> {
    let row = sqlx::query(
        r#"
        SELECT id, societe_id, genre, nombre_titres, categorie_libelle, revision
        FROM participation_groupes WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture groupe"))?
    .ok_or_else(|| ApiError::not_found("Groupe introuvable"))?;
    Ok(GroupeParticipationResponse {
        id: row.try_get("id").map_err(|_| ApiError::internal("id"))?,
        societe_id: row
            .try_get("societe_id")
            .map_err(|_| ApiError::internal("societe"))?,
        genre: row
            .try_get("genre")
            .map_err(|_| ApiError::internal("genre"))?,
        nombre_titres: row
            .try_get("nombre_titres")
            .map_err(|_| ApiError::internal("nombre"))?,
        categorie_libelle: row
            .try_get("categorie_libelle")
            .map_err(|_| ApiError::internal("libellé"))?,
        revision: row
            .try_get("revision")
            .map_err(|_| ApiError::internal("revision"))?,
    })
}

#[utoipa::path(
    post,
    path = "/contacts/{contact_id}/participations",
    tag = "contacts",
    security(("bearer_auth" = [])),
    request_body = CreerParticipationRequest,
    responses(
        (status = 200, description = "Participation créée", body = ParticipationResponse),
        (status = 400, description = "Excédent ou refus", body = crate::error::ApiErrorBody),
    )
)]
pub async fn creer_participation(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(contact_id): Path<Uuid>,
    Json(body): Json<CreerParticipationRequest>,
) -> Result<Json<ParticipationResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if body.detenteur_id == contact_id {
        return Err(ApiError::bad_request(
            "Un détenteur ne détient pas de titres de lui-même",
        ));
    }
    if !date_valide(&body.date_entree) {
        return Err(ApiError::bad_request("Date d'entrée invalide (AAAA-MM-JJ)"));
    }
    if let Some(ref sortie) = body.date_sortie {
        if !date_valide(sortie) || sortie.as_str() <= body.date_entree.as_str() {
            return Err(ApiError::bad_request(
                "La date de sortie doit être postérieure à la date d'entrée",
            ));
        }
    }
    let modes = [
        "pleine_propriete",
        "nue_propriete",
        "usufruit",
        "indivision",
    ];
    if !modes.contains(&body.mode.as_str()) {
        return Err(ApiError::bad_request("Mode de détention inconnu"));
    }
    if body.nombre_titres <= 0 || body.categorie_libelle.trim().is_empty() {
        return Err(ApiError::bad_request("Participation invalide"));
    }
    let origines = [
        "souscription",
        "cession",
        "donation",
        "succession",
        "apport",
        "autre",
    ];
    if !origines.contains(&body.origine.as_str()) {
        return Err(ApiError::bad_request("Origine inconnue"));
    }
    match (body.groupe_id, body.mode.as_str()) {
        (None, "pleine_propriete") => {}
        (Some(_), "nue_propriete" | "usufruit" | "indivision") => {}
        _ => {
            return Err(ApiError::bad_request(
                "Le groupe est requis pour un démembrement ou une indivision",
            ));
        }
    }
    societe_morale(&state.pool, claims.cabinet_id, contact_id).await?;
    let detenteur_ok = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM contacts WHERE id = $1 AND cabinet_id = $2)",
    )
    .bind(body.detenteur_id)
    .bind(claims.cabinet_id)
    .fetch_one(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture détenteur"))?;
    if !detenteur_ok {
        return Err(ApiError::not_found("Détenteur introuvable"));
    }

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    if sqlx::query_scalar::<_, Uuid>("SELECT id FROM participations WHERE id = $1")
        .bind(body.id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lecture participation"))?
        .is_some()
    {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_participation(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire_participation(&state.pool, claims.cabinet_id, body.id)
            .await
            .map(Json);
    }
    sqlx::query(
        r#"
        INSERT INTO participations (
            id, cabinet_id, societe_id, detenteur_id, categorie_libelle, nombre_titres,
            mode, groupe_id, date_entree, date_sortie, origine, source, note, revision
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1)
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(contact_id)
    .bind(body.detenteur_id)
    .bind(body.categorie_libelle.trim())
    .bind(body.nombre_titres)
    .bind(&body.mode)
    .bind(body.groupe_id)
    .bind(&body.date_entree)
    .bind(body.date_sortie.as_deref())
    .bind(&body.origine)
    .bind(body.source.as_deref())
    .bind(body.note.as_deref())
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("création participation"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    let aujourdhui = {
        let d = time::OffsetDateTime::now_utc().date();
        format!("{:04}-{:02}-{:02}", d.year(), d.month() as u8, d.day())
    };
    if let Err(e) = refuser_si_excedent(
        &state.pool,
        claims.cabinet_id,
        contact_id,
        &[&body.date_entree, aujourdhui.as_str()],
    )
    .await
    {
        sqlx::query("DELETE FROM participations WHERE id = $1 AND cabinet_id = $2")
            .bind(body.id)
            .bind(claims.cabinet_id)
            .execute(&state.pool)
            .await
            .map_err(|_| ApiError::internal("annulation participation"))?;
        return Err(e);
    }

    lire_participation(&state.pool, claims.cabinet_id, body.id)
        .await
        .map(Json)
}

async fn lire_participation(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    id: Uuid,
) -> Result<ParticipationResponse, ApiError> {
    let row = sqlx::query(
        r#"
        SELECT id, societe_id, detenteur_id, categorie_libelle, nombre_titres, mode,
               groupe_id, date_entree, date_sortie, revision
        FROM participations WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture participation"))?
    .ok_or_else(|| ApiError::not_found("Participation introuvable"))?;
    Ok(ParticipationResponse {
        id: row.try_get("id").map_err(|_| ApiError::internal("id"))?,
        societe_id: row
            .try_get("societe_id")
            .map_err(|_| ApiError::internal("societe"))?,
        detenteur_id: row
            .try_get("detenteur_id")
            .map_err(|_| ApiError::internal("détenteur"))?,
        categorie_libelle: row
            .try_get("categorie_libelle")
            .map_err(|_| ApiError::internal("libellé"))?,
        nombre_titres: row
            .try_get("nombre_titres")
            .map_err(|_| ApiError::internal("nombre"))?,
        mode: row
            .try_get("mode")
            .map_err(|_| ApiError::internal("mode"))?,
        groupe_id: row.try_get("groupe_id").ok(),
        date_entree: row
            .try_get("date_entree")
            .map_err(|_| ApiError::internal("entrée"))?,
        date_sortie: row.try_get("date_sortie").ok(),
        revision: row
            .try_get("revision")
            .map_err(|_| ApiError::internal("revision"))?,
    })
}
