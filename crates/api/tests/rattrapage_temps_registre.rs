//! Migration 088 : le registre des diligences reprend les temps validés au formulaire et ceux saisis depuis un mail,
//! sans refacturer ni ressusciter quoi que ce soit. Rejouée sur des lignes telles que l'ancien code les laissait, dans
//! une transaction annulée. Postgres réel, `DATABASE_URL` requis.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use legalos_api::config::Config;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

const MIGRATION: &str = include_str!("../migrations/088_rattrapage_temps_registre.sql");
const HT: i64 = 25_000;

struct Cabinet {
    id: Uuid,
    membre: Uuid,
    dossier: Uuid,
    autre_dossier: Uuid,
}

async fn cabinet(tx: &mut Transaction<'_, Postgres>) -> Cabinet {
    let c = Cabinet {
        id: Uuid::now_v7(),
        membre: Uuid::now_v7(),
        dossier: Uuid::now_v7(),
        autre_dossier: Uuid::now_v7(),
    };
    sqlx::query("INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, 'Cabinet rattrapage', TRUE)")
        .bind(c.id)
        .bind(format!("rattrapage-{}", c.id))
        .execute(&mut **tx)
        .await
        .expect("cabinet");
    sqlx::query(
        "INSERT INTO utilisateurs (id, cabinet_id, email, password_hash) VALUES ($1, $2, $3, 'x')",
    )
    .bind(c.membre)
    .bind(c.id)
    .bind(format!("{}@exemple.test", c.membre))
    .execute(&mut **tx)
    .await
    .expect("utilisateur");
    for dossier in [c.dossier, c.autre_dossier] {
        sqlx::query("INSERT INTO dossiers (id, cabinet_id, nom, chemise, juridiction, numero_rg, visibilite) VALUES ($1, $2, 'Dossier fictif', 'kraft', 'TJ fictif', $1::text, 'public')")
            .bind(dossier)
            .bind(c.id)
            .execute(&mut **tx)
            .await
            .expect("dossier");
    }
    c
}

/// Temps et brouillon sans numéro ; rend (temps, brouillon).
async fn temps(tx: &mut Transaction<'_, Postgres>, c: &Cabinet) -> (Uuid, Uuid) {
    let (temps, brouillon) = (Uuid::now_v7(), Uuid::now_v7());
    sqlx::query("INSERT INTO temps_saisis (id, cabinet_id, dossier_id, intervenant_id, minutes, libelle, taux_centimes_heure, ht_centimes, visibilite) VALUES ($1, $2, $3, $4, 60, 'Étude', $5, $5, 'public')")
        .bind(temps).bind(c.id).bind(c.dossier).bind(c.membre).bind(HT)
        .execute(&mut **tx).await.expect("temps");
    sqlx::query("INSERT INTO brouillons_facture (id, cabinet_id, dossier_id, temps_id, ht_centimes, libelle, intervenant_id, taux_centimes_heure, visibilite) VALUES ($1, $2, $3, $4, $5, 'Étude', $6, $5, 'public')")
        .bind(brouillon).bind(c.id).bind(c.dossier).bind(temps).bind(HT).bind(c.membre)
        .execute(&mut **tx).await.expect("brouillon");
    (temps, brouillon)
}

/// Diligence libre du même identifiant, comme le poste l'envoie (sans `temps_id`).
async fn diligence(tx: &mut Transaction<'_, Postgres>, c: &Cabinet, id: Uuid, dossier: Uuid) {
    sqlx::query("INSERT INTO diligences (id, cabinet_id, dossier_id, date_diligence, intervenant_id, type_id, quantite_milli, prix_unitaire_centimes, montant_ht_centimes, auteur_id, visibilite) SELECT $1, $2, $3, '2026-10-05', $4, id, 60000, $5, $5, $4, 'public' FROM types_diligence WHERE cabinet_id = $2 AND code = 'temps_passe'")
        .bind(id).bind(c.id).bind(dossier).bind(c.membre).bind(HT)
        .execute(&mut **tx).await.expect("diligence");
}

async fn facture(tx: &mut Transaction<'_, Postgres>, c: &Cabinet, id: Uuid, origine: Option<Uuid>) {
    let numero: i64 = sqlx::query_scalar(
        "SELECT COALESCE(MAX(numero), 0) + 1 FROM factures WHERE cabinet_id = $1",
    )
    .bind(c.id)
    .fetch_one(&mut **tx)
    .await
    .expect("numéro");
    sqlx::query("INSERT INTO factures (id, cabinet_id, dossier_id, type, statut, numero, facture_origine_id, montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, taux_tva_bp) VALUES ($1, $2, $3, $4, 'validee', $5, $6, $7, 5000, 30000, 2000)")
        .bind(id).bind(c.id).bind(c.dossier)
        .bind(if origine.is_some() { "avoir" } else { "facture" })
        .bind(numero).bind(origine).bind(HT)
        .execute(&mut **tx).await.expect("facture");
}

async fn etat(tx: &mut Transaction<'_, Postgres>, id: Uuid) -> Option<(String, Option<Uuid>, i64)> {
    sqlx::query_as("SELECT etat, facture_id, revision FROM diligences WHERE id = $1")
        .bind(id)
        .fetch_optional(&mut **tx)
        .await
        .expect("état")
}

#[tokio::test]
async fn les_temps_deja_en_base_rejoignent_le_registre_sans_etre_refactures() {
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
    let c = cabinet(&mut tx).await;

    // Validé au formulaire : facture émise, diligence restée libre.
    let (valide, facture_valide) = temps(&mut tx, &c).await;
    diligence(&mut tx, &c, valide, c.dossier).await;
    facture(&mut tx, &c, facture_valide, None).await;
    // Validé, puis annulé par un avoir : le temps est de nouveau à facturer.
    let (annule, facture_annulee) = temps(&mut tx, &c).await;
    diligence(&mut tx, &c, annule, c.dossier).await;
    facture(&mut tx, &c, facture_annulee, None).await;
    facture(&mut tx, &c, Uuid::now_v7(), Some(facture_annulee)).await;
    // Validé, mais la diligence a été déplacée dans un autre dossier : jamais rattachée à cette facture.
    let (deplace, facture_deplacee) = temps(&mut tx, &c).await;
    diligence(&mut tx, &c, deplace, c.autre_dossier).await;
    facture(&mut tx, &c, facture_deplacee, None).await;
    // Saisi depuis un mail : aucune diligence. Un second, déjà facturé.
    let (mail, _) = temps(&mut tx, &c).await;
    let (mail_facture, facture_mail) = temps(&mut tx, &c).await;
    facture(&mut tx, &c, facture_mail, None).await;
    // Saisi puis supprimé du registre par un utilisateur.
    let (supprime, _) = temps(&mut tx, &c).await;
    sqlx::query("INSERT INTO journal_modifications (id, cabinet_id, dossier_id, table_cible, enregistrement_id, champ, valeur_appliquee, revision_base, revision_appliquee, poste_id, auteur_id, conflit) VALUES ($1, $2, $3, 'diligences', $4, 'suppression', $4::text, 1, 1, $1, $5, FALSE)")
        .bind(Uuid::now_v7()).bind(c.id).bind(c.dossier).bind(supprime).bind(c.membre)
        .execute(&mut *tx).await.expect("journal");

    // Deux passages : le second ne change rien, révision comprise.
    for _ in 0..2 {
        sqlx::raw_sql(MIGRATION)
            .execute(&mut *tx)
            .await
            .expect("migration 088");
        let libre = |revision| Some(("libre".to_owned(), None, revision));
        let facturee = |id, revision| Some(("facturee".to_owned(), Some(id), revision));
        assert_eq!(etat(&mut tx, valide).await, facturee(facture_valide, 2));
        assert_eq!(etat(&mut tx, annule).await, libre(1));
        assert_eq!(etat(&mut tx, deplace).await, libre(1));
        assert_eq!(etat(&mut tx, mail).await, libre(1));
        assert_eq!(etat(&mut tx, mail_facture).await, facturee(facture_mail, 1));
        assert_eq!(etat(&mut tx, supprime).await, None);
    }
    let repris: (i64, i64, String, bool) = sqlx::query_as(
        "SELECT quantite_milli, montant_ht_centimes, origine, facturable FROM diligences WHERE id = $1",
    )
    .bind(mail)
    .fetch_one(&mut *tx)
    .await
    .expect("diligence reprise");
    assert_eq!(repris, (60_000, HT, "reprise".to_owned(), true));
    tx.rollback().await.expect("annulation");
}
