//! Dépôt d'une facture à la plateforme agréée : le PDF Factur-X figé à la validation est transmis octet pour octet
//! (celui que sert `GET /factures/{id}/pdf`, identique à la régénération), avec les valeurs de la facture en base ;
//! un dépôt refusé n'est pas enregistré et la clé reste utilisable ; le rejeu d'une même clé n'envoie rien.
//! Plateforme simulée par un serveur HTTP local qui garde ce qu'il reçoit. Postgres réel et binaire Typst
//! (variable `TYPST` ou `LEGALOS_TYPST`, comme la CI). Nécessite `DATABASE_URL`.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, Request, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use http_body_util::BodyExt;
use legalos_api::config::Config;
use legalos_api::routes::factures::pdf_depuis_base;
use legalos_api::{build_app_state, build_router};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use totp_rs::{Algorithm, Builder, Secret, Totp};
use tower::ServiceExt;
use uuid::Uuid;

#[path = "support/mod.rs"]
mod support;

use support::demo_seed::{DEMO_PASSWORD, DEMO_TOTP_SECRET_BASE32};

fn ensure_test_env() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let _ = dotenvy::dotenv();
        std::env::set_var(
            "SECRETS_CHIFFREMENT_KEY",
            "legalos_demo_chiffrement_32oct!!",
        );
        std::env::set_var("LEGALOS_MODE", "development");
    });
}

// ---------- plateforme simulée ----------

#[derive(Default)]
struct Pa {
    /// (clé d'idempotence, corps) de chaque dépôt accepté, dans l'ordre.
    recus: Mutex<Vec<(String, Value)>>,
    /// Références dont le dépôt est refusé (422 avec un motif).
    refus: Mutex<HashSet<String>>,
    cles: Mutex<HashMap<String, String>>,
}

impl Pa {
    fn recus_de(&self, reference: Uuid) -> Vec<(String, Value)> {
        self.recus
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, corps)| corps["reference"] == reference.to_string())
            .cloned()
            .collect()
    }
}

async fn deposer(
    State(pa): State<Arc<Pa>>,
    entetes: HeaderMap,
    Json(corps): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let cle = entetes["idempotency-key"].to_str().unwrap().to_owned();
    if let Some(id) = pa.cles.lock().unwrap().get(&cle) {
        return (StatusCode::OK, Json(json!({ "id": id })));
    }
    let reference = corps["reference"].as_str().unwrap().to_owned();
    if pa.refus.lock().unwrap().contains(&reference) {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(
                json!({ "message": "Dépôt refusé : le CII du PDF ne correspond pas à la facture." }),
            ),
        );
    }
    let mut recus = pa.recus.lock().unwrap();
    let id = format!("pa-{}", recus.len() + 1);
    recus.push((cle.clone(), corps));
    pa.cles.lock().unwrap().insert(cle, id.clone());
    (StatusCode::OK, Json(json!({ "id": id })))
}

/// Serveur de la plateforme simulée, lancé une fois pour tout le binaire de tests sur son propre fil.
fn pa() -> &'static Arc<Pa> {
    static PA: OnceLock<Arc<Pa>> = OnceLock::new();
    PA.get_or_init(|| {
        let pa = Arc::new(Pa::default());
        let (envoi, reception) = std::sync::mpsc::channel();
        let pour_serveur = pa.clone();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async move {
                let ecoute = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                envoi.send(ecoute.local_addr().unwrap().port()).unwrap();
                let app = Router::new()
                    .route("/v1/factures/deposer", post(deposer))
                    .with_state(pour_serveur);
                axum::serve(ecoute, app).await.unwrap();
            });
        });
        let port = reception.recv().unwrap();
        std::env::set_var("PA_BASE_URL", format!("http://127.0.0.1:{port}"));
        pa
    })
}

// ---------- banc ----------

struct Banc {
    app: axum::Router,
    pool: sqlx::PgPool,
}

async fn banc() -> Banc {
    ensure_test_env();
    pa();
    let mut config = Config::from_env().expect("DATABASE_URL requis");
    config.run_migrations = false;
    let pool = legalos_api::db::connect_pool(&config.database_url)
        .await
        .expect("connexion Postgres");
    legalos_api::db::appliquer_migrations(&pool)
        .await
        .expect("migrations");
    let state = build_app_state(&config, pool.clone())
        .await
        .expect("AppState");
    Banc {
        app: build_router(state),
        pool,
    }
}

async fn json_body(response: axum::response::Response) -> Value {
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("corps")
        .to_bytes();
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

fn code_totp() -> String {
    let secret = Secret::try_from_base32(DEMO_TOTP_SECRET_BASE32).expect("secret");
    let totp: Totp = Builder::new()
        .with_secret(secret.as_bytes().to_vec())
        .with_algorithm(Algorithm::SHA1)
        .with_account_name("depot@cabinet-fictif.example")
        .with_issuer(Some("LEGAL OS"))
        .build()
        .expect("totp");
    totp.generate_current().to_string()
}

async fn jeton(app: &axum::Router, email: &str) -> String {
    let connexion = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/connexion")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "email": email, "password": DEMO_PASSWORD, "nom_appareil": "depot-pa" })
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(connexion.status(), StatusCode::OK);
    let session = json_body(connexion).await["session_token"]
        .as_str()
        .expect("session")
        .to_string();
    let verification = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/totp/verifier")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "session_token": session, "code_totp": code_totp() }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(verification.status(), StatusCode::OK);
    json_body(verification).await["access_token"]
        .as_str()
        .expect("jeton")
        .to_string()
}

async fn appel(
    app: &axum::Router,
    methode: &str,
    uri: &str,
    jeton: &str,
    corps: Value,
) -> (StatusCode, Value) {
    let reponse = app
        .clone()
        .oneshot(
            Request::builder()
                .method(methode)
                .uri(uri)
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {jeton}"))
                .body(Body::from(corps.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let statut = reponse.status();
    (statut, json_body(reponse).await)
}

async fn octets(app: &axum::Router, uri: &str, jeton: &str) -> Vec<u8> {
    let reponse = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(uri)
                .header("authorization", format!("Bearer {jeton}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(reponse.status(), StatusCode::OK);
    reponse
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec()
}

// ---------- valeurs fictives valides (clés de contrôle calculées, jamais écrites en dur) ----------

fn luhn_valide(chiffres: &str) -> bool {
    let somme: u32 = chiffres
        .chars()
        .rev()
        .enumerate()
        .map(|(i, c)| {
            let n = c.to_digit(10).unwrap();
            if i % 2 == 1 {
                let double = n * 2;
                if double > 9 {
                    double - 9
                } else {
                    double
                }
            } else {
                n
            }
        })
        .sum();
    somme % 10 == 0
}

fn siren(prefixe: u32) -> String {
    let base = format!("{prefixe:08}");
    (0..10)
        .map(|d| format!("{base}{d}"))
        .find(|s| luhn_valide(s))
        .expect("un chiffre de contrôle existe")
}

fn tva_fr(siren: &str) -> String {
    let n: u64 = siren.parse().unwrap();
    format!("FR{:02}{siren}", (12 + 3 * (n % 97)) % 97)
}

fn iban_fr(bban: &str) -> String {
    let reste = |texte: &str| {
        texte.chars().fold(0_u64, |acc, c| match c.to_digit(36) {
            Some(v) if c.is_ascii_digit() => (acc * 10 + u64::from(v)) % 97,
            Some(v) => (acc * 100 + u64::from(v)) % 97,
            None => acc,
        })
    };
    let cle = 98 - reste(&format!("{bban}FR00"));
    format!("FR{cle:02}{bban}")
}

struct Cabinet {
    id: Uuid,
    jeton: String,
}

/// Cabinet fictif avec son identité complète, un client professionnel désigné sur un dossier : de quoi valider.
struct Decor {
    cabinet: Cabinet,
    dossier: Uuid,
}

async fn decor(banc: &Banc, prefixe: u32) -> Decor {
    let hash = legalos_api::auth::password::hash_password(DEMO_PASSWORD).expect("hash");
    let totp = legalos_api::auth::totp::chiffrer_secret_totp(
        DEMO_TOTP_SECRET_BASE32.as_bytes(),
        b"legalos_demo_chiffrement_32oct!!",
    )
    .expect("totp");
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, $3, TRUE)")
        .bind(id)
        .bind(format!("depot-{id}"))
        .bind("Cabinet dépôt")
        .execute(&banc.pool)
        .await
        .expect("cabinet");
    let email = format!("admin-{id}@cabinet-depot.example");
    sqlx::query(
        "INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif, role) VALUES ($1, $2, $3, $4, $5, TRUE, 'administrateur')",
    )
    .bind(Uuid::now_v7())
    .bind(id)
    .bind(&email)
    .bind(&hash)
    .bind(&totp)
    .execute(&banc.pool)
    .await
    .expect("utilisateur");
    let cabinet = Cabinet {
        id,
        jeton: jeton(&banc.app, &email).await,
    };

    let s = siren(prefixe);
    let revision: i64 =
        sqlx::query_scalar("SELECT revision FROM identite_cabinet WHERE cabinet_id = $1")
            .bind(id)
            .fetch_one(&banc.pool)
            .await
            .expect("révision");
    let (statut, corps) = appel(
        &banc.app,
        "PATCH",
        "/cabinet/identite",
        &cabinet.jeton,
        json!({
            "base_revision": revision,
            "idempotence_cle": format!("identite-{}", Uuid::now_v7()),
            "denomination": "Cabinet Dépôt",
            "forme_juridique": "SELARL",
            "siren": s,
            "numero_tva": tva_fr(&s),
            "adresse_ligne": format!("{prefixe} rue du Palais"),
            "code_postal": "75001",
            "ville": "Paris",
            "pays": "FR",
            "iban": iban_fr(&format!("{prefixe:023}")),
            "bic": "DEPOFRPP",
            "delai_paiement_jours": 30,
            "taux_tva_bp": 2_000,
            "mentions_paiement": "Pénalités de retard : trois fois le taux d'intérêt légal.",
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");

    let dossier = Uuid::now_v7();
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        "/dossiers",
        &cabinet.jeton,
        json!({
            "id": dossier, "idempotence_cle": format!("dossier-{dossier}"), "nom": "Dossier d'essai",
            "chemise": "kraft", "juridiction": "TJ de Lyon", "numero_rg": format!("RG{dossier}"), "restreint": false
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");

    let siren_client = siren(prefixe + 500);
    let contact = Uuid::now_v7();
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        "/contacts",
        &cabinet.jeton,
        json!({
            "id": contact, "idempotence_cle": format!("contact-{contact}"), "nature": "morale",
            "nom": "Société Cerise & Fils", "prenoms": null, "siren": siren_client,
            "numero_tva": tva_fr(&siren_client), "type_client": "professionnel"
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let coordonnee = Uuid::now_v7();
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        &format!("/contacts/{contact}/coordonnees"),
        &cabinet.jeton,
        json!({
            "id": coordonnee, "idempotence_cle": format!("coordonnee-{coordonnee}"), "genre": "adresse",
            "usage": "siege", "valeur": "1 place Bellecour 69002 Lyon", "principale": true
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let qualite: Uuid =
        sqlx::query_scalar("SELECT id FROM qualites WHERE cabinet_id = $1 AND code = 'client'")
            .bind(id)
            .fetch_one(&banc.pool)
            .await
            .expect("qualité client");
    let intervenant = Uuid::now_v7();
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        &format!("/dossiers/{dossier}/intervenants"),
        &cabinet.jeton,
        json!({ "id": intervenant, "idempotence_cle": format!("intervenant-{intervenant}"), "contact_id": contact, "qualite_id": qualite }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    Decor { cabinet, dossier }
}

/// Facture validée (honoraires, débours et frais, TVA à 20 %).
async fn facture_validee(banc: &Banc, d: &Decor) -> Uuid {
    let id = Uuid::now_v7();
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        "/factures",
        &d.cabinet.jeton,
        json!({
            "id": id, "dossier_id": d.dossier, "taux_tva_bp": 2000,
            "lignes": [
                { "libelle": "Consultation initiale", "nature": "honoraires", "montant_ht_centimes": 25_000 },
                { "libelle": "Droit de plaidoirie", "nature": "debours", "montant_ht_centimes": 1_300 },
                { "libelle": "Frais de reprographie", "nature": "frais", "montant_ht_centimes": 2_050 },
            ]
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        &format!("/factures/{id}/valider"),
        &d.cabinet.jeton,
        json!({}),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    id
}

async fn emettre(banc: &Banc, d: &Decor, id: Uuid, cle: &str) -> (StatusCode, Value) {
    appel(
        &banc.app,
        "POST",
        &format!("/factures/{id}/emettre"),
        &d.cabinet.jeton,
        json!({ "cle_idempotence": cle }),
    )
    .await
}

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
    let recus = pa().recus_de(id);
    assert_eq!(recus.len(), 1, "un dépôt reçu");
    let (cle_recue, depot) = &recus[0];
    assert_eq!(cle_recue, &cle);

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
    assert_eq!(pa().recus_de(id).len(), 1, "aucun nouvel envoi au rejeu");
    assert_eq!(nombre_d_envois(&banc, id).await, 1);
}

#[tokio::test]
async fn un_depot_refuse_par_la_plateforme_n_est_pas_enregistre_et_la_cle_reste_utilisable() {
    let banc = banc().await;
    let d = decor(&banc, 82_000_001).await;
    let id = facture_validee(&banc, &d).await;
    let cle = format!("refus-{id}");
    pa().refus.lock().unwrap().insert(id.to_string());

    let (statut, corps) = emettre(&banc, &d, id, &cle).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "{corps:?}");
    let message = corps["message"].as_str().unwrap_or_default();
    assert!(
        message.contains("La plateforme agréée a refusé le dépôt")
            && message.contains("ne correspond pas à la facture"),
        "message clair attendu : {message}"
    );
    assert_eq!(
        nombre_d_envois(&banc, id).await,
        0,
        "dépôt refusé non enregistré comme réussi"
    );
    assert!(pa().recus_de(id).is_empty());

    // La plateforme accepte ensuite : la même clé aboutit, une seule fois.
    pa().refus.lock().unwrap().remove(&id.to_string());
    let (statut, corps) = emettre(&banc, &d, id, &cle).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    assert_eq!(nombre_d_envois(&banc, id).await, 1);
    assert_eq!(pa().recus_de(id).len(), 1);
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
    let recus = pa().recus_de(id);
    let recu = STANDARD
        .decode(recus[0].1["pdf_facturx_base64"].as_str().unwrap())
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
    let avoir = Uuid::now_v7();
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        &format!("/factures/{origine}/avoir"),
        &d.cabinet.jeton,
        json!({ "id": avoir }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");

    let (statut, corps) = emettre(&banc, &d, avoir, &format!("avoir-{avoir}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let recus = pa().recus_de(avoir);
    assert_eq!(recus.len(), 1);
    let depot = &recus[0].1;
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
