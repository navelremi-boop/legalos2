//! Migration 092 : les dépôts faits avant la file, rejoués sur des lignes telles que l'ancien code les laissait, dans
//! une transaction annulée. Postgres réel et binaire Typst, comme la CI.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use serde_json::json;

#[path = "support/plateforme.rs"]
mod plateforme;
#[path = "support/mod.rs"]
mod support;

use plateforme::{banc_sans_plateforme, decor, facture_de, facture_honoraires, particulier};

const MIGRATION: &str = include_str!("../migrations/092_reprise_depots_plateforme.sql");

#[tokio::test]
async fn les_depots_d_avant_sont_deposes_et_ceux_qui_ont_un_statut_sont_a_relire() {
    let banc = banc_sans_plateforme().await;
    let d = decor(&banc, 59_000_001).await;
    let acceptee = facture_honoraires(&banc, &d, 10_000).await;
    let sans_statut = facture_honoraires(&banc, &d, 10_000).await;
    let jamais = facture_honoraires(&banc, &d, 10_000).await;
    let client = particulier(&banc, &d).await;
    let lignes =
        json!([{ "libelle": "Honoraires", "nature": "honoraires", "montant_ht_centimes": 10_000 }]);
    let options = json!({ "contact_id": client, "type_client": "particulier" });
    let particulier = facture_de(&banc, &d, lignes, options).await;

    let mut tx = banc.pool.begin().await.unwrap();
    sqlx::query("DELETE FROM file_plateforme")
        .execute(&mut *tx)
        .await
        .unwrap();
    // Deux clés pour la même facture : l'ancien code la déposait deux fois.
    for (facture, cle) in [
        (acceptee, "a"),
        (acceptee, "b"),
        (sans_statut, "c"),
        (particulier, "d"),
    ] {
        sqlx::query(
            "INSERT INTO envois_plateforme (cle_idempotence, facture_id, identifiant_pa) \
             VALUES ($1, $2, 'pa')",
        )
        .bind(format!("{cle}-{facture}"))
        .bind(facture)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    sqlx::query("UPDATE factures SET statut_pa = 'acceptee' WHERE id = ANY($1)")
        .bind([acceptee, particulier])
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::raw_sql(MIGRATION).execute(&mut *tx).await.unwrap();

    type Etat = (Option<String>, bool, i64, i64);
    let mut lus = Vec::new();
    for facture in [acceptee, sans_statut, particulier, jamais] {
        let etat: Etat = sqlx::query_as(
            "SELECT f.statut_pa, f.statut_pa_le IS NULL, \
                    (SELECT COUNT(*) FROM file_plateforme p WHERE p.facture_id = f.id AND p.etat = 'transmise'), \
                    (SELECT COUNT(p.prochaine_lecture_le) FROM file_plateforme p WHERE p.facture_id = f.id) \
             FROM factures f WHERE f.id = $1",
        )
        .bind(facture)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        lus.push(etat);
    }
    let deposee = Some("deposee".to_owned());
    assert_eq!(
        lus,
        [
            (deposee.clone(), true, 1, 1),
            (deposee.clone(), true, 1, 1),
            (deposee, true, 1, 0),
            (None, true, 0, 0),
        ]
    );
    tx.rollback().await.unwrap();
}
