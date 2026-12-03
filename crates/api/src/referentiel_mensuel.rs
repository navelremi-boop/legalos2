//! Mise à jour mensuelle du référentiel DILA pour chaque cabinet.
//! Déclenche aussi une sync à la demande (`POST /cabinet/referentiel/synchroniser`).

use std::time::Duration;

use sqlx::Row;
use uuid::Uuid;

use crate::routes::referentiel::synchroniser_cabinet;

/// Intervalle entre deux balayages (un jour) ; sync si `maj_le` a plus de 30 jours ou est NULL.
const BALAYAGE_SECS: u64 = 24 * 60 * 60;
const AGE_MAX_JOURS: i64 = 30;

pub fn demarrer(pool: sqlx::PgPool) {
    tokio::spawn(async move {
        // Premier passage après un délai court : laisser l'API démarrer.
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            if let Err(err) = balayer(&pool).await {
                tracing::warn!(erreur = %err, "référentiel mensuel : balayage en échec");
            }
            tokio::time::sleep(Duration::from_secs(BALAYAGE_SECS)).await;
        }
    });
}

async fn balayer(pool: &sqlx::PgPool) -> Result<(), String> {
    let rows = sqlx::query(
        r#"
        SELECT c.id
        FROM cabinets c
        LEFT JOIN cabinet_referentiel_prefs p ON p.cabinet_id = c.id
        WHERE p.maj_le IS NULL
           OR p.maj_le < NOW() - make_interval(days => $1::int)
        "#,
    )
    .bind(AGE_MAX_JOURS as i32)
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;

    for row in rows {
        let cabinet_id: Uuid = row.try_get("id").map_err(|e| e.to_string())?;
        match synchroniser_cabinet(pool, cabinet_id).await {
            Ok(r) => tracing::info!(
                %cabinet_id,
                crees = r.crees,
                maj = r.mis_a_jour,
                retires = r.retires,
                "référentiel mensuel : sync"
            ),
            Err(e) => tracing::warn!(
                %cabinet_id,
                erreur = ?e,
                "référentiel mensuel : sync refusée"
            ),
        }
    }
    Ok(())
}
