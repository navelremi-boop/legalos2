//! Reprise des instances : 3 000 dossiers, idempotente, aucun RG perdu.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use legalos_api::config::Config;
use legalos_api::routes::referentiel::reprise_instances_cabinet;
use uuid::Uuid;

fn ensure_test_env() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let _ = dotenvy::dotenv();
        if std::env::var("DATABASE_URL").is_err() {
            let _ = dotenvy::from_filename("../../.env");
        }
        std::env::set_var(
            "SECRETS_CHIFFREMENT_KEY",
            "legalos_demo_chiffrement_32oct!!",
        );
        std::env::set_var("LEGALOS_MODE", "development");
    });
}

#[tokio::test]
async fn reprise_instances_de_trois_mille_dossiers_est_idempotente() {
    ensure_test_env();
    let mut config = Config::from_env().expect("DATABASE_URL requis");
    config.database_url = config.database_url.replace("@localhost:", "@127.0.0.1:");
    let pool = legalos_api::db::connect_pool(&config.database_url)
        .await
        .expect("connexion Postgres");
    legalos_api::db::appliquer_migrations(&pool)
        .await
        .expect("migrations");

    let mut tx = pool.begin().await.expect("transaction");
    let cabinet = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, 'Cabinet instances', TRUE)",
    )
    .bind(cabinet)
    .bind(format!("inst-rep-{cabinet}"))
    .execute(&mut *tx)
    .await
    .expect("cabinet");

    let tj = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO contacts (
            id, cabinet_id, nature, nature_annuaire, nom, type_client,
            organisme_genre, organisme_type, referentiel_id, a_completer, revision
        ) VALUES (
            $1, $2, 'morale', 'organisme', 'Tribunal judiciaire de Lyon', 'professionnel',
            'juridiction', 'tribunal_judiciaire', 'ref-tj-lyon', FALSE, 1
        )
        "#,
    )
    .bind(tj)
    .bind(cabinet)
    .execute(&mut *tx)
    .await
    .expect("tj");

    // 2 900 dossiers avec TJ exact ; 50 « TJ Lyon » (abréviation) ; 50 noms inconnus → à rapprocher.
    sqlx::query(
        r#"
        INSERT INTO dossiers (id, cabinet_id, nom, chemise, juridiction, numero_rg, visibilite)
        SELECT gen_random_uuid(), $1, 'Dossier ' || i, 'kraft',
            CASE
                WHEN i <= 2900 THEN 'Tribunal judiciaire de Lyon'
                WHEN i <= 2950 THEN 'TJ Lyon'
                ELSE 'Juridiction inconnue ' || i
            END,
            'RG-' || i::text,
            'public'
        FROM generate_series(1, 3000) AS i
        "#,
    )
    .bind(cabinet)
    .execute(&mut *tx)
    .await
    .expect("dossiers");

    tx.commit().await.expect("commit jeu");

    let r1 = reprise_instances_cabinet(&pool, cabinet)
        .await
        .expect("première reprise");
    assert_eq!(r1.traitees, 3000);
    // TJ exact + abréviation « TJ Lyon » → normaliser développe TJ puis compare à « tribunal judiciaire de lyon »
    // « TJ Lyon » → « tribunal judiciaire lyon » ≠ « tribunal judiciaire de lyon » → à rapprocher sauf si
    // le normaliseur aligne. On vérifie : aucun RG perdu, somme cohérente.
    assert_eq!(r1.rapprochees + r1.a_rapprocher, 3000);

    let instances: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM dossier_instances WHERE cabinet_id = $1")
            .bind(cabinet)
            .fetch_one(&pool)
            .await
            .expect("count instances");
    assert_eq!(instances, 3000);

    let rgs: i64 = sqlx::query_scalar(
        r#"
        SELECT COUNT(*) FROM dossier_instances
        WHERE cabinet_id = $1 AND numero_rg IS NOT NULL AND numero_rg <> ''
        "#,
    )
    .bind(cabinet)
    .fetch_one(&pool)
    .await
    .expect("rgs");
    assert_eq!(rgs, 3000, "aucun RG perdu");

    let r2 = reprise_instances_cabinet(&pool, cabinet)
        .await
        .expect("seconde reprise");
    assert_eq!(r2.traitees, 0, "idempotente : rien à reprendre");
    let encore: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM dossier_instances WHERE cabinet_id = $1")
            .bind(cabinet)
            .fetch_one(&pool)
            .await
            .expect("count 2");
    assert_eq!(encore, 3000);

    // Nettoyage.
    sqlx::query("DELETE FROM dossier_instances WHERE cabinet_id = $1")
        .bind(cabinet)
        .execute(&pool)
        .await
        .ok();
    sqlx::query("DELETE FROM dossiers WHERE cabinet_id = $1")
        .bind(cabinet)
        .execute(&pool)
        .await
        .ok();
    sqlx::query("DELETE FROM contacts WHERE cabinet_id = $1")
        .bind(cabinet)
        .execute(&pool)
        .await
        .ok();
    sqlx::query("DELETE FROM cabinets WHERE id = $1")
        .bind(cabinet)
        .execute(&pool)
        .await
        .ok();
}
