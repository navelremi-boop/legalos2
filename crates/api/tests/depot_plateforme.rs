//! Dépôt d'une facture à la plateforme agréée : le PDF Factur-X figé à la validation est transmis octet pour octet
//! (celui que sert `GET /factures/{id}/pdf`, identique à la régénération), avec les valeurs de la facture en base ;
//! le rejeu d'une même clé n'envoie rien.
//! Postgres réel et binaire Typst (variable `TYPST` ou `LEGALOS_TYPST`, comme la CI). Nécessite `DATABASE_URL`.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use axum::http::StatusCode;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use legalos_api::routes::factures::pdf_depuis_base;
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

#[path = "support/plateforme.rs"]
mod plateforme;
#[path = "support/mod.rs"]
mod support;

use plateforme::{
    avoir_de, banc, decor, emettre, facture_de, facture_honoraires, facture_validee, octets, pa,
    particulier, statut_pa, Banc, Reponse,
};

async fn nombre_d_envois(banc: &Banc, id: Uuid) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM envois_plateforme WHERE facture_id = $1")
        .bind(id)
        .fetch_one(&banc.pool)
        .await
        .unwrap()
}

async fn artefact_pdf(banc: &Banc, id: Uuid) -> Vec<u8> {
    sqlx::query_scalar("SELECT pdf_octets FROM facture_artefacts WHERE facture_id = $1")
        .bind(id)
        .fetch_one(&banc.pool)
        .await
        .unwrap()
}

// ---------- essais ----------

#[tokio::test]
async fn le_depot_transmet_le_pdf_factur_x_fige_et_les_valeurs_de_la_base_et_se_rejoue_sans_renvoi()
{
    let banc = banc().await;
    let d = decor(&banc, 81_000_001).await;
    let id = facture_validee(&banc, &d).await;
    let fige = artefact_pdf(&banc, id).await;
    let cle = format!("depot-{id}");

    let (statut, corps) = emettre(&banc, &d, id, &cle).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let recus = pa().gardes("depot", id);
    assert_eq!(recus.len(), 1, "un dépôt reçu");
    assert_eq!(recus[0].cle, cle);
    let depot = &recus[0].corps;

    // Le PDF reçu est celui qui a été figé à la validation, octet pour octet : celui que sert l'API et celui
    // qu'une régénération produit.
    let recu = STANDARD
        .decode(depot["pdf_facturx_base64"].as_str().unwrap())
        .unwrap();
    assert!(recu.starts_with(b"%PDF-"));
    assert_eq!(recu, fige, "PDF figé en base");
    assert_eq!(
        recu,
        octets(&banc.app, &format!("/factures/{id}/pdf"), &d.cabinet.jeton).await,
        "PDF servi par l'API"
    );
    assert_eq!(
        recu,
        pdf_depuis_base(&banc.pool, id).await.expect("régénération"),
        "régénération identique à l'octet"
    );
    assert_eq!(
        depot["pdf_sha256"].as_str().unwrap(),
        hex::encode(Sha256::digest(&recu))
    );

    // Les valeurs déclarées sont celles de la base.
    let (numero, ht, tva, ttc, emission): (i64, i64, i64, i64, String) = sqlx::query_as(
        "SELECT numero, montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, to_char(date_emission, 'YYYY-MM-DD') FROM factures WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&banc.pool)
    .await
    .unwrap();
    assert_eq!(depot["numero"], numero);
    assert_eq!(depot["type_document"], "facture");
    assert_eq!(depot["date_emission"], emission);
    assert_eq!(depot["montant_ht_centimes"], ht);
    assert_eq!(depot["montant_tva_centimes"], tva);
    assert_eq!(depot["montant_ttc_centimes"], ttc);
    let (denomination, siren_vendeur, tva_vendeur): (String, String, String) = sqlx::query_as(
        "SELECT denomination, siren, numero_tva FROM identite_cabinet WHERE cabinet_id = $1",
    )
    .bind(d.cabinet.id)
    .fetch_one(&banc.pool)
    .await
    .unwrap();
    assert_eq!(depot["vendeur"]["nom"], denomination);
    assert_eq!(depot["vendeur"]["siren"], siren_vendeur);
    assert_eq!(depot["vendeur"]["numero_tva"], tva_vendeur);
    assert_eq!(depot["acheteur"]["nom"], "Société Cerise & Fils");
    assert!(depot["acheteur"]["siren"].is_string());
    assert!(depot["acheteur"]["numero_tva"].is_string());
    assert_eq!(nombre_d_envois(&banc, id).await, 1);

    // Rejeu avec la même clé : rien n'est renvoyé, aucun doublon.
    let (statut, _) = emettre(&banc, &d, id, &cle).await;
    assert_eq!(statut, StatusCode::OK);
    assert_eq!(
        pa().appels("depot", id).len(),
        1,
        "aucun nouvel envoi au rejeu"
    );
    assert_eq!(nombre_d_envois(&banc, id).await, 1);
}

#[tokio::test]
async fn un_refus_rejette_la_facture_avec_son_motif_et_seule_une_cle_nouvelle_redepose() {
    let banc = banc().await;
    let d = decor(&banc, 82_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    let cle = format!("refus-{id}");
    let motif = "Le CII du PDF ne\n\u{7}correspond   pas à la facture.";
    pa().regler(id, Reponse::Echec(422, json!({ "message": motif })));

    let (statut, corps) = emettre(&banc, &d, id, &cle).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    assert_eq!(corps["statut_pa"], "rejetee");
    assert_eq!(
        corps["statut_pa_motif"],
        "Le CII du PDF ne correspond pas à la facture."
    );
    assert!(corps["statut_pa_le"].is_string());
    assert_eq!(nombre_d_envois(&banc, id).await, 0);

    // La plateforme accepterait maintenant : la même clé rend l'état courant et n'envoie rien.
    pa().retablir(id);
    let (statut, corps) = emettre(&banc, &d, id, &cle).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    assert_eq!(corps["statut_pa"], "rejetee");
    assert_eq!(pa().appels("depot", id).len(), 1);

    let (statut, corps) = emettre(&banc, &d, id, &format!("reprise-{id}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    assert_eq!(corps["statut_pa"], "deposee");
    assert!(corps["statut_pa_motif"].is_null(), "l'ancien motif part");
    assert_eq!(pa().gardes("depot", id).len(), 1);
    assert_eq!(nombre_d_envois(&banc, id).await, 1);
}

#[tokio::test]
async fn un_motif_demesure_est_borne() {
    let banc = banc().await;
    let d = decor(&banc, 82_100_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    pa().regler(
        id,
        Reponse::Echec(400, json!({ "message": "é".repeat(5_000) })),
    );
    let (_, corps) = emettre(&banc, &d, id, &format!("long-{id}")).await;
    assert_eq!(corps["statut_pa"], "rejetee");
    let motif = corps["statut_pa_motif"].as_str().unwrap();
    assert!(motif.chars().count() <= 400, "{}", motif.chars().count());
}

#[tokio::test]
async fn un_depot_recu_n_est_pas_une_acceptation() {
    let banc = banc().await;
    let d = decor(&banc, 85_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    let (statut, _) = emettre(&banc, &d, id, &format!("recu-{id}")).await;
    assert_eq!(statut, StatusCode::OK);
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("deposee"));
}

#[tokio::test]
async fn deux_cles_differentes_ne_deposent_qu_une_fois() {
    let banc = banc().await;
    let d = decor(&banc, 86_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    for n in 1..=2 {
        let (statut, corps) = emettre(&banc, &d, id, &format!("cle-{n}-{id}")).await;
        assert_eq!(statut, StatusCode::OK, "{corps:?}");
    }
    assert_eq!(pa().appels("depot", id).len(), 1, "l'une après l'autre");

    let id = facture_honoraires(&banc, &d, 11_000).await;
    let cles = ["a", "b", "c"].map(|n| format!("ensemble-{n}-{id}"));
    let (a, b, c) = tokio::join!(
        emettre(&banc, &d, id, &cles[0]),
        emettre(&banc, &d, id, &cles[1]),
        emettre(&banc, &d, id, &cles[2]),
    );
    assert_eq!([a.0, b.0, c.0], [StatusCode::OK; 3]);
    assert_eq!(pa().appels("depot", id).len(), 1, "toutes ensemble");
}

#[tokio::test]
async fn une_cle_deja_prise_par_une_autre_facture_est_refusee() {
    let banc = banc().await;
    let d = decor(&banc, 87_000_001).await;
    let premiere = facture_honoraires(&banc, &d, 10_000).await;
    let seconde = facture_honoraires(&banc, &d, 12_000).await;
    let cle = format!("partagee-{premiere}");
    assert_eq!(emettre(&banc, &d, premiere, &cle).await.0, StatusCode::OK);
    let (statut, corps) = emettre(&banc, &d, seconde, &cle).await;
    assert_eq!(statut, StatusCode::CONFLICT, "{corps:?}");
    assert_eq!(statut_pa(&banc, seconde).await, None);
    assert!(pa().appels("depot", seconde).is_empty());
}

#[tokio::test]
async fn une_panne_ou_un_reglage_a_revoir_laisse_la_facture_a_deposer_sans_erreur() {
    let banc = banc().await;
    let d = decor(&banc, 88_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    // Avec un motif aussi : seul le statut HTTP dit qu'il s'agit d'une panne.
    for statut_http in [500, 503, 408, 429, 401, 403] {
        let facture = facture_honoraires(&banc, &d, 10_000).await;
        pa().regler(
            facture,
            Reponse::Echec(statut_http, json!({ "message": "motif de la panne" })),
        );
        let (statut, corps) = emettre(&banc, &d, facture, &format!("panne-{facture}")).await;
        assert_eq!(statut, StatusCode::OK, "{statut_http} : {corps:?}");
        assert_eq!(corps["statut_pa"], "a_deposer", "{statut_http}");
        assert!(corps["statut_pa_motif"].is_null(), "{statut_http}");
        assert_eq!(nombre_d_envois(&banc, facture).await, 0);
    }
    // 4xx sans motif : rien ne dit que la facture est refusée.
    pa().regler(id, Reponse::Echec(400, json!({ "message": "  " })));
    let (statut, corps) = emettre(&banc, &d, id, &format!("muet-{id}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    assert_eq!(corps["statut_pa"], "a_deposer");
}

#[tokio::test]
async fn l_e_reporting_transmis_est_depose_jamais_accepte() {
    let banc = banc().await;
    let d = decor(&banc, 89_000_001).await;
    let client = particulier(&banc, &d).await;
    let lignes =
        json!([{ "libelle": "Honoraires", "nature": "honoraires", "montant_ht_centimes": 10_000 }]);
    let options = json!({ "contact_id": client, "type_client": "particulier" });
    let id = facture_de(&banc, &d, lignes, options).await;
    let (statut, corps) = emettre(&banc, &d, id, &format!("e-report-{id}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    assert_eq!(corps["statut_pa"], "deposee");
    assert_eq!(pa().gardes("e-reporting", id).len(), 1);
    assert!(pa().appels("depot", id).is_empty());
}

#[tokio::test]
async fn le_depot_reprend_les_octets_stockes_sans_les_regenerer() {
    let banc = banc().await;
    let d = decor(&banc, 83_000_001).await;
    let id = facture_validee(&banc, &d).await;
    // Un artefact marqué : s'il n'est pas régénéré, c'est lui qui part ; sinon le dépôt reprendrait un PDF neuf.
    let mut marque = artefact_pdf(&banc, id).await;
    marque.extend_from_slice(b"\n% octets stockes\n");
    sqlx::query("UPDATE facture_artefacts SET pdf_octets = $2 WHERE facture_id = $1")
        .bind(id)
        .bind(&marque)
        .execute(&banc.pool)
        .await
        .unwrap();

    let (statut, corps) = emettre(&banc, &d, id, &format!("fige-{id}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let recus = pa().gardes("depot", id);
    let recu = STANDARD
        .decode(recus[0].corps["pdf_facturx_base64"].as_str().unwrap())
        .unwrap();
    assert_eq!(recu, marque, "le PDF déposé est celui du stockage");
    assert_ne!(
        recu,
        pdf_depuis_base(&banc.pool, id).await.unwrap(),
        "preuve que le marquage se distingue d'une régénération"
    );
}

#[tokio::test]
async fn le_depot_d_un_avoir_porte_son_pdf_et_son_type() {
    let banc = banc().await;
    let d = decor(&banc, 84_000_001).await;
    let origine = facture_validee(&banc, &d).await;
    let avoir = avoir_de(&banc, &d, origine).await;

    let (statut, corps) = emettre(&banc, &d, avoir, &format!("avoir-{avoir}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let recus = pa().gardes("depot", avoir);
    assert_eq!(recus.len(), 1);
    let depot = &recus[0].corps;
    assert_eq!(depot["type_document"], "avoir");
    let recu = STANDARD
        .decode(depot["pdf_facturx_base64"].as_str().unwrap())
        .unwrap();
    assert_eq!(recu, artefact_pdf(&banc, avoir).await);
    assert_eq!(
        depot["numero"],
        sqlx::query_scalar::<_, i64>("SELECT numero FROM factures WHERE id = $1")
            .bind(avoir)
            .fetch_one(&banc.pool)
            .await
            .unwrap()
    );
}
