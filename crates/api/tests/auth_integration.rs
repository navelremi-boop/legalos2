//! Auth + TOTP contre Postgres (migration 004). Nécessite `DATABASE_URL`.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use axum::body::Body;
use axum::http::{Request, StatusCode};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use http_body_util::BodyExt;
use legalos_api::build_app_state;
use legalos_api::build_router;
use legalos_api::config::Config;
use serde_json::json;
use totp_rs::{Algorithm, Builder, Secret, Totp};
use tower::ServiceExt;

#[path = "support/mod.rs"]
mod support;

use support::demo_seed::{DEMO_EMAIL, DEMO_PASSWORD, DEMO_TOTP_SECRET_BASE32};

fn ensure_test_env() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let _ = dotenvy::dotenv();
        // Migration 004 : clé fictive documentée (32 octets).
        std::env::set_var(
            "SECRETS_CHIFFREMENT_KEY",
            "legalos_demo_chiffrement_32oct!!",
        );
        std::env::set_var("LEGALOS_MODE", "development");
    });
}

fn require_database_url() {
    std::env::var("DATABASE_URL")
        .expect("DATABASE_URL requis pour auth_integration (Postgres réel, ex. instance S1)");
}

async fn test_app() -> axum::Router {
    ensure_test_env();
    let mut config = Config::from_env().expect("DATABASE_URL requis");
    // Migrations appliquées par l'API (compose) ; évite les conflits de checksum sqlx en dev parallèle.
    config.run_migrations = false;
    let pool = legalos_api::db::connect_pool(&config.database_url)
        .await
        .expect("connexion Postgres");
    legalos_api::db::appliquer_migrations(&pool)
        .await
        .expect("migrations");
    seed_compte_recette(&pool).await;
    let state = build_app_state(&config, pool).await.expect("AppState");
    build_router(state)
}

async fn json_body(response: axum::response::Response) -> serde_json::Value {
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes();
    serde_json::from_slice(&bytes).expect("json")
}

async fn seed_compte_recette(pool: &sqlx::PgPool) {
    // Les deux tests partagent la même ligne : sans verrou, les INSERT concurrents
    // violent utilisateurs_cabinet_email_unique avant que ON CONFLICT (id) ne s'applique.
    sqlx::query("SELECT pg_advisory_lock(8042003)")
        .execute(pool)
        .await
        .expect("verrou recette");
    let seeded = seed_compte_recette_locked(pool).await;
    sqlx::query("SELECT pg_advisory_unlock(8042003)")
        .execute(pool)
        .await
        .expect("deverrouillage recette");
    seeded.expect("compte recette");
}

async fn seed_compte_recette_locked(pool: &sqlx::PgPool) -> Result<(), sqlx::Error> {
    let hash = legalos_api::auth::password::hash_password(DEMO_PASSWORD).expect("hash");
    let totp = legalos_api::auth::totp::chiffrer_secret_totp(
        DEMO_TOTP_SECRET_BASE32.as_bytes(),
        b"legalos_demo_chiffrement_32oct!!",
    )
    .expect("totp");
    sqlx::query(
        r#"
        INSERT INTO cabinets (id, slug, nom, totp_obligatoire)
        VALUES ($1, 'demo-fictif', 'Cabinet fictif LEGAL OS', TRUE)
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(uuid_recette(support::demo_seed::DEMO_CABINET_ID))
    .execute(pool)
    .await?;
    sqlx::query(
        r#"
        INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif)
        VALUES ($1, $2, $3, $4, $5, TRUE)
        ON CONFLICT (id) DO UPDATE SET
            password_hash = EXCLUDED.password_hash,
            totp_secret_chiffre = EXCLUDED.totp_secret_chiffre
        "#,
    )
    .bind(uuid_recette(support::demo_seed::DEMO_USER_ID))
    .bind(uuid_recette(support::demo_seed::DEMO_CABINET_ID))
    .bind(DEMO_EMAIL)
    .bind(hash)
    .bind(totp)
    .execute(pool)
    .await?;
    Ok(())
}

fn uuid_recette(valeur: &str) -> uuid::Uuid {
    uuid::Uuid::parse_str(valeur).expect("uuid recette")
}

fn demo_totp_code() -> String {
    let secret = Secret::try_from_base32(DEMO_TOTP_SECRET_BASE32).expect("secret demo");
    let totp: Totp = Builder::new()
        .with_secret(secret.as_bytes().to_vec())
        .with_algorithm(Algorithm::SHA1)
        .with_account_name(DEMO_EMAIL)
        .with_issuer(Some("LEGAL OS"))
        .build()
        .expect("totp demo");
    totp.generate_current().to_string()
}

#[tokio::test]
async fn auth_connexion_echoue_mot_de_passe_invalide() {
    ensure_test_env();
    require_database_url();
    let app = test_app().await;
    let response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/connexion")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "email": DEMO_EMAIL,
                        "password": "mot-de-passe-faux",
                        "nom_appareil": "test-integration"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn auth_flow_totp_et_jwks() {
    ensure_test_env();
    require_database_url();
    let app = test_app().await;

    let connexion = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/connexion")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "email": DEMO_EMAIL,
                        "password": DEMO_PASSWORD,
                        "nom_appareil": "test-integration-recette"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(connexion.status(), StatusCode::OK);
    let connexion_json = json_body(connexion).await;
    assert_eq!(connexion_json["totp_requis"], true);
    assert!(connexion_json["session_token"].as_str().is_some());
    assert!(connexion_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .is_none());
    assert!(
        connexion_json.get("refresh_token").is_none(),
        "aucun jeton durable avant la vérification du code"
    );

    let session_token = connexion_json["session_token"]
        .as_str()
        .expect("session_token")
        .to_string();

    let verify = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/totp/verifier")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "session_token": session_token,
                        "code_totp": demo_totp_code()
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(verify.status(), StatusCode::OK);
    let verify_json = json_body(verify).await;
    assert!(verify_json["access_token"]
        .as_str()
        .is_some_and(|s| !s.is_empty()));
    assert!(verify_json["refresh_token"]
        .as_str()
        .is_some_and(|s| !s.is_empty()));

    let jwks = app
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/auth/jwks")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(jwks.status(), StatusCode::OK);
    let jwks_json = json_body(jwks).await;
    let keys = jwks_json["keys"].as_array().expect("keys");
    assert!(!keys.is_empty());
    assert_eq!(keys[0]["alg"], "RS256");

    let pool = sqlx::PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
        .await
        .expect("postgres");
    let marque: (String,) =
        sqlx::query_as("SELECT chiffrement_disque FROM postes WHERE nom_appareil = $1")
            .bind("test-integration-recette")
            .fetch_one(&pool)
            .await
            .expect("poste inscrit");
    assert_eq!(marque.0, "non_confirme");
}

#[tokio::test]
async fn auth_rafraichir_emet_un_acces_et_refuse_un_poste_revoque() {
    ensure_test_env();
    require_database_url();
    let app = test_app().await;
    let appareil = format!("test-rafraichir-{}", uuid::Uuid::now_v7());

    let connexion = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/connexion")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "email": DEMO_EMAIL,
                        "password": DEMO_PASSWORD,
                        "nom_appareil": appareil
                    })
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

    let verify = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/totp/verifier")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "session_token": session, "code_totp": demo_totp_code() }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(verify.status(), StatusCode::OK);
    let jetons = json_body(verify).await;
    let access = jetons["access_token"].as_str().expect("access").to_string();
    let refresh = jetons["refresh_token"]
        .as_str()
        .expect("refresh")
        .to_string();

    let refuse_acces = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/rafraichir")
                .header("content-type", "application/json")
                .body(Body::from(json!({ "refresh_token": access }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(refuse_acces.status(), StatusCode::UNAUTHORIZED);

    let neuf = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/rafraichir")
                .header("content-type", "application/json")
                .body(Body::from(json!({ "refresh_token": refresh }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(neuf.status(), StatusCode::OK);
    let nouvel_acces = json_body(neuf).await["access_token"]
        .as_str()
        .expect("nouvel accès")
        .to_string();
    assert!(!nouvel_acces.is_empty());

    let cabinet = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/cabinets/me")
                .header("authorization", format!("Bearer {nouvel_acces}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cabinet.status(), StatusCode::OK);

    let config = Config::from_env().expect("config");
    let pool = legalos_api::db::connect_pool(&config.database_url)
        .await
        .expect("pool");
    sqlx::query("UPDATE postes SET revoque_le = NOW() WHERE nom_appareil = $1")
        .bind(&appareil)
        .execute(&pool)
        .await
        .expect("révocation");

    let refuse_poste = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/rafraichir")
                .header("content-type", "application/json")
                .body(Body::from(json!({ "refresh_token": refresh }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(refuse_poste.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn auth_code_secours_usage_unique_et_regeneration() {
    ensure_test_env();
    require_database_url();
    let app = test_app().await;

    let access = jeton_apres_totp(app.clone()).await;
    let premiers = demander_codes(&app, &access).await;
    assert_eq!(premiers.len(), 10);

    let session = session_connexion(app.clone()).await;
    let accepte = app
        .clone()
        .oneshot(requete_secours(&session, &premiers[0]))
        .await
        .unwrap();
    assert_eq!(accepte.status(), StatusCode::OK);

    let session_rejeu = session_connexion(app.clone()).await;
    let rejeu = app
        .clone()
        .oneshot(requete_secours(&session_rejeu, &premiers[0]))
        .await
        .unwrap();
    assert_eq!(rejeu.status(), StatusCode::UNAUTHORIZED);

    let suivants = demander_codes(&app, &access).await;
    assert_eq!(suivants.len(), 10);
    assert!(!suivants.contains(&premiers[1]));

    let session_ancien = session_connexion(app.clone()).await;
    let ancien = app
        .clone()
        .oneshot(requete_secours(&session_ancien, &premiers[1]))
        .await
        .unwrap();
    assert_eq!(ancien.status(), StatusCode::UNAUTHORIZED);

    let session_nouveau = session_connexion(app.clone()).await;
    let nouveau = app
        .oneshot(requete_secours(&session_nouveau, &suivants[0]))
        .await
        .unwrap();
    assert_eq!(nouveau.status(), StatusCode::OK);

    let pool = sqlx::PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
        .await
        .expect("postgres");
    let empreintes: Vec<(String,)> =
        sqlx::query_as("SELECT empreinte FROM codes_secours WHERE utilisateur_id = $1")
            .bind(uuid_recette(support::demo_seed::DEMO_USER_ID))
            .fetch_all(&pool)
            .await
            .expect("empreintes");
    assert_eq!(empreintes.len(), 10);
    for code in &suivants {
        let clair = code.replace('-', "");
        assert!(empreintes.iter().all(|ligne| !ligne.0.contains(&clair)));
    }
}

async fn jeton_apres_totp(app: axum::Router) -> String {
    let session = session_connexion(app.clone()).await;
    let verify = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/totp/verifier")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "session_token": session,
                        "code_totp": demo_totp_code()
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(verify.status(), StatusCode::OK);
    json_body(verify).await["access_token"]
        .as_str()
        .expect("access")
        .to_string()
}

async fn session_connexion(app: axum::Router) -> String {
    let connexion = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/connexion")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "email": DEMO_EMAIL,
                        "password": DEMO_PASSWORD,
                        "nom_appareil": "test-codes-secours"
                    })
                    .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(connexion.status(), StatusCode::OK);
    json_body(connexion).await["session_token"]
        .as_str()
        .expect("session")
        .to_string()
}

async fn demander_codes(app: &axum::Router, access: &str) -> Vec<String> {
    let reponse = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/codes-secours")
                .header("authorization", format!("Bearer {access}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "mot_de_passe": DEMO_PASSWORD, "code_totp": demo_totp_code() })
                        .to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(reponse.status(), StatusCode::OK);
    json_body(reponse)
        .await
        .get("codes")
        .and_then(|valeur| valeur.as_array())
        .expect("codes")
        .iter()
        .map(|code| code.as_str().expect("code").to_string())
        .collect()
}

fn requete_secours(session: &str, code: &str) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri("/auth/totp/secours")
        .header("content-type", "application/json")
        .body(Body::from(
            json!({ "session_token": session, "code": code }).to_string(),
        ))
        .unwrap()
}

#[tokio::test]
async fn auth_connexion_sans_second_facteur_delivre_un_jeton_durable_lie_au_poste() {
    ensure_test_env();
    require_database_url();
    let app = test_app().await;
    let config = Config::from_env().expect("config");
    let pool = legalos_api::db::connect_pool(&config.database_url)
        .await
        .expect("pool");
    let compte = seed_compte_sans_secret(&pool, false, None).await;
    let appareil = format!("test-sans-2fa-{}", uuid::Uuid::now_v7());

    let connexion = poster(
        &app,
        "/auth/connexion",
        json!({ "email": compte.email, "password": DEMO_PASSWORD, "nom_appareil": appareil }),
    )
    .await;
    assert_eq!(connexion.status(), StatusCode::OK);
    let corps = json_body(connexion).await;
    assert_eq!(corps["totp_requis"], false);
    assert!(corps.get("session_token").is_none());
    assert!(corps["access_token"]
        .as_str()
        .is_some_and(|s| !s.is_empty()));
    let refresh = corps["refresh_token"]
        .as_str()
        .expect("refresh sans second facteur")
        .to_string();

    let postes: Vec<(uuid::Uuid, uuid::Uuid, uuid::Uuid, String)> = sqlx::query_as(
        "SELECT id, cabinet_id, utilisateur_id, chiffrement_disque FROM postes WHERE nom_appareil = $1",
    )
    .bind(&appareil)
    .fetch_all(&pool)
    .await
    .expect("postes");
    assert_eq!(postes.len(), 1, "un seul poste enregistré");
    let (poste_id, cabinet_id, utilisateur_id, chiffrement) = &postes[0];
    assert_eq!(*cabinet_id, compte.cabinet_id);
    assert_eq!(*utilisateur_id, compte.utilisateur_id);
    assert_eq!(chiffrement, "non_confirme");

    let contenu = claims(&refresh);
    assert_eq!(contenu["typ"], "refresh");
    assert_eq!(contenu["sub"], compte.utilisateur_id.to_string());
    assert_eq!(contenu["cabinet_id"], compte.cabinet_id.to_string());
    assert_eq!(contenu["poste_id"], poste_id.to_string());
    assert_eq!(duree(&contenu), config.refresh_token_ttl_secs);

    // Même durée que le jeton délivré après la vérification du code.
    let session = session_connexion(app.clone()).await;
    let verifie = poster(
        &app,
        "/auth/totp/verifier",
        json!({ "session_token": session, "code_totp": demo_totp_code() }),
    )
    .await;
    assert_eq!(verifie.status(), StatusCode::OK);
    let apres_code = json_body(verifie).await["refresh_token"]
        .as_str()
        .map(claims)
        .expect("refresh après code");
    assert_eq!(duree(&contenu), duree(&apres_code));

    let neuf = poster(
        &app,
        "/auth/rafraichir",
        json!({ "refresh_token": refresh }),
    )
    .await;
    assert_eq!(neuf.status(), StatusCode::OK);
    let acces = json_body(neuf).await["access_token"]
        .as_str()
        .expect("nouvel accès")
        .to_string();
    let cabinet = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/cabinets/me")
                .header("authorization", format!("Bearer {acces}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(cabinet.status(), StatusCode::OK);

    sqlx::query("UPDATE postes SET revoque_le = NOW() WHERE id = $1")
        .bind(poste_id)
        .execute(&pool)
        .await
        .expect("révocation");
    let refuse = poster(
        &app,
        "/auth/rafraichir",
        json!({ "refresh_token": refresh }),
    )
    .await;
    assert_eq!(refuse.status(), StatusCode::UNAUTHORIZED);

    // Le poste révoqué n'obtient pas non plus un nouveau jeton par la connexion.
    let reconnexion = poster(
        &app,
        "/auth/connexion",
        json!({ "email": compte.email, "password": DEMO_PASSWORD, "nom_appareil": appareil }),
    )
    .await;
    assert_eq!(reconnexion.status(), StatusCode::UNAUTHORIZED);
    assert!(json_body(reconnexion).await.get("refresh_token").is_none());
}

#[tokio::test]
async fn auth_connexion_second_facteur_requis_ne_delivre_aucun_jeton_durable() {
    ensure_test_env();
    require_database_url();
    let app = test_app().await;

    let connexion = poster(
        &app,
        "/auth/connexion",
        json!({ "email": DEMO_EMAIL, "password": DEMO_PASSWORD, "nom_appareil": "test-2fa-requis" }),
    )
    .await;
    assert_eq!(connexion.status(), StatusCode::OK);
    let corps = json_body(connexion).await;
    assert_eq!(corps["totp_requis"], true);
    let champs = corps.as_object().expect("objet");
    assert!(!champs.contains_key("refresh_token"));
    assert!(!champs.contains_key("access_token"));

    // Le jeton provisoire ne vaut pas jeton de rafraîchissement.
    let session = corps["session_token"].as_str().expect("session");
    let refuse = poster(
        &app,
        "/auth/rafraichir",
        json!({ "refresh_token": session }),
    )
    .await;
    assert_eq!(refuse.status(), StatusCode::UNAUTHORIZED);

    let faux_code = poster(
        &app,
        "/auth/totp/verifier",
        json!({ "session_token": session, "code_totp": "abcdef" }),
    )
    .await;
    assert_eq!(faux_code.status(), StatusCode::UNAUTHORIZED);
    assert!(json_body(faux_code).await.get("refresh_token").is_none());
}

/// Le cabinet exige le second facteur, le compte n'a pas de secret (reprise, import, écriture en SQL).
#[tokio::test]
async fn auth_connexion_second_facteur_exige_sans_secret_ne_delivre_aucun_jeton_durable() {
    ensure_test_env();
    require_database_url();
    let app = test_app().await;
    let config = Config::from_env().expect("config");
    let pool = legalos_api::db::connect_pool(&config.database_url)
        .await
        .expect("pool");
    for secret in [None, Some("")] {
        let compte = seed_compte_sans_secret(&pool, true, secret).await;
        let connexion = poster(
            &app,
            "/auth/connexion",
            json!({ "email": compte.email, "password": DEMO_PASSWORD, "nom_appareil": "test-2fa-sans-secret" }),
        )
        .await;
        assert_eq!(connexion.status(), StatusCode::OK);
        let corps = json_body(connexion).await;
        assert_eq!(corps["totp_requis"], false);
        assert!(corps.get("refresh_token").is_none(), "secret {secret:?}");
        let acces = corps["access_token"].as_str().map(claims).expect("accès");
        assert_eq!(acces["sub"], compte.utilisateur_id.to_string());
        assert_eq!(duree(&acces), config.access_token_ttl_secs);
    }
}

struct CompteFictif {
    cabinet_id: uuid::Uuid,
    utilisateur_id: uuid::Uuid,
    email: String,
}

/// Cabinet fictif, qui exige ou non la double authentification, et son utilisateur sans secret TOTP (`NULL` ou vide).
async fn seed_compte_sans_secret(
    pool: &sqlx::PgPool,
    totp_obligatoire: bool,
    secret: Option<&str>,
) -> CompteFictif {
    let compte = CompteFictif {
        cabinet_id: uuid::Uuid::now_v7(),
        utilisateur_id: uuid::Uuid::now_v7(),
        email: format!("sans-2fa-{}@cabinet-fictif.example", uuid::Uuid::now_v7()),
    };
    sqlx::query(
        "INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, 'Cabinet fictif sans secret 2FA', $3)",
    )
    .bind(compte.cabinet_id)
    .bind(format!("sans-2fa-{}", compte.cabinet_id))
    .bind(totp_obligatoire)
    .execute(pool)
    .await
    .expect("cabinet sans 2FA");
    sqlx::query(
        "INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif) VALUES ($1, $2, $3, $4, $5, TRUE)",
    )
    .bind(compte.utilisateur_id)
    .bind(compte.cabinet_id)
    .bind(&compte.email)
    .bind(legalos_api::auth::password::hash_password(DEMO_PASSWORD).expect("hash"))
    .bind(secret)
    .execute(pool)
    .await
    .expect("utilisateur sans 2FA");
    compte
}

async fn poster(
    app: &axum::Router,
    uri: &str,
    corps: serde_json::Value,
) -> axum::response::Response {
    app.clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(uri)
                .header("content-type", "application/json")
                .body(Body::from(corps.to_string()))
                .unwrap(),
        )
        .await
        .unwrap()
}

/// Contenu d'un jeton, sans vérifier la signature : elle l'est par `/auth/rafraichir`.
fn claims(jeton: &str) -> serde_json::Value {
    let partie = jeton.split('.').nth(1).expect("contenu du jeton");
    let octets = URL_SAFE_NO_PAD.decode(partie).expect("base64");
    serde_json::from_slice(&octets).expect("contenu JSON")
}

fn duree(contenu: &serde_json::Value) -> u64 {
    contenu["exp"].as_u64().expect("exp") - contenu["iat"].as_u64().expect("iat")
}
