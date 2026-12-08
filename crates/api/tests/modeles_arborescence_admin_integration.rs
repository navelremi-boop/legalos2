//! Admin modèles d'arborescence + application sur classeur vide (Postgres réel).
#![allow(clippy::expect_used, clippy::unwrap_used)]

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use legalos_api::build_app_state;
use legalos_api::build_router;
use legalos_api::config::Config;
use serde_json::{json, Value};
use totp_rs::{Algorithm, Builder, Secret, Totp};
use tower::ServiceExt;
use uuid::Uuid;

#[path = "support/mod.rs"]
mod support;

use support::demo_seed::{DEMO_CABINET_ID, DEMO_EMAIL, DEMO_PASSWORD, DEMO_TOTP_SECRET_BASE32};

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

fn require_database_url() {
    std::env::var("DATABASE_URL")
        .expect("DATABASE_URL requis pour modeles_arborescence_admin_integration");
}

fn uuid_recette(valeur: &str) -> Uuid {
    Uuid::parse_str(valeur).expect("uuid")
}

async fn test_app() -> (axum::Router, sqlx::PgPool) {
    ensure_test_env();
    let mut config = Config::from_env().expect("DATABASE_URL requis");
    config.run_migrations = false;
    let pool = legalos_api::db::connect_pool(&config.database_url)
        .await
        .expect("connexion Postgres");
    legalos_api::db::appliquer_migrations(&pool)
        .await
        .expect("migrations");
    seed_compte_admin(&pool).await;
    let state = build_app_state(&config, pool.clone())
        .await
        .expect("AppState");
    (build_router(state), pool)
}

async fn json_body(response: axum::response::Response) -> Value {
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes();
    serde_json::from_slice(&bytes).expect("json")
}

async fn seed_compte_admin(pool: &sqlx::PgPool) {
    sqlx::query("SELECT pg_advisory_lock(8042007)")
        .execute(pool)
        .await
        .expect("verrou");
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
    .bind(uuid_recette(DEMO_CABINET_ID))
    .execute(pool)
    .await
    .expect("cabinet");
    sqlx::query(
        r#"
        INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif, role)
        VALUES ($1, $2, $3, $4, $5, TRUE, 'administrateur')
        ON CONFLICT (id) DO UPDATE SET
            password_hash = EXCLUDED.password_hash,
            totp_secret_chiffre = EXCLUDED.totp_secret_chiffre,
            role = 'administrateur'
        "#,
    )
    .bind(uuid_recette(support::demo_seed::DEMO_USER_ID))
    .bind(uuid_recette(DEMO_CABINET_ID))
    .bind(DEMO_EMAIL)
    .bind(hash)
    .bind(totp)
    .execute(pool)
    .await
    .expect("utilisateur");
    sqlx::query("SELECT pg_advisory_unlock(8042007)")
        .execute(pool)
        .await
        .expect("deverrouillage");
}

fn demo_totp_code() -> String {
    let secret = Secret::try_from_base32(DEMO_TOTP_SECRET_BASE32).expect("secret");
    let totp: Totp = Builder::new()
        .with_secret(secret.as_bytes().to_vec())
        .with_algorithm(Algorithm::SHA1)
        .with_account_name(DEMO_EMAIL)
        .with_issuer(Some("LEGAL OS"))
        .build()
        .expect("totp");
    totp.generate_current().to_string()
}

async fn access_token(app: &axum::Router, nom_appareil: &str) -> String {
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
                        "nom_appareil": nom_appareil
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

async fn json_auth(
    app: &axum::Router,
    method: &str,
    uri: &str,
    token: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {token}"));
    let request = if let Some(body) = body {
        builder
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    } else {
        builder.body(Body::empty()).unwrap()
    };
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let json = json_body(response).await;
    (status, json)
}

#[tokio::test]
async fn admin_lit_et_modifie_modeles_seed_contentieux_present() {
    ensure_test_env();
    require_database_url();
    let (app, pool) = test_app().await;
    let token = access_token(&app, "admin-modeles-arbo").await;

    let (st, liste) = json_auth(&app, "GET", "/modeles-arborescence", &token, None).await;
    assert_eq!(st, StatusCode::OK, "{liste:?}");
    let arr = liste.as_array().expect("liste");
    assert_eq!(arr.len(), 4, "{liste:?}");
    let contentieux = arr
        .iter()
        .find(|m| m["type_dossier"] == "contentieux")
        .expect("contentieux");
    assert_eq!(contentieux["nom"], "Contentieux");
    let sous = contentieux["sous_chemises"].as_array().expect("sous");
    assert!(sous.iter().any(|s| s["nom"] == "Procédure"), "{sous:?}");
    assert!(
        contentieux["repertoire_pieces_jointes_id"]
            .as_str()
            .is_some(),
        "règle PJ seed"
    );

    let modele_id = contentieux["id"].as_str().expect("id");
    // Répare un éventuel renommage précédent sur le cabinet de démo partagé.
    sqlx::query(
        r#"
        UPDATE modele_sous_chemises
        SET nom = 'Notes internes'
        WHERE cabinet_id = $1
          AND modele_id = $2
          AND nom = 'Notes du dossier'
        "#,
    )
    .bind(uuid_recette(DEMO_CABINET_ID))
    .bind(Uuid::parse_str(modele_id).expect("modele uuid"))
    .execute(&pool)
    .await
    .expect("restaure seed");

    let temporaire = Uuid::now_v7();
    let (st, apres_ajout) = json_auth(
        &app,
        "PATCH",
        &format!("/modeles-arborescence/{modele_id}"),
        &token,
        Some(json!({
            "idempotence_cle": format!("ajout-{temporaire}"),
            "operations": [
                { "action": "ajouter", "id": temporaire, "nom": "Annexes", "ordre": 50 }
            ],
            "repertoire_import_id": temporaire
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{apres_ajout:?}");
    assert_eq!(apres_ajout["repertoire_import_id"], temporaire.to_string());

    let (st, apres_modif) = json_auth(
        &app,
        "PATCH",
        &format!("/modeles-arborescence/{modele_id}"),
        &token,
        Some(json!({
            "idempotence_cle": format!("patch-temp-{temporaire}"),
            "operations": [
                { "action": "renommer", "id": temporaire, "nom": "Annexes classées" },
                { "action": "ordonner", "id": temporaire, "ordre": 60 }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{apres_modif:?}");
    let temp = apres_modif["sous_chemises"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == temporaire.to_string())
        .expect("temporaire");
    assert_eq!(temp["nom"], "Annexes classées");
    assert_eq!(temp["ordre"], 60);

    let (st, rejeu) = json_auth(
        &app,
        "PATCH",
        &format!("/modeles-arborescence/{modele_id}"),
        &token,
        Some(json!({
            "idempotence_cle": format!("patch-temp-{temporaire}"),
            "operations": [
                { "action": "renommer", "id": temporaire, "nom": "Autre nom" }
            ]
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{rejeu:?}");
    let temp_rejeu = rejeu["sous_chemises"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == temporaire.to_string())
        .expect("temporaire rejeu");
    assert_eq!(
        temp_rejeu["nom"], "Annexes classées",
        "rejeu idempotent ne réapplique pas"
    );

    let (st, apres_retrait) = json_auth(
        &app,
        "PATCH",
        &format!("/modeles-arborescence/{modele_id}"),
        &token,
        Some(json!({
            "idempotence_cle": format!("retrait-{temporaire}"),
            "operations": [
                { "action": "retirer", "id": temporaire }
            ],
            "repertoire_import_id": null
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{apres_retrait:?}");
    assert!(apres_retrait["repertoire_import_id"].is_null());
    assert!(!apres_retrait["sous_chemises"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["id"] == temporaire.to_string()));

    let modeles: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM modeles_arborescence WHERE cabinet_id = $1",
    )
    .bind(uuid_recette(DEMO_CABINET_ID))
    .fetch_one(&pool)
    .await
    .expect("count");
    assert_eq!(modeles, 4);
}

#[tokio::test]
async fn appliquer_modele_sur_classeur_vide_ok_refuse_si_non_vide() {
    ensure_test_env();
    require_database_url();
    let (app, _pool) = test_app().await;
    let token = access_token(&app, "appliquer-modele-vide").await;

    // Dossier type « autre » : pas de modèle à la création → classeur vide.
    let dossier_vide = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/dossiers",
        &token,
        Some(json!({
            "id": dossier_vide,
            "idempotence_cle": format!("creer-vide-{dossier_vide}"),
            "nom": "Dossier classeur vide",
            "chemise": "bleu-classeur",
            "juridiction": "TJ Paris",
            "numero_rg": "26/00999",
            "restreint": false,
            "type_dossier": "autre"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Passer en contentieux pour avoir un modèle applicable (sans créer l'arborescence).
    let (st, _) = json_auth(
        &app,
        "PATCH",
        &format!("/dossiers/{dossier_vide}"),
        &token,
        Some(json!({
            "base_revision": 1,
            "idempotence_cle": format!("type-contentieux-{dossier_vide}"),
            "type_dossier": "contentieux"
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, applique) = json_auth(
        &app,
        "POST",
        &format!("/dossiers/{dossier_vide}/appliquer-modele-arborescence"),
        &token,
        Some(json!({
            "idempotence_cle": format!("appliquer-{dossier_vide}")
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{applique:?}");
    assert_eq!(applique["dossier_id"], dossier_vide.to_string());
    assert!(
        applique["repertoires_crees"].as_i64().unwrap_or(0) >= 5,
        "{applique:?}"
    );

    let (st, rejeu) = json_auth(
        &app,
        "POST",
        &format!("/dossiers/{dossier_vide}/appliquer-modele-arborescence"),
        &token,
        Some(json!({
            "idempotence_cle": format!("appliquer-{dossier_vide}")
        })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{rejeu:?}");
    assert_eq!(
        rejeu["repertoires_crees"], applique["repertoires_crees"],
        "rejeu idempotent"
    );

    let (st, refuse) = json_auth(
        &app,
        "POST",
        &format!("/dossiers/{dossier_vide}/appliquer-modele-arborescence"),
        &token,
        Some(json!({
            "idempotence_cle": format!("appliquer-encore-{dossier_vide}")
        })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{refuse:?}");
    let msg = refuse["message"].as_str().unwrap_or("");
    assert!(
        msg.contains("classeur n'est pas vide"),
        "message FR attendu, reçu {refuse:?}"
    );
}
