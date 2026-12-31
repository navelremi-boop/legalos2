//! Relances de facture : aperçu, historique, enregistrement après mise en file d'envoi.

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::droits::{dossier_ouvert, exiger_visible_pour};
use crate::error::ApiError;
use crate::state::AppState;

#[derive(Debug, Serialize, ToSchema)]
pub struct RelanceApercuResponse {
    pub niveau: i32,
    pub destinataire: String,
    pub objet: String,
    pub corps_html: String,
    pub modele_id: Uuid,
    pub modele_nom: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct RelanceLigne {
    pub id: Uuid,
    pub niveau: i32,
    pub destinataire: String,
    pub objet: String,
    pub envoi_id: Uuid,
    pub cree_le: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct EnregistrerRelanceRequest {
    pub idempotence_cle: String,
    pub envoi_id: Uuid,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct RelanceResponse {
    pub id: Uuid,
    pub niveau: i32,
    pub destinataire: String,
    pub objet: String,
    pub envoi_id: Uuid,
    pub etat_envoi: String,
}

fn format_euros(centimes: i64) -> String {
    let neg = centimes < 0;
    let abs = centimes.unsigned_abs();
    let euros = abs / 100;
    let cts = abs % 100;
    let corps = format!("{euros},{cts:02} €");
    if neg {
        format!("-{corps}")
    } else {
        corps
    }
}

fn nom_modele(niveau: i32) -> &'static str {
    if niveau <= 1 {
        "Premier rappel"
    } else {
        "Second rappel"
    }
}

struct FactureRelance {
    dossier_id: Uuid,
    contact_id: Option<Uuid>,
    ttc: i64,
    numero: Option<i64>,
}

async fn facture_pour_relance(
    state: &AppState,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    id: Uuid,
) -> Result<FactureRelance, ApiError> {
    let row = sqlx::query_as::<_, (Uuid, Option<Uuid>, String, String, i64, Option<i64>, bool)>(
        "SELECT dossier_id, contact_id, type, statut, montant_ttc_centimes, numero, irrecouvrable FROM factures WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture facture"))?
    .ok_or_else(|| ApiError::not_found("Facture introuvable"))?;
    exiger_visible_pour(
        &state.pool,
        cabinet_id,
        utilisateur_id,
        row.0,
        "Facture introuvable",
    )
    .await?;
    if row.3 != "validee" {
        return Err(ApiError::conflict("Facture non validée"));
    }
    if row.2 != "facture" {
        return Err(ApiError::bad_request("Un avoir ne se relance pas"));
    }
    if row.6 {
        return Err(ApiError::conflict(
            "Créance irrécouvrable : relance impossible tant qu'elle n'est pas levée.",
        ));
    }
    Ok(FactureRelance {
        dossier_id: row.0,
        contact_id: row.1,
        ttc: row.4,
        numero: row.5,
    })
}

async fn construire_apercu(
    state: &AppState,
    cabinet_id: Uuid,
    facture_id: Uuid,
    facture: &FactureRelance,
) -> Result<RelanceApercuResponse, ApiError> {
    let contact = facture
        .contact_id
        .ok_or_else(|| ApiError::bad_request("Facture sans client"))?;
    let destinataire = email_client(&state.pool, cabinet_id, contact).await?;
    let reste = reste_du(&state.pool, facture_id, facture.ttc).await?;
    if reste <= 0 {
        return Err(ApiError::bad_request("Facture soldée : aucune relance"));
    }
    let niveau = prochain_niveau(&state.pool, facture_id).await?;
    let (modele_id, objet_m, corps_m) = charger_modele(&state.pool, cabinet_id, niveau).await?;
    let numero_txt = facture
        .numero
        .map(|n| n.to_string())
        .unwrap_or_else(|| "—".to_owned());
    let montant = format_euros(facture.ttc);
    let reste_txt = format_euros(reste);
    Ok(RelanceApercuResponse {
        niveau,
        destinataire,
        objet: fusionner(&objet_m, &numero_txt, &montant, &reste_txt),
        corps_html: fusionner(&corps_m, &numero_txt, &montant, &reste_txt),
        modele_id,
        modele_nom: nom_modele(niveau).to_owned(),
    })
}

async fn email_client(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    contact_id: Uuid,
) -> Result<String, ApiError> {
    let email = sqlx::query_as::<_, (Option<String>,)>(
        "SELECT NULLIF(btrim(email), '') FROM contacts WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(contact_id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture contact"))?
    .and_then(|r| r.0);
    if let Some(email) = email {
        return Ok(email);
    }
    let coord = sqlx::query_as::<_, (String,)>(
        r#"
        SELECT btrim(valeur) FROM contact_coordonnees
        WHERE contact_id = $1 AND genre = 'email' AND btrim(valeur) <> ''
        ORDER BY principale DESC, cree_le ASC
        LIMIT 1
        "#,
    )
    .bind(contact_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture coordonnée"))?;
    coord
        .map(|r| r.0)
        .ok_or_else(|| ApiError::bad_request("Aucun e-mail sur la fiche du client"))
}

async fn reste_du(pool: &sqlx::PgPool, facture_id: Uuid, ttc: i64) -> Result<i64, ApiError> {
    let encaisse = sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE(SUM(montant_centimes), 0)::bigint FROM facture_encaissements WHERE facture_id = $1",
    )
    .bind(facture_id)
    .fetch_one(pool)
    .await
    .map_err(|_| ApiError::internal("somme encaissements"))?;
    Ok((ttc - encaisse).max(0))
}

async fn prochain_niveau(pool: &sqlx::PgPool, facture_id: Uuid) -> Result<i32, ApiError> {
    let n = sqlx::query_as::<_, (i64,)>(
        "SELECT COUNT(*)::bigint FROM facture_relances WHERE facture_id = $1",
    )
    .bind(facture_id)
    .fetch_one(pool)
    .await
    .map_err(|_| ApiError::internal("compte relances"))?
    .0;
    Ok(i32::try_from(n + 1).unwrap_or(i32::MAX))
}

async fn charger_modele(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    niveau: i32,
) -> Result<(Uuid, String, String), ApiError> {
    let nom = nom_modele(niveau);
    let row = sqlx::query_as::<_, (Uuid, String, String)>(
        r#"
        SELECT id, objet, COALESCE(corps_html, '')
        FROM modeles_message
        WHERE cabinet_id = $1 AND actif AND lower(nom) = lower($2)
        ORDER BY ordre ASC
        LIMIT 1
        "#,
    )
    .bind(cabinet_id)
    .bind(nom)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture modèle"))?
    .ok_or_else(|| {
        ApiError::bad_request(format!(
            "Modèle de relance « {nom} » absent. Créez-le dans Messagerie → Modèles."
        ))
    })?;
    Ok(row)
}

fn fusionner(modele: &str, numero: &str, montant: &str, reste: &str) -> String {
    modele
        .replace("{{numero}}", numero)
        .replace("{{montant_ttc}}", montant)
        .replace("{{reste}}", reste)
}

#[utoipa::path(
    post,
    path = "/factures/{id}/relances/apercu",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Facture validée à relancer")),
    responses(
        (status = 200, description = "Aperçu du prochain rappel (sans écriture)", body = RelanceApercuResponse),
        (status = 400, description = "Avoir, soldée, sans e-mail ou modèle absent", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Non validée ou irrécouvrable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn apercu_relance(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> Result<Json<RelanceApercuResponse>, ApiError> {
    let facture = facture_pour_relance(&state, claims.cabinet_id, claims.sub, id).await?;
    Ok(Json(
        construire_apercu(&state, claims.cabinet_id, id, &facture).await?,
    ))
}

#[utoipa::path(
    get,
    path = "/factures/{id}/relances",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Facture")),
    responses(
        (status = 200, description = "Historique des relances", body = Vec<RelanceLigne>),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Facture non validée", body = crate::error::ApiErrorBody),
    )
)]
pub async fn lister_relances(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> Result<Json<Vec<RelanceLigne>>, ApiError> {
    let _ = facture_pour_relance(&state, claims.cabinet_id, claims.sub, id).await?;
    let rows = sqlx::query_as::<_, (Uuid, i32, String, String, Uuid, time::OffsetDateTime)>(
        r#"
        SELECT id, niveau, destinataire, objet, envoi_id, cree_le
        FROM facture_relances
        WHERE facture_id = $1 AND cabinet_id = $2
        ORDER BY niveau ASC
        "#,
    )
    .bind(id)
    .bind(claims.cabinet_id)
    .fetch_all(&state.pool)
    .await
    .map_err(|_| ApiError::internal("liste relances"))?;
    Ok(Json(
        rows.into_iter()
            .map(
                |(rid, niveau, destinataire, objet, envoi_id, cree_le)| RelanceLigne {
                    id: rid,
                    niveau,
                    destinataire,
                    objet,
                    envoi_id,
                    cree_le: cree_le
                        .format(&time::format_description::well_known::Rfc3339)
                        .unwrap_or_default(),
                },
            )
            .collect(),
    ))
}

#[utoipa::path(
    post,
    path = "/factures/{id}/relances",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Facture validée")),
    request_body = EnregistrerRelanceRequest,
    responses(
        (status = 200, description = "Relance enregistrée (historique) ; rejeu idempotent", body = RelanceResponse),
        (status = 400, description = "Envoi invalide, soldée, sans e-mail ou modèle", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture ou envoi introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Non validée ou irrécouvrable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn enregistrer_relance(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
    Json(body): Json<EnregistrerRelanceRequest>,
) -> Result<Json<RelanceResponse>, ApiError> {
    let cle = body.idempotence_cle.trim();
    if cle.len() < 8 {
        return Err(ApiError::bad_request("Clé d'idempotence trop courte"));
    }
    // La clé est commune au cabinet : elle ne rend que la relance de cette facture, dans un dossier visible.
    let deja = sqlx::query_as::<_, (Uuid, i32, String, String, Uuid, String)>(concat!(
        r#"
        SELECT r.id, r.niveau, r.destinataire, r.objet, r.envoi_id, e.etat
        FROM facture_relances r
        JOIN file_envoi e ON e.id = r.envoi_id
        JOIN factures f ON f.id = r.facture_id
        WHERE r.cabinet_id = $1 AND r.idempotence_cle = $2 AND r.facture_id = $3
          AND "#,
        dossier_ouvert!("f.dossier_id", "$1", "$4")
    ))
    .bind(claims.cabinet_id)
    .bind(cle)
    .bind(id)
    .bind(claims.sub)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("idempotence relance"))?;
    if let Some((rid, niveau, destinataire, objet, envoi_id, etat)) = deja {
        return Ok(Json(RelanceResponse {
            id: rid,
            niveau,
            destinataire,
            objet,
            envoi_id,
            etat_envoi: etat,
        }));
    }

    let facture = facture_pour_relance(&state, claims.cabinet_id, claims.sub, id).await?;
    let _ = facture.dossier_id;
    let apercu = construire_apercu(&state, claims.cabinet_id, id, &facture).await?;

    let envoi = sqlx::query_as::<_, (Uuid, String, String, String)>(
        r#"
        SELECT id, etat, destinataire, objet
        FROM file_envoi
        WHERE id = $1 AND cabinet_id = $2 AND auteur_id = $3
        "#,
    )
    .bind(body.envoi_id)
    .bind(claims.cabinet_id)
    .bind(claims.sub)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture envoi"))?
    .ok_or_else(|| ApiError::not_found("Envoi introuvable"))?;
    if envoi.1 != "en_attente" {
        return Err(ApiError::bad_request(
            "Validez l'envoi (mettre en attente) avant d'enregistrer la relance",
        ));
    }

    let relance_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO facture_relances (
            id, cabinet_id, facture_id, niveau, modele_id, envoi_id,
            destinataire, objet, auteur_id, idempotence_cle
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        "#,
    )
    .bind(relance_id)
    .bind(claims.cabinet_id)
    .bind(id)
    .bind(apercu.niveau)
    .bind(apercu.modele_id)
    .bind(body.envoi_id)
    .bind(&apercu.destinataire)
    .bind(&apercu.objet)
    .bind(claims.sub)
    .bind(cle)
    .execute(&state.pool)
    .await
    .map_err(|err| {
        if matches!(&err, sqlx::Error::Database(e) if e.code().as_deref() == Some("23505")) {
            ApiError::conflict("Relance déjà enregistrée pour ce niveau")
        } else {
            ApiError::internal("enregistrement relance")
        }
    })?;

    Ok(Json(RelanceResponse {
        id: relance_id,
        niveau: apercu.niveau,
        destinataire: apercu.destinataire,
        objet: apercu.objet,
        envoi_id: body.envoi_id,
        etat_envoi: envoi.1,
    }))
}
