//! Agenda du dossier : audiences, rendez-vous, tâches, échéances et rappels (§ 4.2 n° 4).

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use sqlx::Acquire;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::auth::jwt::AccessClaims;
use crate::conflits::{
    appliquer_champ_texte, cle_idempotence, noter_historique, reserver_idempotence,
    valider_base_revision, ContexteChamp,
};
use crate::error::ApiError;
use crate::routes::brouillons::double_option;
use crate::routes::dossiers::dossier_visible;
use crate::state::AppState;

const TACHE: &str = "tache";
const ECHEANCE: &str = "echeance";
const TYPES: &[&str] = &["audience", "rendez_vous", TACHE, ECHEANCE];

const DEBUT: &str = "Date de l'élément";
const RAPPEL: &str = "Date du rappel";
const FAIT: &str = "Date de réalisation";

/// Instant RFC 3339, décalage explicite (`Z` ou `±hh:mm`) et date réelle : la seule forme que tous les postes lisent
/// pareil. Plus strict que `time`, qui admet un autre séparateur que `T`, un `z` minuscule et la seconde 60. Une année
/// d'avant 1900 est une faute de frappe, comme sur le poste.
fn instant<'a>(quoi: &str, valeur: &'a str) -> Result<&'a str, ApiError> {
    let valeur = valeur.trim();
    let lisible = valeur.get(10..11) == Some("T")
        && valeur.get(17..19) != Some("60")
        && !valeur.ends_with('z')
        && OffsetDateTime::parse(valeur, &Rfc3339).is_ok_and(|date| date.year() >= 1900);
    if lisible {
        Ok(valeur)
    } else {
        Err(ApiError::bad_request(format!(
            "{quoi} illisible : un jour et une heure qui existent sont attendus"
        )))
    }
}

/// Vide : aucun.
fn instant_facultatif<'a>(
    quoi: &str,
    valeur: Option<&'a str>,
) -> Result<Option<&'a str>, ApiError> {
    valeur
        .filter(|texte| !texte.trim().is_empty())
        .map(|texte| instant(quoi, texte))
        .transpose()
}

/// Sans espaces autour ; vide : aucun.
fn texte_facultatif(valeur: Option<&str>) -> Option<&str> {
    valeur.map(str::trim).filter(|texte| !texte.is_empty())
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerAgendaRequest {
    pub id: Uuid,
    pub idempotence_cle: String,
    /// `audience`, `rendez_vous`, `tache` ou `echeance`.
    pub type_element: String,
    pub titre: String,
    /// Vide : aucune note.
    pub note: Option<String>,
    /// Instant RFC 3339 avec décalage (`Z` ou `±hh:mm`).
    pub debut: String,
    /// Instant RFC 3339 avec décalage ; vide : aucun rappel.
    pub rappel_le: Option<String>,
    pub origine_calcul: Option<String>,
    pub jours_calcul: Option<i32>,
    pub mois_calcul: Option<i32>,
    pub annees_calcul: Option<i32>,
    /// Mois ajoutés au calcul pour la distance (0, 1 ou 2) ; absent : inconnu.
    pub augmentation_mois: Option<i32>,
    /// Instant RFC 3339 avec décalage ; vide : pas fait.
    pub fait_le: Option<String>,
    /// Date d'une échéance calculée changée à la main ; absent : non.
    pub debut_manuel: Option<bool>,
}

#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
pub struct AgendaResponse {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub type_element: String,
    pub titre: String,
    pub note: Option<String>,
    pub debut: String,
    pub rappel_le: Option<String>,
    pub fait_le: Option<String>,
    pub augmentation_mois: Option<i32>,
    pub debut_manuel: bool,
    pub revision: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct RetirerAgendaRequest {
    pub idempotence_cle: String,
    pub confirmer: bool,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchAgendaRequest {
    pub base_revision: i64,
    pub idempotence_cle: String,
    /// Seul changement admis : une tâche saisie à la main devient une échéance (`echeance`).
    pub type_element: Option<String>,
    pub titre: Option<String>,
    /// `null` ou vide enlève la note.
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub note: Option<Option<String>>,
    /// Instant RFC 3339 avec décalage (`Z` ou `±hh:mm`).
    pub debut: Option<String>,
    /// Instant RFC 3339 avec décalage ; `null` ou vide enlève le rappel.
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub rappel_le: Option<Option<String>>,
    pub origine_calcul: Option<String>,
    /// Instant RFC 3339 avec décalage ; `null` ou vide remet l'élément à faire.
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub fait_le: Option<Option<String>>,
    pub debut_manuel: Option<bool>,
}

#[derive(sqlx::FromRow)]
struct ElementCourant {
    dossier_id: Uuid,
    type_element: String,
    titre: String,
    note: Option<String>,
    debut: String,
    rappel_le: Option<String>,
    origine_calcul: Option<String>,
    fait_le: Option<String>,
    debut_manuel: bool,
    revision: i64,
}

/// Une tâche sans calcul peut devenir une échéance ; aucun autre changement de type. Redonner le type actuel ne change
/// rien.
fn valider_type(
    demande: Option<&str>,
    origine_demandee: Option<&str>,
    courant: &ElementCourant,
) -> Result<(), ApiError> {
    let Some(demande) = demande.filter(|type_element| *type_element != courant.type_element) else {
        return Ok(());
    };
    let calculee = [origine_demandee, courant.origine_calcul.as_deref()]
        .into_iter()
        .flatten()
        .any(|origine| !origine.is_empty());
    if demande == ECHEANCE && courant.type_element == TACHE && !calculee {
        Ok(())
    } else {
        Err(ApiError::bad_request(
            "Changement de type impossible : seule une tâche saisie à la main peut devenir une échéance",
        ))
    }
}

/// Résultat du retrait d'un élément d'agenda.
#[derive(Debug, Serialize, ToSchema)]
pub struct RetraitAgendaResponse {
    /// `true` si l'élément a été retiré ; `false` si la requête était un rejeu (clé d'idempotence déjà vue).
    pub retire: bool,
}

#[utoipa::path(
    post,
    path = "/dossiers/{dossier_id}/agenda",
    tag = "agenda",
    security(("bearer_auth" = [])),
    params(("dossier_id" = Uuid, Path, description = "Identifiant du dossier")),
    request_body = CreerAgendaRequest,
    responses(
        (status = 200, description = "Élément d'agenda créé ou déjà présent", body = AgendaResponse),
        (status = 400, description = "Requête invalide (clé d'idempotence, type, titre, instant ou augmentation)", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable ou hors de vos droits", body = crate::error::ApiErrorBody),
    )
)]
pub async fn creer_element(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(dossier_id): axum::extract::Path<Uuid>,
    Json(body): Json<CreerAgendaRequest>,
) -> Result<Json<AgendaResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if !TYPES.contains(&body.type_element.as_str()) {
        return Err(ApiError::bad_request("Type d'agenda inconnu"));
    }
    let titre = body.titre.trim();
    if titre.is_empty() || body.debut.trim().is_empty() {
        return Err(ApiError::bad_request("Titre et début requis"));
    }
    let debut = instant(DEBUT, &body.debut)?;
    let rappel = instant_facultatif(RAPPEL, body.rappel_le.as_deref())?;
    let fait = instant_facultatif(FAIT, body.fait_le.as_deref())?;
    if body
        .augmentation_mois
        .is_some_and(|mois| !(0..=2).contains(&mois))
    {
        return Err(ApiError::bad_request(
            "Augmentation pour distance : aucune, un mois ou deux mois",
        ));
    }
    if !dossier_visible(state.as_ref(), claims.cabinet_id, claims.sub, dossier_id).await? {
        return Err(ApiError::not_found("Dossier introuvable"));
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
        return lire(&state, &claims, body.id).await.map(Json);
    }
    let insere = sqlx::query(
        r#"
        INSERT INTO agenda_elements (
            id, cabinet_id, dossier_id, type_element, titre, debut, rappel_le,
            origine_calcul, jours_calcul, mois_calcul, annees_calcul,
            augmentation_mois, fait_le, debut_manuel, note,
            revision, visibilite, restreint
        )
        SELECT $1, $2, dossiers.id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
               1, dossiers.visibilite, dossiers.restreint
        FROM dossiers
        WHERE dossiers.id = $15 AND dossiers.cabinet_id = $2
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(&body.type_element)
    .bind(titre)
    .bind(debut)
    .bind(rappel)
    .bind(body.origine_calcul.as_deref())
    .bind(body.jours_calcul)
    .bind(body.mois_calcul)
    .bind(body.annees_calcul)
    .bind(body.augmentation_mois)
    .bind(fait)
    .bind(body.debut_manuel.unwrap_or(false))
    .bind(texte_facultatif(body.note.as_deref()))
    .bind(dossier_id)
    .execute(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("création agenda"))?;
    if insere.rows_affected() != 1 {
        return Err(ApiError::bad_request("Élément d'agenda impossible"));
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire(&state, &claims, body.id).await.map(Json)
}

#[utoipa::path(
    patch,
    path = "/agenda/{element_id}",
    tag = "agenda",
    security(("bearer_auth" = [])),
    params(("element_id" = Uuid, Path, description = "Identifiant de l'élément d'agenda")),
    request_body = PatchAgendaRequest,
    responses(
        (status = 200, description = "Élément d'agenda mis à jour", body = AgendaResponse),
        (status = 400, description = "Requête invalide (clé d'idempotence, version de base, instant ou changement de type)", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Élément ou dossier introuvable, ou hors de vos droits", body = crate::error::ApiErrorBody),
    )
)]
pub async fn patch_element(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(element_id): axum::extract::Path<Uuid>,
    Json(body): Json<PatchAgendaRequest>,
) -> Result<Json<AgendaResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let debut = body
        .debut
        .as_deref()
        .map(|valeur| instant(DEBUT, valeur))
        .transpose()?;
    let rappel = body
        .rappel_le
        .as_ref()
        .map(|valeur| instant_facultatif(RAPPEL, valeur.as_deref()))
        .transpose()?;
    let fait = body
        .fait_le
        .as_ref()
        .map(|valeur| instant_facultatif(FAIT, valeur.as_deref()))
        .transpose()?;
    let note = body
        .note
        .as_ref()
        .map(|valeur| texte_facultatif(valeur.as_deref()));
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
        return lire(&state, &claims, element_id).await.map(Json);
    }
    let courant = sqlx::query_as::<_, ElementCourant>(
        r#"
        SELECT dossier_id, type_element, titre, note, debut, rappel_le, origine_calcul,
               fait_le, debut_manuel, revision
        FROM agenda_elements
        WHERE id = $1 AND cabinet_id = $2
        FOR UPDATE
        "#,
    )
    .bind(element_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture agenda"))?
    .ok_or_else(|| ApiError::not_found("Élément d'agenda introuvable"))?;
    if !dossier_visible(
        state.as_ref(),
        claims.cabinet_id,
        claims.sub,
        courant.dossier_id,
    )
    .await?
    {
        return Err(ApiError::not_found("Élément d'agenda introuvable"));
    }
    valider_base_revision(body.base_revision, courant.revision)?;
    valider_type(
        body.type_element.as_deref(),
        body.origine_calcul.as_deref(),
        &courant,
    )?;
    let mut revision = courant.revision;
    let contexte = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: body.base_revision,
        enregistrement_id: element_id,
        table_cible: "agenda_elements",
        dossier_id: Some(courant.dossier_id),
    };
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "type_element",
        body.type_element.as_deref(),
        &courant.type_element,
        &mut revision,
    )
    .await?;
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "titre",
        body.titre.as_deref(),
        &courant.titre,
        &mut revision,
    )
    .await?;
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "note",
        note.map(Option::unwrap_or_default),
        courant.note.as_deref().unwrap_or(""),
        &mut revision,
    )
    .await?;
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "debut",
        debut,
        &courant.debut,
        &mut revision,
    )
    .await?;
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "rappel_le",
        rappel.map(Option::unwrap_or_default),
        courant.rappel_le.as_deref().unwrap_or(""),
        &mut revision,
    )
    .await?;
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "origine_calcul",
        body.origine_calcul.as_deref(),
        courant.origine_calcul.as_deref().unwrap_or(""),
        &mut revision,
    )
    .await?;
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "fait_le",
        fait.map(Option::unwrap_or_default),
        courant.fait_le.as_deref().unwrap_or(""),
        &mut revision,
    )
    .await?;
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "debut_manuel",
        body.debut_manuel
            .map(|manuel| manuel.to_string())
            .as_deref(),
        &courant.debut_manuel.to_string(),
        &mut revision,
    )
    .await?;
    let titre_f = body.titre.as_deref().unwrap_or(&courant.titre);
    let origine_f = body
        .origine_calcul
        .as_deref()
        .or(courant.origine_calcul.as_deref());
    if revision != courant.revision {
        sqlx::query(
            r#"
            UPDATE agenda_elements
            SET titre = $1, debut = $2, rappel_le = $3, origine_calcul = $4,
                fait_le = $5, debut_manuel = $6, type_element = $7, note = $8, revision = $9
            WHERE id = $10
            "#,
        )
        .bind(titre_f)
        .bind(debut.unwrap_or(&courant.debut))
        .bind(rappel.unwrap_or(courant.rappel_le.as_deref()))
        .bind(origine_f.filter(|s| !s.is_empty()))
        .bind(fait.unwrap_or(courant.fait_le.as_deref()))
        .bind(body.debut_manuel.unwrap_or(courant.debut_manuel))
        .bind(
            body.type_element
                .as_deref()
                .unwrap_or(&courant.type_element),
        )
        .bind(note.unwrap_or(courant.note.as_deref()))
        .bind(revision)
        .bind(element_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("mise à jour agenda"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire(&state, &claims, element_id).await.map(Json)
}

#[utoipa::path(
    delete,
    path = "/agenda/{element_id}",
    tag = "agenda",
    security(("bearer_auth" = [])),
    params(("element_id" = Uuid, Path, description = "Identifiant de l'élément d'agenda")),
    request_body = RetirerAgendaRequest,
    responses(
        (status = 200, description = "Élément retiré (ou rejeu d'une requête déjà traitée)", body = RetraitAgendaResponse),
        (status = 400, description = "Requête invalide (confirmation ou clé d'idempotence manquante)", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Élément ou dossier introuvable, ou hors de vos droits", body = crate::error::ApiErrorBody),
    )
)]
pub async fn retirer_element(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(element_id): axum::extract::Path<Uuid>,
    Json(body): Json<RetirerAgendaRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if !body.confirmer {
        return Err(ApiError::bad_request("Confirmation requise"));
    }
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
        return Ok(Json(serde_json::json!({ "retire": false })));
    }
    let courant = sqlx::query_as::<_, (Uuid, String)>(
        r#"
        SELECT dossier_id, titre
        FROM agenda_elements
        WHERE id = $1 AND cabinet_id = $2
        FOR UPDATE
        "#,
    )
    .bind(element_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture agenda"))?
    .ok_or_else(|| ApiError::not_found("Élément d'agenda introuvable"))?;
    if !dossier_visible(state.as_ref(), claims.cabinet_id, claims.sub, courant.0).await? {
        return Err(ApiError::not_found("Élément d'agenda introuvable"));
    }
    noter_historique(
        &mut tx,
        &ContexteChamp {
            cabinet_id: claims.cabinet_id,
            poste_id: claims.poste_id,
            auteur_id: claims.sub,
            base_revision: 1,
            enregistrement_id: element_id,
            table_cible: "agenda_elements",
            dossier_id: Some(courant.0),
        },
        "supprime",
        &courant.1,
    )
    .await?;
    sqlx::query("DELETE FROM agenda_elements WHERE id = $1")
        .bind(element_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("retrait agenda"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(Json(serde_json::json!({ "retire": true })))
}

/// Contrôle le dossier de l'élément : un rejeu répond sans repasser par les contrôles de la route.
async fn lire(
    state: &AppState,
    claims: &AccessClaims,
    element_id: Uuid,
) -> Result<AgendaResponse, ApiError> {
    let element = sqlx::query_as::<_, AgendaResponse>(
        r#"
        SELECT id, dossier_id, type_element, titre, note, debut, rappel_le,
               fait_le, augmentation_mois, debut_manuel, revision
        FROM agenda_elements
        WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(element_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture agenda"))?
    .ok_or_else(|| ApiError::not_found("Élément d'agenda introuvable"))?;
    if !dossier_visible(state, claims.cabinet_id, claims.sub, element.dossier_id).await? {
        return Err(ApiError::not_found("Élément d'agenda introuvable"));
    }
    Ok(element)
}
