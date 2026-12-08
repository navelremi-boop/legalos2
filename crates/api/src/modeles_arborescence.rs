//! Application d'un modèle d'arborescence à la création d'un dossier.

use std::collections::HashMap;

use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::ApiError;

/// Recrée les sous-chemises du modèle du type dans le dossier (même transaction).
/// Idempotent : si le dossier a déjà des répertoires, ne fait rien.
pub async fn appliquer_modele_a_dossier(
    conn: &mut PgConnection,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    type_dossier: &str,
    visibilite: &str,
) -> Result<(), ApiError> {
    let deja: i64 = sqlx::query_scalar(
        r#"
        SELECT COUNT(*)::bigint FROM repertoires
        WHERE dossier_id = $1 AND cabinet_id = $2 AND supprime_le IS NULL
        "#,
    )
    .bind(dossier_id)
    .bind(cabinet_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("lecture répertoires"))?;
    if deja > 0 {
        return Ok(());
    }

    let modele_id: Option<Uuid> = sqlx::query_scalar(
        r#"
        SELECT id FROM modeles_arborescence
        WHERE cabinet_id = $1 AND type_dossier = $2
        "#,
    )
    .bind(cabinet_id)
    .bind(type_dossier)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("lecture modèle arborescence"))?;
    let Some(modele_id) = modele_id else {
        return Ok(());
    };

    let noeuds: Vec<(Uuid, Option<Uuid>, String, i32)> = sqlx::query_as(
        r#"
        WITH RECURSIVE arbre AS (
            SELECT id, parent_id, nom, ordre, 0 AS profondeur
            FROM modele_sous_chemises
            WHERE modele_id = $1 AND parent_id IS NULL
            UNION ALL
            SELECT s.id, s.parent_id, s.nom, s.ordre, a.profondeur + 1
            FROM modele_sous_chemises s
            INNER JOIN arbre a ON s.parent_id = a.id
        )
        SELECT id, parent_id, nom, ordre
        FROM arbre
        ORDER BY profondeur, ordre, nom
        "#,
    )
    .bind(modele_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("lecture sous-chemises modèle"))?;

    let mut correspondance: HashMap<Uuid, Uuid> = HashMap::new();
    for (modele_sous_id, parent_modele, nom, ordre) in noeuds {
        let nouveau_id = Uuid::now_v7();
        let parent_reel = parent_modele.and_then(|p| correspondance.get(&p).copied());
        sqlx::query(
            r#"
            INSERT INTO repertoires (
                id, cabinet_id, dossier_id, parent_id, nom, ordre,
                visibilite, dossier_texte, revision, origine_modele_sous_chemise_id
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $3::text, 1, $8)
            "#,
        )
        .bind(nouveau_id)
        .bind(cabinet_id)
        .bind(dossier_id)
        .bind(parent_reel)
        .bind(&nom)
        .bind(ordre)
        .bind(visibilite)
        .bind(modele_sous_id)
        .execute(&mut *conn)
        .await
        .map_err(|_| ApiError::internal("création sous-chemise modèle"))?;
        correspondance.insert(modele_sous_id, nouveau_id);
    }
    Ok(())
}
