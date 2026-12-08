//! Modèles d'arborescence du cabinet (Réglages) et application sur un classeur vide.

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::conflits::{cle_idempotence, reserver_idempotence};
use crate::error::ApiError;
use crate::routes::collaborateurs::exiger_administrateur;
use crate::routes::dossiers::exiger_dossier_visible;
use crate::state::AppState;

const CARACTERES_INTERDITS_NOM: &[char] = &['\\', '/', ':', '*', '?', '"', '<', '>', '|'];

#[derive(Debug, Serialize, ToSchema)]
pub struct SousChemiseModeleResponse {
    pub id: Uuid,
    pub parent_id: Option<Uuid>,
    pub nom: String,
    pub ordre: i32,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ModeleArborescenceResponse {
    pub id: Uuid,
    pub type_dossier: String,
    pub nom: String,
    pub repertoire_pieces_jointes_id: Option<Uuid>,
    pub repertoire_fusion_id: Option<Uuid>,
    pub repertoire_import_id: Option<Uuid>,
    pub revision: i32,
    pub sous_chemises: Vec<SousChemiseModeleResponse>,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum OperationSousChemiseModele {
    Ajouter {
        id: Uuid,
        #[serde(default)]
        parent_id: Option<Uuid>,
        nom: String,
        #[serde(default)]
        ordre: Option<i32>,
    },
    Renommer {
        id: Uuid,
        nom: String,
    },
    Ordonner {
        id: Uuid,
        ordre: i32,
    },
    Retirer {
        id: Uuid,
    },
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchModeleArborescenceRequest {
    pub idempotence_cle: String,
    /// Absent = inchangé ; `null` JSON = effacer la règle.
    #[serde(default)]
    pub repertoire_pieces_jointes_id: Option<Option<Uuid>>,
    #[serde(default)]
    pub repertoire_fusion_id: Option<Option<Uuid>>,
    #[serde(default)]
    pub repertoire_import_id: Option<Option<Uuid>>,
    #[serde(default)]
    pub operations: Vec<OperationSousChemiseModele>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct AppliquerModeleArborescenceRequest {
    pub idempotence_cle: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct AppliquerModeleArborescenceResponse {
    pub dossier_id: Uuid,
    pub repertoires_crees: i64,
}

fn valider_nom_sous_chemise(nom: &str) -> Result<&str, ApiError> {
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

async fn charger_modele(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
    modele_id: Uuid,
) -> Result<ModeleArborescenceResponse, ApiError> {
    let ligne = sqlx::query_as::<
        _,
        (
            Uuid,
            String,
            String,
            Option<Uuid>,
            Option<Uuid>,
            Option<Uuid>,
            i32,
        ),
    >(
        r#"
        SELECT id, type_dossier, nom,
               repertoire_pieces_jointes_id, repertoire_fusion_id, repertoire_import_id,
               revision
        FROM modeles_arborescence
        WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(modele_id)
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture modèle arborescence"))?
    .ok_or_else(|| ApiError::not_found("Modèle d'arborescence introuvable"))?;

    let sous = sqlx::query_as::<_, (Uuid, Option<Uuid>, String, i32)>(
        r#"
        SELECT id, parent_id, nom, ordre
        FROM modele_sous_chemises
        WHERE modele_id = $1 AND cabinet_id = $2
        ORDER BY parent_id NULLS FIRST, ordre, nom
        "#,
    )
    .bind(modele_id)
    .bind(cabinet_id)
    .fetch_all(pool)
    .await
    .map_err(|_| ApiError::internal("lecture sous-chemises modèle"))?;

    Ok(ModeleArborescenceResponse {
        id: ligne.0,
        type_dossier: ligne.1,
        nom: ligne.2,
        repertoire_pieces_jointes_id: ligne.3,
        repertoire_fusion_id: ligne.4,
        repertoire_import_id: ligne.5,
        revision: ligne.6,
        sous_chemises: sous
            .into_iter()
            .map(|(id, parent_id, nom, ordre)| SousChemiseModeleResponse {
                id,
                parent_id,
                nom,
                ordre,
            })
            .collect(),
    })
}

async fn lister_modeles_cabinet(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
) -> Result<Vec<ModeleArborescenceResponse>, ApiError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        r#"
        SELECT id FROM modeles_arborescence
        WHERE cabinet_id = $1
        ORDER BY type_dossier
        "#,
    )
    .bind(cabinet_id)
    .fetch_all(pool)
    .await
    .map_err(|_| ApiError::internal("liste modèles arborescence"))?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        out.push(charger_modele(pool, cabinet_id, id).await?);
    }
    Ok(out)
}

async fn sous_chemise_du_modele(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    modele_id: Uuid,
    cabinet_id: Uuid,
    sous_id: Uuid,
) -> Result<(Option<Uuid>, String, i32), ApiError> {
    sqlx::query_as::<_, (Option<Uuid>, String, i32)>(
        r#"
        SELECT parent_id, nom, ordre
        FROM modele_sous_chemises
        WHERE id = $1 AND modele_id = $2 AND cabinet_id = $3
        "#,
    )
    .bind(sous_id)
    .bind(modele_id)
    .bind(cabinet_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("lecture sous-chemise modèle"))?
    .ok_or_else(|| ApiError::bad_request("sous-chemise absente de ce modèle"))
}

async fn nom_pris_fratrie(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    modele_id: Uuid,
    parent_id: Option<Uuid>,
    nom: &str,
    exclus: Option<Uuid>,
) -> Result<(), ApiError> {
    let pris = sqlx::query_scalar::<_, bool>(
        r#"
        SELECT EXISTS (
            SELECT 1 FROM modele_sous_chemises
            WHERE modele_id = $1
              AND parent_id IS NOT DISTINCT FROM $2
              AND lower(nom) = lower($3)
              AND ($4::uuid IS NULL OR id <> $4)
        )
        "#,
    )
    .bind(modele_id)
    .bind(parent_id)
    .bind(nom)
    .bind(exclus)
    .fetch_one(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("contrôle nom sous-chemise"))?;
    if pris {
        return Err(ApiError::bad_request(
            "nom déjà pris dans la même sous-chemise",
        ));
    }
    Ok(())
}

async fn prochain_ordre(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    modele_id: Uuid,
    parent_id: Option<Uuid>,
) -> Result<i32, ApiError> {
    let max = sqlx::query_scalar::<_, Option<i32>>(
        r#"
        SELECT MAX(ordre) FROM modele_sous_chemises
        WHERE modele_id = $1 AND parent_id IS NOT DISTINCT FROM $2
        "#,
    )
    .bind(modele_id)
    .bind(parent_id)
    .fetch_one(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("ordre sous-chemise"))?;
    Ok(max.map(|v| v + 1).unwrap_or(0))
}

async fn retirer_sous_arbre(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    modele_id: Uuid,
    cabinet_id: Uuid,
    racine: Uuid,
) -> Result<(), ApiError> {
    let _ = sous_chemise_du_modele(tx, modele_id, cabinet_id, racine).await?;
    let a_supprimer: Vec<(Uuid, i32)> = sqlx::query_as(
        r#"
        WITH RECURSIVE arbre AS (
            SELECT id, 0 AS profondeur
            FROM modele_sous_chemises
            WHERE id = $1 AND modele_id = $2
            UNION ALL
            SELECT s.id, a.profondeur + 1
            FROM modele_sous_chemises s
            INNER JOIN arbre a ON s.parent_id = a.id
        )
        SELECT id, profondeur FROM arbre ORDER BY profondeur DESC
        "#,
    )
    .bind(racine)
    .bind(modele_id)
    .fetch_all(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("arbre sous-chemises"))?;

    for (id, _) in &a_supprimer {
        sqlx::query(
            r#"
            UPDATE modeles_arborescence
            SET repertoire_pieces_jointes_id = CASE
                    WHEN repertoire_pieces_jointes_id = $1 THEN NULL
                    ELSE repertoire_pieces_jointes_id END,
                repertoire_fusion_id = CASE
                    WHEN repertoire_fusion_id = $1 THEN NULL
                    ELSE repertoire_fusion_id END,
                repertoire_import_id = CASE
                    WHEN repertoire_import_id = $1 THEN NULL
                    ELSE repertoire_import_id END
            WHERE id = $2
            "#,
        )
        .bind(id)
        .bind(modele_id)
        .execute(&mut **tx)
        .await
        .map_err(|_| ApiError::internal("libération règles destination"))?;

        sqlx::query(
            r#"
            UPDATE repertoires
            SET origine_modele_sous_chemise_id = NULL
            WHERE origine_modele_sous_chemise_id = $1
            "#,
        )
        .bind(id)
        .execute(&mut **tx)
        .await
        .map_err(|_| ApiError::internal("libération origine modèle"))?;

        sqlx::query("DELETE FROM modele_sous_chemises WHERE id = $1 AND modele_id = $2")
            .bind(id)
            .bind(modele_id)
            .execute(&mut **tx)
            .await
            .map_err(|_| ApiError::internal("retrait sous-chemise modèle"))?;
    }
    Ok(())
}

async fn appliquer_operations(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    modele_id: Uuid,
    cabinet_id: Uuid,
    operations: &[OperationSousChemiseModele],
) -> Result<(), ApiError> {
    for op in operations {
        match op {
            OperationSousChemiseModele::Ajouter {
                id,
                parent_id,
                nom,
                ordre,
            } => {
                let nom = valider_nom_sous_chemise(nom)?.to_owned();
                if let Some(parent) = parent_id {
                    let _ = sous_chemise_du_modele(tx, modele_id, cabinet_id, *parent).await?;
                }
                nom_pris_fratrie(tx, modele_id, *parent_id, &nom, None).await?;
                let ordre = match ordre {
                    Some(o) => *o,
                    None => prochain_ordre(tx, modele_id, *parent_id).await?,
                };
                let existe = sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT 1 FROM modele_sous_chemises WHERE id = $1)",
                )
                .bind(id)
                .fetch_one(&mut **tx)
                .await
                .map_err(|_| ApiError::internal("lecture sous-chemise"))?;
                if existe {
                    // Idempotence locale : même id déjà présent dans ce modèle.
                    let (parent_actuel, nom_actuel, _) =
                        sous_chemise_du_modele(tx, modele_id, cabinet_id, *id).await?;
                    if parent_actuel != *parent_id || !nom_actuel.eq_ignore_ascii_case(&nom) {
                        return Err(ApiError::conflict(
                            "cette sous-chemise existe déjà sous une autre forme",
                        ));
                    }
                    continue;
                }
                sqlx::query(
                    r#"
                    INSERT INTO modele_sous_chemises (
                        id, modele_id, cabinet_id, parent_id, nom, ordre
                    ) VALUES ($1, $2, $3, $4, $5, $6)
                    "#,
                )
                .bind(id)
                .bind(modele_id)
                .bind(cabinet_id)
                .bind(parent_id)
                .bind(&nom)
                .bind(ordre)
                .execute(&mut **tx)
                .await
                .map_err(|_| ApiError::internal("ajout sous-chemise modèle"))?;
            }
            OperationSousChemiseModele::Renommer { id, nom } => {
                let nom = valider_nom_sous_chemise(nom)?.to_owned();
                let (parent_id, _, _) =
                    sous_chemise_du_modele(tx, modele_id, cabinet_id, *id).await?;
                nom_pris_fratrie(tx, modele_id, parent_id, &nom, Some(*id)).await?;
                sqlx::query(
                    r#"
                    UPDATE modele_sous_chemises
                    SET nom = $1
                    WHERE id = $2 AND modele_id = $3
                    "#,
                )
                .bind(&nom)
                .bind(id)
                .bind(modele_id)
                .execute(&mut **tx)
                .await
                .map_err(|_| ApiError::internal("renommage sous-chemise modèle"))?;
            }
            OperationSousChemiseModele::Ordonner { id, ordre } => {
                let _ = sous_chemise_du_modele(tx, modele_id, cabinet_id, *id).await?;
                sqlx::query(
                    r#"
                    UPDATE modele_sous_chemises
                    SET ordre = $1
                    WHERE id = $2 AND modele_id = $3
                    "#,
                )
                .bind(ordre)
                .bind(id)
                .bind(modele_id)
                .execute(&mut **tx)
                .await
                .map_err(|_| ApiError::internal("ordre sous-chemise modèle"))?;
            }
            OperationSousChemiseModele::Retirer { id } => {
                retirer_sous_arbre(tx, modele_id, cabinet_id, *id).await?;
            }
        }
    }
    Ok(())
}

async fn valider_regle_destination(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    modele_id: Uuid,
    cabinet_id: Uuid,
    valeur: Option<Uuid>,
) -> Result<(), ApiError> {
    let Some(id) = valeur else {
        return Ok(());
    };
    let _ = sous_chemise_du_modele(tx, modele_id, cabinet_id, id).await?;
    Ok(())
}

#[utoipa::path(
    get,
    path = "/modeles-arborescence",
    tag = "documents",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Modèles d'arborescence du cabinet", body = Vec<ModeleArborescenceResponse>),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
    )
)]
pub async fn lister_modeles_arborescence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
) -> Result<Json<Vec<ModeleArborescenceResponse>>, ApiError> {
    exiger_administrateur(&state.pool, &claims).await?;
    Ok(Json(
        lister_modeles_cabinet(&state.pool, claims.cabinet_id).await?,
    ))
}

#[utoipa::path(
    patch,
    path = "/modeles-arborescence/{modele_id}",
    tag = "documents",
    security(("bearer_auth" = [])),
    params(("modele_id" = Uuid, Path, description = "Modèle d'arborescence")),
    request_body = PatchModeleArborescenceRequest,
    responses(
        (status = 200, description = "Modèle mis à jour", body = ModeleArborescenceResponse),
        (status = 400, description = "Requête invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
        (status = 404, description = "Modèle introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn patch_modele_arborescence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(modele_id): axum::extract::Path<Uuid>,
    Json(body): Json<PatchModeleArborescenceRequest>,
) -> Result<Json<ModeleArborescenceResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    exiger_administrateur(&state.pool, &claims).await?;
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
        return Ok(Json(
            charger_modele(&state.pool, claims.cabinet_id, modele_id).await?,
        ));
    }

    let existe = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM modeles_arborescence WHERE id = $1 AND cabinet_id = $2)",
    )
    .bind(modele_id)
    .bind(claims.cabinet_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture modèle"))?;
    if !existe {
        return Err(ApiError::not_found("Modèle d'arborescence introuvable"));
    }

    appliquer_operations(&mut tx, modele_id, claims.cabinet_id, &body.operations).await?;

    if let Some(pj) = body.repertoire_pieces_jointes_id {
        valider_regle_destination(&mut tx, modele_id, claims.cabinet_id, pj).await?;
    }
    if let Some(fusion) = body.repertoire_fusion_id {
        valider_regle_destination(&mut tx, modele_id, claims.cabinet_id, fusion).await?;
    }
    if let Some(import) = body.repertoire_import_id {
        valider_regle_destination(&mut tx, modele_id, claims.cabinet_id, import).await?;
    }

    let courant = sqlx::query_as::<_, (Option<Uuid>, Option<Uuid>, Option<Uuid>)>(
        r#"
        SELECT repertoire_pieces_jointes_id, repertoire_fusion_id, repertoire_import_id
        FROM modeles_arborescence
        WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(modele_id)
    .bind(claims.cabinet_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture règles destination"))?;

    let pj_f = body.repertoire_pieces_jointes_id.unwrap_or(courant.0);
    let fusion_f = body.repertoire_fusion_id.unwrap_or(courant.1);
    let import_f = body.repertoire_import_id.unwrap_or(courant.2);
    let ecriture = !body.operations.is_empty()
        || body.repertoire_pieces_jointes_id.is_some()
        || body.repertoire_fusion_id.is_some()
        || body.repertoire_import_id.is_some();
    if ecriture {
        sqlx::query(
            r#"
            UPDATE modeles_arborescence
            SET repertoire_pieces_jointes_id = $2,
                repertoire_fusion_id = $3,
                repertoire_import_id = $4,
                revision = revision + 1
            WHERE id = $1 AND cabinet_id = $5
            "#,
        )
        .bind(modele_id)
        .bind(pj_f)
        .bind(fusion_f)
        .bind(import_f)
        .bind(claims.cabinet_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("mise à jour modèle"))?;
    }

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(Json(
        charger_modele(&state.pool, claims.cabinet_id, modele_id).await?,
    ))
}

#[utoipa::path(
    post,
    path = "/dossiers/{dossier_id}/appliquer-modele-arborescence",
    tag = "documents",
    security(("bearer_auth" = [])),
    params(("dossier_id" = Uuid, Path, description = "Dossier dont le classeur est vide")),
    request_body = AppliquerModeleArborescenceRequest,
    responses(
        (status = 200, description = "Modèle appliqué", body = AppliquerModeleArborescenceResponse),
        (status = 400, description = "Classeur non vide ou type sans modèle", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn appliquer_modele_arborescence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(dossier_id): axum::extract::Path<Uuid>,
    Json(body): Json<AppliquerModeleArborescenceRequest>,
) -> Result<Json<AppliquerModeleArborescenceResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    exiger_dossier_visible(&state, claims.cabinet_id, claims.sub, dossier_id).await?;
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        let crees = sqlx::query_scalar::<_, i64>(
            r#"
            SELECT COUNT(*)::bigint FROM repertoires
            WHERE dossier_id = $1 AND cabinet_id = $2 AND supprime_le IS NULL
            "#,
        )
        .bind(dossier_id)
        .bind(claims.cabinet_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lecture répertoires"))?;
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return Ok(Json(AppliquerModeleArborescenceResponse {
            dossier_id,
            repertoires_crees: crees,
        }));
    }

    let meta = sqlx::query_as::<_, (String, bool)>(
        "SELECT type_dossier, restreint FROM dossiers WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(dossier_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture dossier"))?
    .ok_or_else(|| ApiError::not_found("Dossier introuvable"))?;

    let actifs: i64 = sqlx::query_scalar(
        r#"
        SELECT COUNT(*)::bigint FROM repertoires
        WHERE dossier_id = $1 AND cabinet_id = $2 AND supprime_le IS NULL
        "#,
    )
    .bind(dossier_id)
    .bind(claims.cabinet_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture répertoires"))?;
    if actifs > 0 {
        return Err(ApiError::bad_request("le classeur n'est pas vide"));
    }

    let modele_existe = sqlx::query_scalar::<_, bool>(
        r#"
        SELECT EXISTS (
            SELECT 1 FROM modeles_arborescence
            WHERE cabinet_id = $1 AND type_dossier = $2
        )
        "#,
    )
    .bind(claims.cabinet_id)
    .bind(&meta.0)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture modèle"))?;
    if !modele_existe {
        return Err(ApiError::bad_request(
            "aucun modèle d'arborescence pour ce type de dossier",
        ));
    }

    let visibilite = if meta.1 { "restreint" } else { "public" };
    crate::modeles_arborescence::appliquer_modele_a_dossier(
        &mut tx,
        claims.cabinet_id,
        dossier_id,
        &meta.0,
        visibilite,
    )
    .await?;

    let crees = sqlx::query_scalar::<_, i64>(
        r#"
        SELECT COUNT(*)::bigint FROM repertoires
        WHERE dossier_id = $1 AND cabinet_id = $2 AND supprime_le IS NULL
        "#,
    )
    .bind(dossier_id)
    .bind(claims.cabinet_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture répertoires"))?;

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(Json(AppliquerModeleArborescenceResponse {
        dossier_id,
        repertoires_crees: crees,
    }))
}
