//! Migration 093 sur une base où deux comptes partagent déjà un e-mail, aux majuscules et aux espaces près : aucun compte
//! n'est modifié, et la base refuse tout nouveau doublon, même de ceux-là. Postgres réel.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::borrow::Cow;

use uuid::Uuid;

fn remplacer_base(database_url: &str, base: &str) -> String {
    let (tete, _) = database_url
        .rsplit_once('/')
        .expect("DATABASE_URL sans nom de base");
    format!("{tete}/{base}")
}

type Compte = (Uuid, String, String, bool, bool);

async fn comptes(pool: &sqlx::PgPool) -> Vec<Compte> {
    sqlx::query_as(
        "SELECT id, email, password_hash, actif, to_jsonb(u) @> '{\"email_en_double\": true}' FROM utilisateurs u ORDER BY cree_le",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn ajouter(pool: &sqlx::PgPool, cabinet: Uuid, email: &str) -> Result<Uuid, sqlx::Error> {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, cree_le) VALUES ($1, $2, $3, $4, clock_timestamp())",
    )
    .bind(id)
    .bind(cabinet)
    .bind(email)
    .bind(format!("hash de {id}"))
    .execute(pool)
    .await?;
    Ok(id)
}

#[tokio::test]
async fn les_doublons_existants_restent_et_aucun_nouveau_n_entre() {
    let _ = dotenvy::dotenv();
    let url = std::env::var("DATABASE_URL").expect("DATABASE_URL requis");
    let admin = sqlx::PgPool::connect(&url).await.expect("Postgres");
    let base = format!("legalos_doublons_{}", Uuid::now_v7().simple());
    sqlx::query(&format!("CREATE DATABASE {base}"))
        .execute(&admin)
        .await
        .expect("base neuve");
    let pool = sqlx::PgPool::connect(&remplacer_base(&url, &base))
        .await
        .expect("base neuve");

    let mut avant = sqlx::migrate!("./migrations");
    avant.migrations = Cow::Owned(
        avant
            .migrations
            .iter()
            .filter(|m| m.version < 93)
            .cloned()
            .collect(),
    );
    avant.run(&pool).await.expect("migrations jusqu'à 092");
    let mut cabinets = Vec::new();
    for slug in ["a", "b"] {
        let id = Uuid::now_v7();
        sqlx::query("INSERT INTO cabinets (id, slug, nom) VALUES ($1, $2, 'Cabinet fictif')")
            .bind(id)
            .bind(slug)
            .execute(&pool)
            .await
            .unwrap();
        cabinets.push(id);
    }
    for (cabinet, email) in [
        (cabinets[0], "camille@cabinet.example"),
        (cabinets[0], "Camille@Cabinet.example"),
        (cabinets[1], " camille@cabinet.example "),
        (cabinets[1], "seule@cabinet.example"),
    ] {
        ajouter(&pool, cabinet, email).await.unwrap();
    }
    let avant = comptes(&pool).await;

    sqlx::migrate!("./migrations")
        .run(&pool)
        .await
        .expect("migration 093 sur des doublons");
    let apres = comptes(&pool).await;
    let sans_marque = |lignes: &[Compte]| {
        lignes
            .iter()
            .map(|(id, email, hash, actif, _)| (*id, email.clone(), hash.clone(), *actif))
            .collect::<Vec<_>>()
    };
    assert_eq!(sans_marque(&apres), sans_marque(&avant));
    assert_eq!(
        apres.iter().map(|c| c.4).collect::<Vec<_>>(),
        [false, true, true, false],
        "le plus ancien porte l'e-mail, les suivants sont signalés"
    );
    for email in ["CAMILLE@cabinet.example", "seule@cabinet.example "] {
        for cabinet in &cabinets {
            let refus = ajouter(&pool, *cabinet, email).await.expect_err(email);
            assert!(refus
                .as_database_error()
                .is_some_and(|e| e.is_unique_violation()));
        }
    }

    pool.close().await;
    sqlx::query(&format!("DROP DATABASE {base}"))
        .execute(&admin)
        .await
        .expect("retrait de la base");
}
