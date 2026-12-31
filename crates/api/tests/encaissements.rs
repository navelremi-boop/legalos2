//! Règlement d'une facture : date obligatoire, jamais deux fois la même somme, jamais plus que le reste dû, et transmis à
//! la plateforme agréée avec sa date et sa ventilation, sans que l'utilisateur subisse une panne de celle-ci.
//! Postgres réel et binaire Typst (variable `TYPST` ou `LEGALOS_TYPST`, comme la CI). Nécessite `DATABASE_URL`.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use axum::http::StatusCode;
use serde_json::{json, Value};
use uuid::Uuid;

#[path = "support/plateforme.rs"]
mod plateforme;
#[path = "support/mod.rs"]
mod support;

use plateforme::{
    appel, avoir_de, banc, decor, emettre, encaisser, facture_de, facture_honoraires,
    facture_validee, jour_paris, pa, Banc, Decor, Reponse,
};

/// Montants enregistrés, du premier au dernier.
async fn reglements(banc: &Banc, id: Uuid) -> Vec<i64> {
    sqlx::query_scalar(
        "SELECT montant_centimes FROM facture_encaissements WHERE facture_id = $1 ORDER BY cree_le, id",
    )
    .bind(id)
    .fetch_all(&banc.pool)
    .await
    .unwrap()
}

async fn deposee(banc: &Banc, d: &Decor, id: Uuid) {
    let (statut, corps) = emettre(banc, d, id, &format!("depot-{id}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
}

fn simple(corps: &Value) -> String {
    corps["message"]
        .as_str()
        .unwrap_or_default()
        .replace(['\u{a0}', '\u{202f}'], " ")
}

#[tokio::test]
async fn la_date_du_reglement_est_exigee_valide_et_jamais_future() {
    let banc = banc().await;
    let d = decor(&banc, 71_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    let chemin = format!("/factures/{id}/encaissements");
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        &chemin,
        &d.cabinet.jeton,
        json!({ "montant_centimes": 100, "cle_idempotence": format!("sans-date-{id}") }),
    )
    .await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "sans date : {corps:?}");
    assert!(simple(&corps).contains("date du règlement"), "{corps:?}");
    let demain = jour_paris(&banc, 1).await;
    for faux in [
        "",
        "31/12/2026",
        "2026-02-29",
        "2026-13-01",
        "2026-1-1",
        "2026-12-01T10:00:00Z",
        demain.as_str(),
    ] {
        let (statut, corps) =
            encaisser(&banc, &d, id, 100, faux, &format!("faux-{faux}-{id}")).await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "« {faux} » : {corps:?}");
    }
    assert!(reglements(&banc, id).await.is_empty());

    let (aujourdhui, avant) = (jour_paris(&banc, 0).await, jour_paris(&banc, -40).await);
    for (n, date) in [aujourdhui, avant].iter().enumerate() {
        let (statut, corps) = encaisser(&banc, &d, id, 100, date, &format!("bon-{n}-{id}")).await;
        assert_eq!(statut, StatusCode::OK, "{date} : {corps:?}");
    }
    assert_eq!(reglements(&banc, id).await, [100, 100]);
}

#[tokio::test]
async fn le_reglement_part_avec_sa_date_et_sa_ventilation_exacte_au_centime() {
    let banc = banc().await;
    let d = decor(&banc, 72_000_001).await;
    // 27 050 taxés + 5 410 de TVA + 1 300 de débours = 33 760.
    let id = facture_validee(&banc, &d).await;
    deposee(&banc, &d, id).await;
    let date = jour_paris(&banc, -3).await;
    for (n, montant) in [10_000, 10_001, 13_759].into_iter().enumerate() {
        let (statut, corps) =
            encaisser(&banc, &d, id, montant, &date, &format!("part-{n}-{id}")).await;
        assert_eq!(statut, StatusCode::OK, "{corps:?}");
    }
    let envois = pa().gardes("encaissement", id);
    let lus: Vec<_> = envois
        .iter()
        .map(|e| {
            (
                e.corps["montant_centimes"].clone(),
                e.corps["date_reglement"].clone(),
                e.corps["ventilation"].clone(),
            )
        })
        .collect();
    let part = |taxe: i64, debours: i64| {
        json!([
            { "taux_tva_bp": 2_000, "montant_centimes": taxe },
            { "taux_tva_bp": null, "montant_centimes": debours },
        ])
    };
    assert_eq!(
        lus,
        [
            (json!(10_000), json!(date), part(9_615, 385)),
            (json!(10_001), json!(date), part(9_616, 385)),
            (json!(13_759), json!(date), part(13_229, 530)),
        ]
    );
}

#[tokio::test]
async fn sans_debours_tout_le_reglement_est_au_taux_de_la_facture() {
    let banc = banc().await;
    let d = decor(&banc, 72_100_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    deposee(&banc, &d, id).await;
    let date = jour_paris(&banc, 0).await;
    let (statut, corps) = encaisser(&banc, &d, id, 3_333, &date, &format!("un-{id}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    assert_eq!(
        pa().gardes("encaissement", id)[0].corps["ventilation"],
        json!([{ "taux_tva_bp": 2_000, "montant_centimes": 3_333 }])
    );
}

#[tokio::test]
async fn une_plateforme_en_panne_ou_un_refus_ne_change_rien_pour_l_utilisateur() {
    let banc = banc().await;
    let d = decor(&banc, 73_000_001).await;
    let date = jour_paris(&banc, 0).await;
    for (statut_http, message) in [(503, "indisponible"), (422, "date illisible")] {
        let id = facture_honoraires(&banc, &d, 10_000).await;
        deposee(&banc, &d, id).await;
        pa().regler(
            id,
            Reponse::Echec(statut_http, json!({ "message": message })),
        );
        let (statut, corps) = encaisser(&banc, &d, id, 5_000, &date, &format!("panne-{id}")).await;
        assert_eq!(statut, StatusCode::OK, "{statut_http} : {corps:?}");
        assert_eq!(reglements(&banc, id).await, [5_000]);
    }
}

#[tokio::test]
async fn une_cle_rejouee_n_ajoute_rien_et_ne_sert_jamais_a_un_autre_reglement() {
    let banc = banc().await;
    let d = decor(&banc, 74_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    let autre = facture_honoraires(&banc, &d, 10_000).await;
    deposee(&banc, &d, id).await;
    let (date, veille) = (jour_paris(&banc, 0).await, jour_paris(&banc, -1).await);
    let cle = format!("regl-{id}");
    for _ in 0..2 {
        let (statut, corps) = encaisser(&banc, &d, id, 5_000, &date, &cle).await;
        assert_eq!(statut, StatusCode::OK, "{corps:?}");
    }
    assert_eq!(reglements(&banc, id).await, [5_000]);
    assert_eq!(pa().appels("encaissement", id).len(), 1, "une transmission");

    for (facture, montant, jour, quoi) in [
        (id, 4_000, &date, "autre montant"),
        (id, 5_000, &veille, "autre date"),
        (autre, 5_000, &date, "autre facture"),
    ] {
        let (statut, corps) = encaisser(&banc, &d, facture, montant, jour, &cle).await;
        assert_eq!(statut, StatusCode::CONFLICT, "{quoi} : {corps:?}");
    }
    assert_eq!(reglements(&banc, id).await, [5_000]);
    assert!(reglements(&banc, autre).await.is_empty());

    // Le rejeu répond encore quand la facture est soldée.
    let (statut, _) = encaisser(&banc, &d, id, 7_000, &date, &format!("solde-{id}")).await;
    assert_eq!(statut, StatusCode::OK);
    let (statut, corps) = encaisser(&banc, &d, id, 5_000, &date, &cle).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
}

#[tokio::test]
async fn un_reglement_au_dela_du_reste_du_est_refuse_avec_ce_reste() {
    let banc = banc().await;
    let d = decor(&banc, 75_000_001).await;
    let date = jour_paris(&banc, 0).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    let (statut, corps) = encaisser(&banc, &d, id, 12_001, &date, &format!("trop-{id}")).await;
    assert_eq!(statut, StatusCode::CONFLICT, "{corps:?}");
    assert!(simple(&corps).contains("120,00 €"), "{corps:?}");
    let (statut, _) = encaisser(&banc, &d, id, 7_000, &date, &format!("un-{id}")).await;
    assert_eq!(statut, StatusCode::OK);
    let (statut, corps) = encaisser(&banc, &d, id, 5_001, &date, &format!("deux-{id}")).await;
    assert_eq!(statut, StatusCode::CONFLICT, "{corps:?}");
    assert!(simple(&corps).contains("50,00 €"), "{corps:?}");
    assert_eq!(reglements(&banc, id).await, [7_000]);
}

#[tokio::test]
async fn la_provision_imputee_reduit_le_reste_du_de_la_facture_finale() {
    let banc = banc().await;
    let d = decor(&banc, 75_100_001).await;
    let date = jour_paris(&banc, 0).await;
    let lignes =
        json!([{ "libelle": "Provision", "nature": "honoraires", "montant_ht_centimes": 10_000 }]);
    let provision = facture_de(&banc, &d, lignes, json!({ "acompte": true })).await;
    let cle = format!("prov-{provision}");
    let (statut, _) = encaisser(&banc, &d, provision, 12_000, &date, &cle).await;
    assert_eq!(statut, StatusCode::OK);
    let finale = facture_honoraires(&banc, &d, 20_000).await;
    let (statut, corps) =
        encaisser(&banc, &d, finale, 12_001, &date, &format!("trop-{finale}")).await;
    assert_eq!(statut, StatusCode::CONFLICT, "{corps:?}");
    assert!(simple(&corps).contains("120,00 €"), "{corps:?}");
    let (statut, _) = encaisser(&banc, &d, finale, 12_000, &date, &format!("bon-{finale}")).await;
    assert_eq!(statut, StatusCode::OK);
}

/// La validation attend le verrou d'un règlement en cours : une fois libérée, elle impute aussi ce règlement.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn un_reglement_enregistre_pendant_la_validation_est_impute() {
    let banc = banc().await;
    let d = decor(&banc, 75_200_001).await;
    let lignes =
        json!([{ "libelle": "Provision", "nature": "honoraires", "montant_ht_centimes": 10_000 }]);
    let provision = facture_de(&banc, &d, lignes, json!({ "acompte": true })).await;
    let mut reglement = banc.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM factures WHERE id = $1 FOR UPDATE")
        .bind(provision)
        .execute(&mut *reglement)
        .await
        .unwrap();
    let validation = facture_honoraires(&banc, &d, 20_000);
    let paiement = async {
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        sqlx::query(
            "INSERT INTO facture_encaissements (id, facture_id, montant_centimes, cle_idempotence) \
             VALUES ($1, $2, 12000, $3)",
        )
        .bind(Uuid::now_v7())
        .bind(provision)
        .bind(format!("pendant-{provision}"))
        .execute(&mut *reglement)
        .await
        .unwrap();
        reglement.commit().await.unwrap();
    };
    let (finale, ()) = tokio::join!(validation, paiement);
    let impute: Option<i64> = sqlx::query_scalar(
        "SELECT montant_impute_centimes FROM facture_provisions_imputees WHERE provision_id = $1 AND facture_finale_id = $2",
    )
    .bind(provision)
    .bind(finale)
    .fetch_optional(&banc.pool)
    .await
    .unwrap();
    assert_eq!(impute, Some(12_000));
}

/// Deux règlements qui dépasseraient ensemble : autant de connexions à la base, un seul passe.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deux_reglements_simultanes_ne_depassent_jamais_le_reste_du() {
    let banc = banc().await;
    let d = decor(&banc, 76_000_001).await;
    let date = jour_paris(&banc, 0).await;
    for tour in 0..5 {
        let id = facture_honoraires(&banc, &d, 10_000).await;
        let cles = ["a", "b"].map(|n| format!("double-{n}-{id}"));
        let (a, b) = tokio::join!(
            encaisser(&banc, &d, id, 8_000, &date, &cles[0]),
            encaisser(&banc, &d, id, 8_000, &date, &cles[1]),
        );
        let mut statuts = [a.0.as_u16(), b.0.as_u16()];
        statuts.sort_unstable();
        assert_eq!(statuts, [200, 409], "tour {tour} : {a:?} {b:?}");
        assert_eq!(reglements(&banc, id).await, [8_000]);
    }
}

#[tokio::test]
async fn un_avoir_ne_se_regle_pas_et_annule_la_dette_de_sa_facture() {
    let banc = banc().await;
    let d = decor(&banc, 77_000_001).await;
    let date = jour_paris(&banc, 0).await;
    let jeton = &d.cabinet.jeton;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    sqlx::query("UPDATE contacts SET email = 'client@example.test' WHERE cabinet_id = $1")
        .bind(d.cabinet.id)
        .execute(&banc.pool)
        .await
        .unwrap();
    let modele = json!({
        "id": Uuid::now_v7(), "nom": "Premier rappel", "objet": "Facture {{numero}}",
        "corps_html": "<p>Reste {{reste}}</p>", "ordre": 10
    });
    let (statut, corps) = appel(&banc.app, "POST", "/messagerie/modeles", jeton, modele).await;
    assert!(statut.is_success(), "{corps:?}");
    let apercu = format!("/factures/{id}/relances/apercu");
    let (statut, corps) = appel(&banc.app, "POST", &apercu, jeton, json!({})).await;
    assert_eq!(statut, StatusCode::OK, "due, elle se relance : {corps:?}");

    let avoir = avoir_de(&banc, &d, id).await;
    let (statut, corps) = encaisser(&banc, &d, avoir, 100, &date, &format!("av-{avoir}")).await;
    assert_eq!(statut, StatusCode::CONFLICT, "avoir : {corps:?}");
    let (statut, corps) = encaisser(&banc, &d, id, 100, &date, &format!("an-{id}")).await;
    assert_eq!(statut, StatusCode::CONFLICT, "facture annulée : {corps:?}");
    let (statut, corps) = appel(&banc.app, "POST", &apercu, jeton, json!({})).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "relance : {corps:?}");
}
