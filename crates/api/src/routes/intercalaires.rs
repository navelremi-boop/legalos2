//! Intercalaires personnalisés (§ 7.4) : API, conflits par champ, retrait explicite.

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use sqlx::Acquire;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::auth::jwt::AccessClaims;
use crate::conflits::{
    appliquer_champ_texte, cle_idempotence, reserver_idempotence, valider_base_revision,
    ContexteChamp,
};
use crate::error::ApiError;
use crate::routes::dossiers::{dossier_visible, exiger_dossier_visible, exiger_visible_pour};
use crate::state::AppState;

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerIntercalaireRequest {
    pub id: Uuid,
    pub idempotence_cle: String,
    pub nom: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct IntercalaireResponse {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub nom: String,
    pub revision: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchIntercalaireRequest {
    pub base_revision: i64,
    pub idempotence_cle: String,
    pub nom: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct RetirerIntercalaireRequest {
    pub idempotence_cle: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct RetirerIntercalaireResponse {
    pub id: Uuid,
    pub retire: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct RattacherElementRequest {
    pub id: Uuid,
    pub idempotence_cle: String,
    /// `mail`, `piece` ou `facture`.
    pub type_element: String,
    /// Message classé, document ou facture du même dossier.
    pub element_id: Uuid,
}

#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
pub struct ElementIntercalaireResponse {
    pub id: Uuid,
    pub intercalaire_id: Uuid,
    pub dossier_id: Uuid,
    pub type_element: String,
    pub element_id: Uuid,
    pub revision: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct DetacherElementRequest {
    pub idempotence_cle: String,
}

#[utoipa::path(
    post,
    path = "/dossiers/{dossier_id}/intercalaires",
    tag = "intercalaires",
    security(("bearer_auth" = [])),
    request_body = CreerIntercalaireRequest,
    responses(
        (status = 200, description = "Intercalaire créé ou déjà présent", body = IntercalaireResponse),
        (status = 400, description = "Requête invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable ou hors de vos droits", body = crate::error::ApiErrorBody),
    )
)]
pub async fn creer_intercalaire(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(dossier_id): axum::extract::Path<Uuid>,
    Json(body): Json<CreerIntercalaireRequest>,
) -> Result<Json<IntercalaireResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let nom = texte_requis(&body.nom, "Nom d'intercalaire requis")?;
    exiger_dossier_visible(&state, claims.cabinet_id, claims.sub, dossier_id).await?;

    sqlx::query(
        r#"
        INSERT INTO intercalaires_personnalises (
            id, cabinet_id, dossier_id, nom, revision, visibilite, restreint
        )
        VALUES (
            $1, $2, $3, $4, 1,
            (SELECT visibilite FROM dossiers WHERE id = $3),
            (SELECT restreint FROM dossiers WHERE id = $3)
        )
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(dossier_id)
    .bind(&nom)
    .execute(&state.pool)
    .await
    .map_err(|_| ApiError::internal("création intercalaire"))?;

    // Identifiant déjà connu : la ligne enregistrée, avec le droit sur son propre dossier.
    let intercalaire = charger_intercalaire(&state, claims.cabinet_id, claims.sub, body.id).await?;
    if intercalaire.dossier_id != dossier_id {
        return Err(ApiError::not_found("Intercalaire introuvable"));
    }
    Ok(Json(intercalaire))
}

#[utoipa::path(
    patch,
    path = "/intercalaires/{intercalaire_id}",
    tag = "intercalaires",
    security(("bearer_auth" = [])),
    request_body = PatchIntercalaireRequest,
    responses(
        (status = 200, description = "Intercalaire mis à jour", body = IntercalaireResponse),
        (status = 400, description = "Requête invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Dossier non autorisé", body = crate::error::ApiErrorBody),
        (status = 404, description = "Intercalaire introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn patch_intercalaire(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(intercalaire_id): axum::extract::Path<Uuid>,
    Json(body): Json<PatchIntercalaireRequest>,
) -> Result<Json<IntercalaireResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let nom = champ_texte_optionnel(body.nom)?;
    if nom.is_none() {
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
        return charger_intercalaire(&state, claims.cabinet_id, claims.sub, intercalaire_id)
            .await
            .map(Json);
    }

    let courant = sqlx::query_as::<_, (Uuid, Uuid, String, i64)>(
        r#"
        SELECT cabinet_id, dossier_id, nom, revision
        FROM intercalaires_personnalises WHERE id = $1 FOR UPDATE
        "#,
    )
    .bind(intercalaire_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture intercalaire"))?
    .ok_or_else(|| ApiError::not_found("Intercalaire introuvable"))?;

    if courant.0 != claims.cabinet_id {
        return Err(ApiError::not_found("Intercalaire introuvable"));
    }
    if !dossier_visible_tx(&mut tx, claims.cabinet_id, claims.sub, courant.1).await? {
        return Err(ApiError::not_found("Intercalaire introuvable"));
    }
    valider_base_revision(body.base_revision, courant.3)?;

    let mut revision = courant.3;
    let contexte = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: body.base_revision,
        enregistrement_id: intercalaire_id,
        table_cible: "intercalaires_personnalises",
        dossier_id: Some(courant.1),
    };
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "nom",
        nom.as_deref(),
        &courant.2,
        &mut revision,
    )
    .await?;

    let nom_f = nom.as_deref().unwrap_or(&courant.2);
    if revision != courant.3 {
        sqlx::query(
            r#"UPDATE intercalaires_personnalises SET nom = $1, revision = $2 WHERE id = $3"#,
        )
        .bind(nom_f)
        .bind(revision)
        .bind(intercalaire_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("mise à jour intercalaire"))?;
    }

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    Ok(Json(IntercalaireResponse {
        id: intercalaire_id,
        dossier_id: courant.1,
        nom: nom_f.to_owned(),
        revision,
    }))
}

#[utoipa::path(
    delete,
    path = "/intercalaires/{intercalaire_id}",
    tag = "intercalaires",
    security(("bearer_auth" = [])),
    request_body = RetirerIntercalaireRequest,
    responses(
        (status = 200, description = "Intercalaire retiré (éléments métier conservés)", body = RetirerIntercalaireResponse),
        (status = 400, description = "Requête invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Dossier non autorisé", body = crate::error::ApiErrorBody),
        (status = 404, description = "Intercalaire introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn retirer_intercalaire(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(intercalaire_id): axum::extract::Path<Uuid>,
    Json(body): Json<RetirerIntercalaireRequest>,
) -> Result<Json<RetirerIntercalaireResponse>, ApiError> {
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
        let dossier_id = sqlx::query_scalar::<_, Uuid>(
            "SELECT dossier_id FROM intercalaires_personnalises WHERE id = $1 AND cabinet_id = $2",
        )
        .bind(intercalaire_id)
        .bind(claims.cabinet_id)
        .fetch_optional(&state.pool)
        .await
        .map_err(|_| ApiError::internal("lecture intercalaire"))?;
        return rejeu_retrait(
            &state,
            &claims,
            intercalaire_id,
            dossier_id,
            "Intercalaire introuvable",
        )
        .await;
    }

    let courant = sqlx::query_as::<_, (Uuid, Uuid)>(
        r#"
        SELECT cabinet_id, dossier_id
        FROM intercalaires_personnalises WHERE id = $1 FOR UPDATE
        "#,
    )
    .bind(intercalaire_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture intercalaire"))?
    .ok_or_else(|| ApiError::not_found("Intercalaire introuvable"))?;

    if courant.0 != claims.cabinet_id {
        return Err(ApiError::not_found("Intercalaire introuvable"));
    }
    if !dossier_visible_tx(&mut tx, claims.cabinet_id, claims.sub, courant.1).await? {
        return Err(ApiError::not_found("Intercalaire introuvable"));
    }

    // CASCADE sur intercalaire_elements uniquement — pas sur mails / pièces / factures.
    sqlx::query(r#"DELETE FROM intercalaires_personnalises WHERE id = $1"#)
        .bind(intercalaire_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("retrait intercalaire"))?;

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    Ok(Json(RetirerIntercalaireResponse {
        id: intercalaire_id,
        retire: true,
    }))
}

#[utoipa::path(
    post,
    path = "/intercalaires/{intercalaire_id}/elements",
    tag = "intercalaires",
    security(("bearer_auth" = [])),
    request_body = RattacherElementRequest,
    responses(
        (status = 200, description = "Élément rattaché (reste dans le chrono)", body = ElementIntercalaireResponse),
        (status = 400, description = "Requête invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Intercalaire introuvable ou hors de vos droits, ou élément absent de ce dossier", body = crate::error::ApiErrorBody),
        (status = 409, description = "Élément déjà rattaché à cet intercalaire", body = crate::error::ApiErrorBody),
    )
)]
pub async fn rattacher_element(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(intercalaire_id): axum::extract::Path<Uuid>,
    Json(body): Json<RattacherElementRequest>,
) -> Result<Json<ElementIntercalaireResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let requete_objet = requete_objet(&body.type_element)?;

    let intercalaire = sqlx::query_as::<_, (Uuid, Uuid, String, bool)>(
        r#"
        SELECT cabinet_id, dossier_id, visibilite, restreint
        FROM intercalaires_personnalises WHERE id = $1
        "#,
    )
    .bind(intercalaire_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture intercalaire"))?
    .ok_or_else(|| ApiError::not_found("Intercalaire introuvable"))?;

    if intercalaire.0 != claims.cabinet_id {
        return Err(ApiError::not_found("Intercalaire introuvable"));
    }
    exiger_visible_pour(
        &state,
        claims.cabinet_id,
        claims.sub,
        intercalaire.1,
        "Intercalaire introuvable",
    )
    .await?;

    // Rejeu : le lien enregistré suffit, même si l'élément a été supprimé depuis.
    let mut lien = lire_lien(&state, body.id).await?;
    if lien.is_none() {
        let existe = sqlx::query_scalar::<_, bool>(requete_objet)
            .bind(body.element_id)
            .bind(claims.cabinet_id)
            .bind(intercalaire.1)
            .fetch_one(&state.pool)
            .await
            .map_err(|_| ApiError::internal("vérification élément"))?;
        if !existe {
            return Err(ApiError::not_found("Élément introuvable dans ce dossier"));
        }
        sqlx::query(
            r#"
            INSERT INTO intercalaire_elements (
                id, intercalaire_id, dossier_id, type_element, element_id,
                revision, visibilite, restreint
            )
            VALUES ($1, $2, $3, $4, $5, 1, $6, $7)
            ON CONFLICT (id) DO NOTHING
            "#,
        )
        .bind(body.id)
        .bind(intercalaire_id)
        .bind(intercalaire.1)
        .bind(&body.type_element)
        .bind(body.element_id)
        .bind(&intercalaire.2)
        .bind(intercalaire.3)
        .execute(&state.pool)
        .await
        .map_err(|e| {
            if let sqlx::Error::Database(db) = &e {
                if db.constraint() == Some("intercalaire_elements_unique") {
                    return ApiError::conflict("Élément déjà rattaché à cet intercalaire");
                }
            }
            ApiError::internal("rattachement élément")
        })?;
        lien = lire_lien(&state, body.id).await?;
    }
    // Identifiant déjà pris par un autre lien : rien n'en est dit.
    lien.filter(|lien| {
        lien.intercalaire_id == intercalaire_id
            && lien.type_element == body.type_element
            && lien.element_id == body.element_id
    })
    .map(Json)
    .ok_or_else(|| ApiError::not_found("Rattachement introuvable"))
}

#[utoipa::path(
    delete,
    path = "/intercalaire-elements/{element_lien_id}",
    tag = "intercalaires",
    security(("bearer_auth" = [])),
    request_body = DetacherElementRequest,
    responses(
        (status = 200, description = "Rattachement retiré (élément métier conservé)", body = RetirerIntercalaireResponse),
        (status = 400, description = "Requête invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Rattachement introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn detacher_element(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(element_lien_id): axum::extract::Path<Uuid>,
    Json(body): Json<DetacherElementRequest>,
) -> Result<Json<RetirerIntercalaireResponse>, ApiError> {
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
        let dossier_id = sqlx::query_scalar::<_, Uuid>(
            "SELECT dossier_id FROM intercalaire_elements WHERE id = $1 AND cabinet_id = $2",
        )
        .bind(element_lien_id)
        .bind(claims.cabinet_id)
        .fetch_optional(&state.pool)
        .await
        .map_err(|_| ApiError::internal("lecture rattachement"))?;
        return rejeu_retrait(
            &state,
            &claims,
            element_lien_id,
            dossier_id,
            "Rattachement introuvable",
        )
        .await;
    }

    let row = sqlx::query_as::<_, (Uuid, Uuid)>(
        r#"
        SELECT e.dossier_id, i.cabinet_id
        FROM intercalaire_elements e
        INNER JOIN intercalaires_personnalises i ON i.id = e.intercalaire_id
        WHERE e.id = $1
        FOR UPDATE OF e
        "#,
    )
    .bind(element_lien_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture rattachement"))?
    .ok_or_else(|| ApiError::not_found("Rattachement introuvable"))?;

    if row.1 != claims.cabinet_id {
        return Err(ApiError::not_found("Rattachement introuvable"));
    }
    if !dossier_visible_tx(&mut tx, claims.cabinet_id, claims.sub, row.0).await? {
        return Err(ApiError::not_found("Rattachement introuvable"));
    }

    sqlx::query(r#"DELETE FROM intercalaire_elements WHERE id = $1"#)
        .bind(element_lien_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("détachement élément"))?;

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    Ok(Json(RetirerIntercalaireResponse {
        id: element_lien_id,
        retire: true,
    }))
}

/// Présence de l'élément (`$1`) dans le cabinet (`$2`) et le dossier (`$3`). Un document à la corbeille n'y est plus.
fn requete_objet(type_element: &str) -> Result<&'static str, ApiError> {
    match type_element {
        "mail" => Ok(
            "SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1 AND cabinet_id = $2 AND dossier_id = $3 AND etat_classement = 'classe')",
        ),
        "piece" => Ok(
            "SELECT EXISTS (SELECT 1 FROM documents WHERE id = $1 AND cabinet_id = $2 AND dossier_id = $3 AND supprime_le IS NULL)",
        ),
        "facture" => Ok(
            "SELECT EXISTS (SELECT 1 FROM factures WHERE id = $1 AND cabinet_id = $2 AND dossier_id = $3)",
        ),
        _ => Err(ApiError::bad_request(
            "Type d'élément inconnu : mail, piece ou facture",
        )),
    }
}

async fn lire_lien(
    state: &AppState,
    lien_id: Uuid,
) -> Result<Option<ElementIntercalaireResponse>, ApiError> {
    sqlx::query_as(
        r#"
        SELECT id, intercalaire_id, dossier_id, type_element, element_id, revision
        FROM intercalaire_elements WHERE id = $1
        "#,
    )
    .bind(lien_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture rattachement"))
}

/// Clé déjà connue : `retire` dit si la ligne est partie. Une ligne encore là n'est annoncée qu'à qui voit son dossier.
async fn rejeu_retrait(
    state: &AppState,
    claims: &AccessClaims,
    id: Uuid,
    dossier_restant: Option<Uuid>,
    introuvable: &'static str,
) -> Result<Json<RetirerIntercalaireResponse>, ApiError> {
    if let Some(dossier_id) = dossier_restant {
        exiger_visible_pour(
            state,
            claims.cabinet_id,
            claims.sub,
            dossier_id,
            introuvable,
        )
        .await?;
    }
    Ok(Json(RetirerIntercalaireResponse {
        id,
        retire: dossier_restant.is_none(),
    }))
}

async fn charger_intercalaire(
    state: &AppState,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    intercalaire_id: Uuid,
) -> Result<IntercalaireResponse, ApiError> {
    let row = sqlx::query_as::<_, (Uuid, String, i64)>(
        r#"
        SELECT dossier_id, nom, revision
        FROM intercalaires_personnalises
        WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(intercalaire_id)
    .bind(cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture intercalaire"))?
    .ok_or_else(|| ApiError::not_found("Intercalaire introuvable"))?;
    if !dossier_visible(state, cabinet_id, utilisateur_id, row.0).await? {
        return Err(ApiError::not_found("Intercalaire introuvable"));
    }
    Ok(IntercalaireResponse {
        id: intercalaire_id,
        dossier_id: row.0,
        nom: row.1,
        revision: row.2,
    })
}

async fn dossier_visible_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    dossier_id: Uuid,
) -> Result<bool, ApiError> {
    let row = sqlx::query_as::<_, (bool,)>(
        r#"
        SELECT (
            d.cabinet_id = $2
            AND (
                d.restreint = FALSE
                OR EXISTS (
                    SELECT 1 FROM dossier_acces a
                    WHERE a.dossier_id = d.id AND a.utilisateur_id = $3
                )
            )
        )
        FROM dossiers d
        WHERE d.id = $1
        "#,
    )
    .bind(dossier_id)
    .bind(cabinet_id)
    .bind(utilisateur_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture droit dossier"))?;
    Ok(row.is_some_and(|v| v.0))
}

fn champ_texte_optionnel(valeur: Option<String>) -> Result<Option<String>, ApiError> {
    let Some(valeur) = valeur else {
        return Ok(None);
    };
    let valeur = valeur.trim().to_owned();
    if valeur.is_empty() {
        return Err(ApiError::bad_request("Champ vide"));
    }
    Ok(Some(valeur))
}

fn texte_requis(valeur: &str, message: &str) -> Result<String, ApiError> {
    let texte = valeur.trim();
    if texte.is_empty() {
        return Err(ApiError::bad_request(message));
    }
    Ok(texte.to_owned())
}
