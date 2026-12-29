//! Migration 090 : les liens d'intercalaire sans objet sont retirés et comptés, les autres ne changent pas. Jouée dans une
//! transaction annulée. Postgres réel, `DATABASE_URL` requis.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use legalos_api::config::Config;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

const MIGRATION: &str = include_str!("../migrations/090_intercalaires_liens_sans_objet.sql");

async fn inserer(connexion: &mut PgConnection, sql: &str, dossier: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(sql)
        .bind(id)
        .bind(dossier)
        .execute(connexion)
        .await
        .expect("insertion");
    id
}

/// État complet des liens, dans un ordre fixe.
async fn liens(connexion: &mut PgConnection, intercalaire: Uuid) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT to_jsonb(e) FROM intercalaire_elements AS e WHERE intercalaire_id = $1 ORDER BY id",
    )
    .bind(intercalaire)
    .fetch_all(connexion)
    .await
    .expect("liens")
}

async fn migrer(connexion: &mut PgConnection) -> i64 {
    sqlx::raw_sql(MIGRATION)
        .execute(&mut *connexion)
        .await
        .expect("migration 090");
    sqlx::query_scalar("SELECT current_setting('legalos.liens_retires')::bigint")
        .fetch_one(connexion)
        .await
        .expect("nombre rendu")
}

#[tokio::test]
async fn la_migration_retire_et_compte_les_liens_sans_objet_et_laisse_les_autres() {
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
    // La base d'essai peut porter des liens d'autres essais : un premier passage les met hors de compte.
    migrer(&mut tx).await;

    let cabinet = Uuid::now_v7();
    let (dossier, ailleurs) = (Uuid::now_v7(), Uuid::now_v7());
    sqlx::query("INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $1::text, 'Cabinet fictif', TRUE)")
        .bind(cabinet)
        .execute(&mut *tx)
        .await
        .expect("cabinet");
    for id in [dossier, ailleurs] {
        sqlx::query("INSERT INTO dossiers (id, cabinet_id, nom, chemise, juridiction, numero_rg, visibilite) VALUES ($1, $2, 'Dossier fictif', 'kraft', 'TJ fictif', '26/00001', 'public')")
            .bind(id)
            .bind(cabinet)
            .execute(&mut *tx)
            .await
            .expect("dossier");
    }
    let compte = inserer(
        &mut tx,
        "INSERT INTO comptes_mail (id, cabinet_id, type_compte, adresse, secret_ref)
         SELECT $1, cabinet_id, 'classement', $1::text || '@example.test', 'ref-fictive' FROM dossiers WHERE id = $2",
        dossier,
    )
    .await;
    let mail = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO messages (id, cabinet_id, compte_id, dossier_id, message_id, uid_validity, uid, etat_classement)
         VALUES ($1, $2, $3, $4, 'fictif', 1, 1, 'classe')",
    )
    .bind(mail)
    .bind(cabinet)
    .bind(compte)
    .bind(dossier)
    .execute(&mut *tx)
    .await
    .expect("mail");
    let piece = "INSERT INTO documents (id, cabinet_id, dossier_id, nom, visibilite, dossier_texte)
         SELECT $1, cabinet_id, id, 'Pièce fictive', 'public', id::text FROM dossiers WHERE id = $2";
    let corbeille = "INSERT INTO documents (id, cabinet_id, dossier_id, nom, visibilite, dossier_texte, supprime_le)
         SELECT $1, cabinet_id, id, 'Pièce supprimée', 'public', id::text, NOW() FROM dossiers WHERE id = $2";
    let facture = "INSERT INTO factures (id, cabinet_id, dossier_id, type, statut, montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, taux_tva_bp)
         SELECT $1, cabinet_id, id, 'facture', 'brouillon', 100, 20, 120, 2000 FROM dossiers WHERE id = $2";
    let audience = "INSERT INTO agenda_elements (id, cabinet_id, dossier_id, type_element, titre, debut, visibilite)
         SELECT $1, cabinet_id, id, 'audience', 'Audience fictive', '2026-12-30T13:00:00Z', 'public' FROM dossiers WHERE id = $2";
    let piece_id = inserer(&mut tx, piece, dossier).await;
    let valides = [
        ("mail", mail),
        ("piece", piece_id),
        // Restaurable, ou passé dans un autre dossier : l'objet existe, l'utilisateur décide.
        ("piece", inserer(&mut tx, corbeille, dossier).await),
        ("piece", inserer(&mut tx, piece, ailleurs).await),
        ("facture", inserer(&mut tx, facture, dossier).await),
        ("audience", inserer(&mut tx, audience, dossier).await),
    ];
    let sans_objet = [
        ("note", Uuid::now_v7()),
        // Une note n'a pas de table : l'identifiant d'un document ne la rend pas réelle.
        ("note", piece_id),
        ("mail", Uuid::now_v7()),
        ("piece", Uuid::now_v7()),
        ("piece", mail),
        ("facture", Uuid::now_v7()),
        ("audience", Uuid::now_v7()),
    ];
    let intercalaire = inserer(
        &mut tx,
        "INSERT INTO intercalaires_personnalises (id, cabinet_id, dossier_id, nom, visibilite)
         SELECT $1, cabinet_id, id, 'Pièces utiles', 'public' FROM dossiers WHERE id = $2",
        dossier,
    )
    .await;
    let mut attendus = Vec::new();
    for (liste, valide) in [(&valides[..], true), (&sans_objet[..], false)] {
        for (type_element, element) in liste {
            let id = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO intercalaire_elements (id, intercalaire_id, dossier_id, type_element, element_id, revision, visibilite)
                 VALUES ($1, $2, $3, $4, $5, 3, 'public')",
            )
            .bind(id)
            .bind(intercalaire)
            .bind(dossier)
            .bind(type_element)
            .bind(element)
            .execute(&mut *tx)
            .await
            .expect("lien");
            if valide {
                attendus.push(Value::from(id.to_string()));
            }
        }
    }
    let avant = liens(&mut tx, intercalaire).await;
    assert_eq!(avant.len(), valides.len() + sans_objet.len());
    let gardes: Vec<Value> = avant
        .into_iter()
        .filter(|lien| attendus.contains(&lien["id"]))
        .collect();
    assert_eq!(gardes.len(), valides.len());

    assert_eq!(
        migrer(&mut tx).await,
        i64::try_from(sans_objet.len()).unwrap()
    );
    assert_eq!(liens(&mut tx, intercalaire).await, gardes);
    assert_eq!(migrer(&mut tx).await, 0, "second passage");
    assert_eq!(liens(&mut tx, intercalaire).await, gardes);
    tx.rollback().await.expect("annulation");
}
