//! Reprise des temps vers diligences : montants inchangés, idempotente sur 3 000 dossiers.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use legalos_api::config::Config;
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
async fn reprise_temps_trois_mille_dossiers_idempotente() {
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
    let user = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, 'Cabinet diligences', TRUE)",
    )
    .bind(cabinet)
    .bind(format!("dil-rep-{cabinet}"))
    .execute(&mut *tx)
    .await
    .expect("cabinet");

    sqlx::query(
        "INSERT INTO utilisateurs (id, cabinet_id, email, password_hash) VALUES ($1, $2, $3, 'x')",
    )
    .bind(user)
    .bind(cabinet)
    .bind(format!("dil-rep-{user}@exemple.test"))
    .execute(&mut *tx)
    .await
    .expect("utilisateur");

    sqlx::query(
        r#"
        INSERT INTO dossiers (id, cabinet_id, nom, chemise, juridiction, numero_rg, visibilite)
        SELECT gen_random_uuid(), $1, 'Dossier ' || i, 'kraft', 'TJ fictif', i::text, 'public'
        FROM generate_series(1, 3000) AS i
        "#,
    )
    .bind(cabinet)
    .execute(&mut *tx)
    .await
    .expect("dossiers");

    // Un temps libre, un réservé (brouillon sans numéro), un facturé (brouillon numéroté + facture).
    sqlx::query(
        r#"
        WITH d AS (
            SELECT id, cabinet_id, row_number() OVER (ORDER BY numero_rg) AS n
            FROM dossiers WHERE cabinet_id = $1
        )
        INSERT INTO temps_saisis (
            id, cabinet_id, dossier_id, intervenant_id, minutes, libelle,
            taux_centimes_heure, ht_centimes, visibilite, dossier_texte, revision, cree_le
        )
        SELECT
            gen_random_uuid(),
            d.cabinet_id,
            d.id,
            $2,
            60 + (d.n % 30),
            'Temps ' || d.n,
            25000,
            ((60 + (d.n % 30)) * 25000) / 60,
            'public',
            d.id::text,
            1,
            TIMESTAMPTZ '2026-09-15 10:30:00+00'
        FROM d
        "#,
    )
    .bind(cabinet)
    .bind(user)
    .execute(&mut *tx)
    .await
    .expect("temps");

    sqlx::query(
        r#"
        WITH t AS (
            SELECT ts.id AS temps_id, ts.cabinet_id, ts.dossier_id, ts.ht_centimes, ts.libelle,
                   ts.intervenant_id, ts.taux_centimes_heure, ts.visibilite, ts.dossier_texte,
                   row_number() OVER (ORDER BY ts.cree_le, ts.id) AS n
            FROM temps_saisis ts
            WHERE ts.cabinet_id = $1
        )
        INSERT INTO brouillons_facture (
            id, cabinet_id, dossier_id, temps_id, numero, ht_centimes, libelle,
            intervenant_id, taux_centimes_heure, visibilite, dossier_texte
        )
        SELECT
            gen_random_uuid(),
            t.cabinet_id,
            t.dossier_id,
            t.temps_id,
            CASE WHEN t.n % 3 = 0 THEN t.n ELSE NULL END,
            t.ht_centimes,
            t.libelle,
            t.intervenant_id,
            t.taux_centimes_heure,
            t.visibilite,
            t.dossier_texte
        FROM t
        WHERE t.n % 3 <> 1
        "#,
    )
    .bind(cabinet)
    .execute(&mut *tx)
    .await
    .expect("brouillons");

    sqlx::query(
        r#"
        INSERT INTO factures (
            id, cabinet_id, dossier_id, type, statut, numero,
            montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, taux_tva_bp
        )
        SELECT
            b.id, b.cabinet_id, b.dossier_id, 'facture', 'validee', b.numero,
            b.ht_centimes, 0, b.ht_centimes, 2000
        FROM brouillons_facture b
        WHERE b.cabinet_id = $1 AND b.numero IS NOT NULL
        "#,
    )
    .bind(cabinet)
    .execute(&mut *tx)
    .await
    .expect("factures");

    let somme_temps: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(ht_centimes), 0)::bigint FROM temps_saisis WHERE cabinet_id = $1",
    )
    .bind(cabinet)
    .fetch_one(&mut *tx)
    .await
    .expect("somme temps");

    sqlx::query("SELECT reprendre_temps_diligences()")
        .execute(&mut *tx)
        .await
        .expect("reprise 1");

    let (nb1, somme1): (i64, i64) = sqlx::query_as(
        r#"
        SELECT COUNT(*)::bigint, COALESCE(SUM(montant_ht_centimes), 0)::bigint
        FROM diligences WHERE cabinet_id = $1 AND origine = 'reprise'
        "#,
    )
    .bind(cabinet)
    .fetch_one(&mut *tx)
    .await
    .expect("stats 1");

    assert_eq!(nb1, 3000, "une diligence par temps");
    assert_eq!(somme1, somme_temps, "montants inchangés");

    let etats: Vec<(String, i64)> = sqlx::query_as(
        r#"
        SELECT etat, COUNT(*)::bigint FROM diligences
        WHERE cabinet_id = $1 AND origine = 'reprise'
        GROUP BY etat ORDER BY etat
        "#,
    )
    .bind(cabinet)
    .fetch_all(&mut *tx)
    .await
    .expect("états");
    assert!(
        etats.iter().any(|(e, n)| e == "libre" && *n > 0),
        "des libres attendus : {etats:?}"
    );
    assert!(
        etats.iter().any(|(e, n)| e == "reservee" && *n > 0),
        "des réservées attendues : {etats:?}"
    );
    assert!(
        etats.iter().any(|(e, n)| e == "facturee" && *n > 0),
        "des facturées attendues : {etats:?}"
    );

    sqlx::query("SELECT reprendre_temps_diligences()")
        .execute(&mut *tx)
        .await
        .expect("reprise 2");

    let (nb2, somme2): (i64, i64) = sqlx::query_as(
        r#"
        SELECT COUNT(*)::bigint, COALESCE(SUM(montant_ht_centimes), 0)::bigint
        FROM diligences WHERE cabinet_id = $1 AND origine = 'reprise'
        "#,
    )
    .bind(cabinet)
    .fetch_one(&mut *tx)
    .await
    .expect("stats 2");
    assert_eq!(nb2, nb1);
    assert_eq!(somme2, somme1);

    tx.rollback().await.expect("rollback");
}
