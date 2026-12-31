//! Types de diligence du cabinet : création, modification et archivage réservés aux administrateurs. Il n'y a pas de
//! suppression : un type qui ne sert plus s'archive. Le code est attribué par le serveur et ne change jamais.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::conflits::{
    appliquer_champ_i64, appliquer_champ_texte, cle_idempotence, reserver_idempotence,
    valider_base_revision, ContexteChamp,
};
use crate::error::ApiError;
use crate::routes::collaborateurs::exiger_administrateur;
use crate::state::AppState;

const TEMPS_PASSE: &str = "temps_passe";
/// Leur code commande le calcul ou la facturation (temps, montant négatif, honoraire principal ou de résultat).
const A_REGLE_PROPRE: &[&str] = &[TEMPS_PASSE, "forfait", "resultat", "remise"];
const CATEGORIES: &[&str] = &["honoraires", "frais", "debours"];
const UNITES: &[&str] = &["heure", "forfait", "page", "envoi", "km", "unite", "acte"];
const LIBELLE_MAX: usize = 120;
/// Un milliard d'euros : au-delà, une faute de frappe, et un montant que le poste ne calcule plus au centime.
const PRIX_MAX: i64 = 100_000_000_000;

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerTypeDiligenceRequest {
    pub id: Uuid,
    pub idempotence_cle: String,
    pub libelle: String,
    /// `honoraires`, `frais` ou `debours`.
    pub categorie: String,
    /// `heure`, `forfait`, `page`, `envoi`, `km`, `unite` ou `acte`.
    pub unite: String,
    pub prix_defaut_centimes: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchTypeDiligenceRequest {
    pub base_revision: i64,
    pub idempotence_cle: String,
    pub libelle: Option<String>,
    /// Refusée si le type a servi, même à une diligence supprimée.
    pub categorie: Option<String>,
    /// Refusée si le type a servi, même à une diligence supprimée.
    pub unite: Option<String>,
    /// Proposé aux prochaines diligences ; celles qui existent gardent le leur.
    pub prix_defaut_centimes: Option<i64>,
    /// `false` archive le type, `true` le remet.
    pub actif: Option<bool>,
}

#[derive(Debug, Serialize, ToSchema, sqlx::FromRow)]
pub struct TypeDiligenceResponse {
    pub id: Uuid,
    pub code: String,
    pub categorie: String,
    pub libelle: String,
    pub unite: String,
    pub prix_defaut_centimes: i64,
    pub actif: bool,
    /// A porté au moins une diligence.
    pub utilise: bool,
    /// Instant UTC ; absent : actif, ou archivé à une date inconnue.
    pub archive_le: Option<String>,
    pub revision: i64,
}

fn valider_libelle(libelle: &str) -> Result<&str, ApiError> {
    let libelle = libelle.trim();
    if libelle.is_empty()
        || libelle.chars().count() > LIBELLE_MAX
        || libelle.chars().any(char::is_control)
    {
        return Err(ApiError::bad_request(
            "Libellé attendu, sur une ligne, de 120 caractères au plus",
        ));
    }
    Ok(libelle)
}

fn valider_nature(categorie: Option<&str>, unite: Option<&str>) -> Result<(), ApiError> {
    if categorie.is_some_and(|c| !CATEGORIES.contains(&c)) {
        return Err(ApiError::bad_request(
            "Catégorie inconnue : honoraires, frais ou débours",
        ));
    }
    if unite.is_some_and(|u| !UNITES.contains(&u)) {
        return Err(ApiError::bad_request("Unité inconnue"));
    }
    Ok(())
}

fn valider_prix(prix: Option<i64>) -> Result<(), ApiError> {
    if prix.is_some_and(|prix| !(0..=PRIX_MAX).contains(&prix)) {
        return Err(ApiError::bad_request("Prix invalide"));
    }
    Ok(())
}

const LECTURE: &str = r#"
    SELECT id, code, categorie, libelle, unite, prix_defaut_centimes, actif, utilise,
           to_char(archive_le AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS archive_le,
           revision
    FROM types_diligence
    WHERE id = $1 AND cabinet_id = $2
"#;

async fn charger(
    executeur: impl sqlx::PgExecutor<'_>,
    cabinet_id: Uuid,
    id: Uuid,
) -> Result<Option<TypeDiligenceResponse>, ApiError> {
    sqlx::query_as(LECTURE)
        .bind(id)
        .bind(cabinet_id)
        .fetch_optional(executeur)
        .await
        .map_err(|_| ApiError::internal("lecture type de diligence"))
}

fn introuvable() -> ApiError {
    ApiError::not_found("Type de diligence introuvable")
}

#[utoipa::path(
    post,
    path = "/types-diligence",
    tag = "factures",
    security(("bearer_auth" = [])),
    request_body = CreerTypeDiligenceRequest,
    responses(
        (status = 200, description = "Type créé, ou déjà présent (rejeu)", body = TypeDiligenceResponse),
        (status = 400, description = "Libellé, catégorie, unité ou prix invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
        (status = 409, description = "Identifiant déjà pris par un autre type", body = crate::error::ApiErrorBody),
    )
)]
pub async fn creer_type_diligence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<CreerTypeDiligenceRequest>,
) -> Result<Json<TypeDiligenceResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let libelle = valider_libelle(&body.libelle)?;
    valider_nature(Some(&body.categorie), Some(&body.unite))?;
    valider_prix(Some(body.prix_defaut_centimes))?;
    exiger_administrateur(&state.pool, &claims).await?;
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    let nouvelle = reserver_idempotence(&mut tx, &cle).await?;
    let mut cree = false;
    if nouvelle {
        cree = sqlx::query(
            r#"
            INSERT INTO types_diligence (
                id, cabinet_id, code, categorie, libelle, unite, prix_defaut_centimes
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            ON CONFLICT (id) DO NOTHING
            "#,
        )
        .bind(body.id)
        .bind(claims.cabinet_id)
        .bind(format!("cabinet_{}", body.id.simple()))
        .bind(&body.categorie)
        .bind(libelle)
        .bind(&body.unite)
        .bind(body.prix_defaut_centimes)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("création type de diligence"))?
        .rows_affected()
            > 0;
    }
    let present = charger(&mut *tx, claims.cabinet_id, body.id).await?;
    let identique = present.as_ref().is_some_and(|t| {
        t.libelle == libelle
            && t.categorie == body.categorie
            && t.unite == body.unite
            && t.prix_defaut_centimes == body.prix_defaut_centimes
    });
    let present = match present {
        Some(present) if cree || !nouvelle || identique => present,
        _ => {
            return Err(ApiError::conflict(
                "Cet identifiant est déjà celui d'un autre type",
            ))
        }
    };
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(Json(present))
}

#[utoipa::path(
    patch,
    path = "/types-diligence/{type_id}",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("type_id" = Uuid, Path, description = "Type de diligence")),
    request_body = PatchTypeDiligenceRequest,
    responses(
        (status = 200, description = "Type modifié, archivé ou remis ; aucune diligence ni aucun brouillon ne change", body = TypeDiligenceResponse),
        (status = 400, description = "Champ ou version de base invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
        (status = 404, description = "Type introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Unité ou catégorie d'un type utilisé, ou archivage du temps passé", body = crate::error::ApiErrorBody),
    )
)]
pub async fn patch_type_diligence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(type_id): Path<Uuid>,
    Json(body): Json<PatchTypeDiligenceRequest>,
) -> Result<Json<TypeDiligenceResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if body.libelle.is_none()
        && body.categorie.is_none()
        && body.unite.is_none()
        && body.prix_defaut_centimes.is_none()
        && body.actif.is_none()
    {
        return Err(ApiError::bad_request("Aucun champ à appliquer"));
    }
    let libelle = body.libelle.as_deref().map(valider_libelle).transpose()?;
    valider_nature(body.categorie.as_deref(), body.unite.as_deref())?;
    valider_prix(body.prix_defaut_centimes)?;
    exiger_administrateur(&state.pool, &claims).await?;
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    // Une première diligence en cours d'écriture tient ce verrou : son emploi du type sera vu.
    sqlx::query("SELECT 1 FROM types_diligence WHERE id = $1 AND cabinet_id = $2 FOR UPDATE")
        .bind(type_id)
        .bind(claims.cabinet_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("verrou type de diligence"))?;
    let courant = charger(&mut *tx, claims.cabinet_id, type_id)
        .await?
        .ok_or_else(introuvable)?;
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        return Ok(Json(courant));
    }
    valider_base_revision(body.base_revision, courant.revision)?;

    let categorie = body.categorie.as_deref().unwrap_or(&courant.categorie);
    let unite = body.unite.as_deref().unwrap_or(&courant.unite);
    if categorie != courant.categorie || unite != courant.unite {
        if courant.utilise {
            return Err(ApiError::conflict(
                "Ce type a déjà servi : son unité et sa catégorie ne changent plus. Archivez-le et créez-en un autre.",
            ));
        }
        if A_REGLE_PROPRE.contains(&courant.code.as_str()) {
            return Err(ApiError::conflict(
                "Ce type a sa propre règle de calcul : son unité et sa catégorie ne changent pas",
            ));
        }
    }
    let actif = body.actif.unwrap_or(courant.actif);
    if !actif && courant.code == TEMPS_PASSE {
        return Err(ApiError::conflict("Le temps passé ne s'archive pas"));
    }

    let mut revision = courant.revision;
    let contexte = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: body.base_revision,
        enregistrement_id: type_id,
        table_cible: "types_diligence",
        dossier_id: None,
    };
    for (champ, nouvelle, actuelle) in [
        ("libelle", libelle, courant.libelle.as_str()),
        ("categorie", Some(categorie), courant.categorie.as_str()),
        ("unite", Some(unite), courant.unite.as_str()),
        (
            "actif",
            Some(if actif { "true" } else { "false" }),
            if courant.actif { "true" } else { "false" },
        ),
    ] {
        appliquer_champ_texte(&mut tx, &contexte, champ, nouvelle, actuelle, &mut revision).await?;
    }
    appliquer_champ_i64(
        &mut tx,
        &contexte,
        "prix_defaut_centimes",
        body.prix_defaut_centimes,
        courant.prix_defaut_centimes,
        &mut revision,
    )
    .await?;
    if revision != courant.revision {
        sqlx::query(
            r#"
            UPDATE types_diligence
            SET libelle = $2, categorie = $3, unite = $4, prix_defaut_centimes = $5, revision = $6,
                archive_le = CASE WHEN $7 THEN NULL WHEN actif THEN NOW() ELSE archive_le END,
                actif = $7
            WHERE id = $1
            "#,
        )
        .bind(type_id)
        .bind(libelle.unwrap_or(&courant.libelle))
        .bind(categorie)
        .bind(unite)
        .bind(
            body.prix_defaut_centimes
                .unwrap_or(courant.prix_defaut_centimes),
        )
        .bind(revision)
        .bind(actif)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("modification type de diligence"))?;
    }
    let modifie = charger(&mut *tx, claims.cabinet_id, type_id)
        .await?
        .ok_or_else(introuvable)?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(Json(modifie))
}

/// Code du type d'une diligence. Un type archivé n'est plus proposé par les postes ; celle qui le porte encore a été
/// écrite sur un poste qui ignorait l'archivage, et la refuser perdrait la saisie.
pub(crate) async fn code_pour_diligence(
    executeur: impl sqlx::PgExecutor<'_>,
    cabinet_id: Uuid,
    type_id: Uuid,
) -> Result<String, ApiError> {
    sqlx::query_scalar("SELECT code FROM types_diligence WHERE id = $1 AND cabinet_id = $2")
        .bind(type_id)
        .bind(cabinet_id)
        .fetch_optional(executeur)
        .await
        .map_err(|_| ApiError::internal("lecture type diligence"))?
        .ok_or_else(introuvable)
}
