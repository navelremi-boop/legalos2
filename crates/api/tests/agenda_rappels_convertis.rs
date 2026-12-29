//! Migration 089 : les rappels enregistrés en toutes lettres deviennent des instants, le type « echeance » est admis,
//! rien d'autre ne change. Rejouée sur des lignes telles que l'ancien code les laissait, sous l'ancienne contrainte de
//! type, dans une transaction annulée. Postgres réel, `DATABASE_URL`
//! requis.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use legalos_api::config::Config;
use serde_json::Value;
use sqlx::{Connection, PgConnection};
use uuid::Uuid;

const MIGRATION: &str = include_str!("../migrations/089_agenda_echeances.sql");

/// (début, rappel en base, rappel attendu) ; `None` : ligne laissée telle quelle.
const CAS: &[(&str, Option<&str>, Option<&str>)] = &[
    (
        "2026-12-22T08:00:00.000Z",
        Some("Au moment de l'élément"),
        Some("2026-12-22T08:00:00.000Z"),
    ),
    (
        "2026-12-22T08:00:00.000Z",
        Some("15 minutes avant"),
        Some("2026-12-22T07:45:00.000Z"),
    ),
    (
        "2026-12-22T09:00:00+01:00",
        Some("1 heure avant"),
        Some("2026-12-22T07:00:00.000Z"),
    ),
    (
        "2027-01-01T08:00:00Z",
        Some("1 jour avant"),
        Some("2026-12-31T08:00:00.000Z"),
    ),
    // Passage à l'heure d'été le 28/03/2027 : la durée reste exacte.
    (
        "2027-03-29T07:00:00.000Z",
        Some("1 semaine avant"),
        Some("2027-03-22T07:00:00.000Z"),
    ),
    ("30/12/2026 14 h", Some("1 heure avant"), None),
    ("2026-12-22T08:00", Some("1 heure avant"), None),
    ("2026-12-22 08:00:00Z", Some("1 heure avant"), None),
    ("2026-02-30T08:00:00Z", Some("1 heure avant"), None),
    ("2026-12-22T24:00:00Z", Some("1 heure avant"), None),
    ("infinity", Some("1 heure avant"), None),
    ("2026-12-22T08:00:00Z", Some("2 heures avant"), None),
    ("2026-12-22T08:00:00Z", Some("2026-12-21T08:00:00Z"), None),
    ("2026-12-22T08:00:00Z", None, None),
];

const TYPES_ANCIENS: [&str; 3] = ["audience", "rendez_vous", "tache"];

/// Essaie d'ajouter une ligne du type donné, sans la garder.
async fn type_admis(connexion: &mut PgConnection, dossier: Uuid, type_element: &str) -> bool {
    let mut essai = connexion.begin().await.expect("point de reprise");
    let resultat = sqlx::query(
        "INSERT INTO agenda_elements (id, cabinet_id, dossier_id, type_element, titre, debut, visibilite)
         SELECT $1, cabinet_id, id, $3, 'Essai', '2026-12-22T08:00:00Z', 'public' FROM dossiers WHERE id = $2",
    )
    .bind(Uuid::now_v7())
    .bind(dossier)
    .bind(type_element)
    .execute(&mut *essai)
    .await;
    essai.rollback().await.expect("reprise");
    match resultat {
        Ok(ajout) => ajout.rows_affected() == 1,
        Err(erreur) => {
            let contrainte = erreur.as_database_error().and_then(|e| e.constraint());
            assert_eq!(contrainte, Some("agenda_elements_type_check"), "{erreur}");
            false
        }
    }
}

#[tokio::test]
async fn la_migration_convertit_les_rappels_admet_les_echeances_et_ne_change_rien_d_autre() {
    let _ = dotenvy::dotenv();
    std::env::set_var(
        "SECRETS_CHIFFREMENT_KEY",
        "legalos_demo_chiffrement_32oct!!",
    );
    std::env::set_var("LEGALOS_MODE", "development");
    let config = Config::from_env().expect("DATABASE_URL requis");
    let pool = legalos_api::db::connect_pool(&config.database_url)
        .await
        .expect("connexion Postgres");
    legalos_api::db::appliquer_migrations(&pool)
        .await
        .expect("migrations");
    let mut tx = pool.begin().await.expect("transaction");
    let (cabinet, dossier) = (Uuid::now_v7(), Uuid::now_v7());
    sqlx::query("INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, 'Cabinet fictif', TRUE)")
        .bind(cabinet)
        .bind(format!("rappels-{cabinet}"))
        .execute(&mut *tx)
        .await
        .expect("cabinet");
    sqlx::query("INSERT INTO dossiers (id, cabinet_id, nom, chemise, juridiction, numero_rg, visibilite) VALUES ($1, $2, 'Dossier fictif', 'kraft', 'TJ fictif', '26/00001', 'public')")
        .bind(dossier)
        .bind(cabinet)
        .execute(&mut *tx)
        .await
        .expect("dossier");
    // NOT VALID : la base d'essai peut déjà porter des échéances d'autres essais.
    sqlx::raw_sql(
        "ALTER TABLE agenda_elements DROP CONSTRAINT agenda_elements_type_check;
         ALTER TABLE agenda_elements ADD CONSTRAINT agenda_elements_type_check
             CHECK (type_element IN ('audience', 'rendez_vous', 'tache')) NOT VALID;",
    )
    .execute(&mut *tx)
    .await
    .expect("ancienne contrainte");
    assert!(!type_admis(&mut tx, dossier, "echeance").await);
    let mut lignes = Vec::new();
    for ((debut, rappel, attendu), type_element) in CAS.iter().zip(TYPES_ANCIENS.iter().cycle()) {
        let id = Uuid::now_v7();
        let avant: Value = sqlx::query_scalar(
            "INSERT INTO agenda_elements AS a (id, cabinet_id, dossier_id, type_element, titre, debut, rappel_le, visibilite)
             VALUES ($1, $2, $3, $6, 'Élément', $4, $5, 'public') RETURNING to_jsonb(a)",
        )
        .bind(id)
        .bind(cabinet)
        .bind(dossier)
        .bind(debut)
        .bind(rappel)
        .bind(type_element)
        .fetch_one(&mut *tx)
        .await
        .expect("élément");
        let mut apres = avant;
        if let Some(instant) = attendu {
            apres["rappel_le"] = Value::from(*instant);
            apres["revision"] = Value::from(2);
        }
        lignes.push((id, apres));
    }

    // Deux passages, dont un dans un autre fuseau : le second ne change rien, révision comprise.
    for fuseau in ["America/New_York", "UTC"] {
        sqlx::query("SELECT set_config('TimeZone', $1, TRUE)")
            .bind(fuseau)
            .execute(&mut *tx)
            .await
            .expect("fuseau");
        sqlx::raw_sql(MIGRATION)
            .execute(&mut *tx)
            .await
            .expect("migration 089");
        for (id, attendu) in &lignes {
            let mut ligne: Value =
                sqlx::query_scalar("SELECT to_jsonb(a) FROM agenda_elements AS a WHERE id = $1")
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await
                    .expect("ligne");
            // Même instant, écrit dans le fuseau de la session.
            ligne["cree_le"] = attendu["cree_le"].clone();
            assert_eq!(&ligne, attendu, "{fuseau}");
        }
        for type_element in TYPES_ANCIENS.into_iter().chain(["echeance"]) {
            assert!(
                type_admis(&mut tx, dossier, type_element).await,
                "{fuseau} : {type_element}"
            );
        }
        assert!(!type_admis(&mut tx, dossier, "delai").await, "{fuseau}");
    }
    tx.rollback().await.expect("annulation");
}
