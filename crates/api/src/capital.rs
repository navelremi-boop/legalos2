//! Contrôle d'excédent du capital (miroir de `apps/poste/src/contacts/capital.ts`).

use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::error::ApiError;

#[derive(Debug, Clone)]
pub struct ExcedentCategorie {
    pub libelle: String,
    pub date: String,
    pub detenu: i64,
    pub plafond: i64,
    pub excedent: i64,
}

fn date_francaise(iso: &str) -> String {
    let octets: Vec<&str> = iso.split('-').collect();
    if octets.len() == 3 {
        format!("{}/{}/{}", octets[2], octets[1], octets[0])
    } else {
        iso.to_string()
    }
}

pub fn message_excedent(e: &ExcedentCategorie) -> String {
    format!(
        "À la date du {}, la catégorie « {} » compte {} titres détenus pour {} émis (excédent : {}).",
        date_francaise(&e.date),
        e.libelle,
        e.detenu,
        e.plafond,
        e.excedent
    )
}

/// Titres détenus d'une catégorie à une date (groupes comptés une fois).
pub async fn controler_excedent(
    pool: &PgPool,
    cabinet_id: Uuid,
    societe_id: Uuid,
    a_date: &str,
) -> Result<Vec<ExcedentCategorie>, ApiError> {
    // État applicable : le plus récent dont date_effet ≤ a_date.
    let etat = sqlx::query(
        r#"
        SELECT id FROM capital_etats
        WHERE cabinet_id = $1 AND societe_id = $2 AND date_effet <= $3
        ORDER BY date_effet DESC
        LIMIT 1
        "#,
    )
    .bind(cabinet_id)
    .bind(societe_id)
    .bind(a_date)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture état capital"))?;

    let Some(etat) = etat else {
        return Ok(vec![]);
    };
    let etat_id: Uuid = etat
        .try_get("id")
        .map_err(|_| ApiError::internal("id état"))?;

    let categories = sqlx::query(
        r#"
        SELECT libelle, nombre_titres FROM categories_titres
        WHERE cabinet_id = $1 AND capital_etat_id = $2
        "#,
    )
    .bind(cabinet_id)
    .bind(etat_id)
    .fetch_all(pool)
    .await
    .map_err(|_| ApiError::internal("lecture catégories"))?;

    let mut out = Vec::new();
    for cat in categories {
        let libelle: String = cat
            .try_get("libelle")
            .map_err(|_| ApiError::internal("libellé"))?;
        let plafond: i64 = cat
            .try_get("nombre_titres")
            .map_err(|_| ApiError::internal("nombre titres"))?;

        // Pleine propriété (hors groupe).
        let pleine: i64 = sqlx::query_scalar(
            r#"
            SELECT COALESCE(SUM(nombre_titres), 0)::bigint FROM participations
            WHERE cabinet_id = $1 AND societe_id = $2
              AND categorie_libelle = $3
              AND groupe_id IS NULL
              AND date_entree <= $4
              AND (date_sortie IS NULL OR date_sortie > $4)
            "#,
        )
        .bind(cabinet_id)
        .bind(societe_id)
        .bind(&libelle)
        .bind(a_date)
        .fetch_one(pool)
        .await
        .map_err(|_| ApiError::internal("somme pleine propriété"))?;

        // Groupes distincts encore en vigueur (au moins un membre actif).
        let groupes: i64 = sqlx::query_scalar(
            r#"
            SELECT COALESCE(SUM(g.nombre_titres), 0)::bigint
            FROM participation_groupes g
            WHERE g.cabinet_id = $1 AND g.societe_id = $2
              AND g.categorie_libelle = $3
              AND EXISTS (
                SELECT 1 FROM participations p
                WHERE p.groupe_id = g.id
                  AND p.date_entree <= $4
                  AND (p.date_sortie IS NULL OR p.date_sortie > $4)
              )
            "#,
        )
        .bind(cabinet_id)
        .bind(societe_id)
        .bind(&libelle)
        .bind(a_date)
        .fetch_one(pool)
        .await
        .map_err(|_| ApiError::internal("somme groupes"))?;

        let detenu = pleine + groupes;
        if detenu > plafond {
            out.push(ExcedentCategorie {
                libelle,
                date: a_date.to_string(),
                detenu,
                plafond,
                excedent: detenu - plafond,
            });
        }
    }
    Ok(out)
}

/// Refuse si un excédent apparaît à la date d'entrée (et à aujourd'hui si distincte).
pub async fn refuser_si_excedent(
    pool: &PgPool,
    cabinet_id: Uuid,
    societe_id: Uuid,
    dates: &[&str],
) -> Result<(), ApiError> {
    let mut vues = std::collections::HashSet::new();
    for d in dates {
        if !vues.insert(*d) {
            continue;
        }
        let excedents = controler_excedent(pool, cabinet_id, societe_id, d).await?;
        if let Some(e) = excedents.first() {
            return Err(ApiError::bad_request(message_excedent(e)));
        }
    }
    Ok(())
}
