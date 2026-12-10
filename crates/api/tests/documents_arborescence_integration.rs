//! Arborescence documents + extraction texte + divergence (Postgres réel).
#![allow(clippy::expect_used, clippy::unwrap_used)]

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use legalos_api::build_app_state;
use legalos_api::build_router;
use legalos_api::config::Config;
use legalos_api::texte_document::extraire_texte;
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
        .expect("DATABASE_URL requis pour documents_arborescence_integration (Postgres réel)");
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
    seed_compte_recette(&pool).await;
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

async fn seed_compte_recette(pool: &sqlx::PgPool) {
    sqlx::query("SELECT pg_advisory_lock(8042006)")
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
        INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif)
        VALUES ($1, $2, $3, $4, $5, TRUE)
        ON CONFLICT (id) DO UPDATE SET
            password_hash = EXCLUDED.password_hash,
            totp_secret_chiffre = EXCLUDED.totp_secret_chiffre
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
    sqlx::query("SELECT pg_advisory_unlock(8042006)")
        .execute(pool)
        .await
        .expect("deverrouillage");
}

fn uuid_recette(valeur: &str) -> Uuid {
    Uuid::parse_str(valeur).expect("uuid")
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
    body: Value,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(uri)
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let json = json_body(response).await;
    (status, json)
}

/// Minimal docx (zip) contenant `Piece fictive dossier` dans word/document.xml.
fn fixture_docx() -> Vec<u8> {
    std::fs::read(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/recette/fixtures/piece-fictive.docx"),
    )
    .expect("fixture docx")
}

fn fixture_pdf_sans_texte() -> Vec<u8> {
    std::fs::read(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/recette/fixtures/sans-texte.pdf"),
    )
    .expect("fixture pdf")
}

#[tokio::test]
async fn arborescence_enfant_et_refus_cycle() {
    ensure_test_env();
    require_database_url();
    let (app, _pool) = test_app().await;
    let token = access_token(&app, "docs-arbo-poste").await;
    let dossier_id = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/dossiers",
        &token,
        json!({
            "id": dossier_id,
            "idempotence_cle": format!("creer-d-{dossier_id}"),
            "nom": "Dossier arborescence",
            "chemise": "kraft",
            "juridiction": "TJ Lyon",
            "numero_rg": "26/00901",
            "restreint": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let racine_id = Uuid::now_v7();
    let (st, racine) = json_auth(
        &app,
        "POST",
        "/repertoires",
        &token,
        json!({
            "id": racine_id,
            "dossier_id": dossier_id,
            "parent_id": null,
            "nom": "Pieces",
            "idempotence_cle": format!("rep-{racine_id}")
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{racine:?}");
    assert_eq!(racine["revision"], 1);

    let enfant_id = Uuid::now_v7();
    let (st, enfant) = json_auth(
        &app,
        "POST",
        "/repertoires",
        &token,
        json!({
            "id": enfant_id,
            "dossier_id": dossier_id,
            "parent_id": racine_id,
            "nom": "Courriers",
            "idempotence_cle": format!("rep-{enfant_id}")
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{enfant:?}");
    assert_eq!(enfant["parent_id"], json!(racine_id));

    // Cycle : parent de la racine = enfant.
    let (st, refus) = json_auth(
        &app,
        "PATCH",
        &format!("/repertoires/{racine_id}"),
        &token,
        json!({
            "base_revision": 1,
            "idempotence_cle": format!("cycle-{racine_id}"),
            "parent_id": enfant_id
        }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{refus:?}");
    let message = refus["message"].as_str().unwrap_or("");
    assert!(
        message.contains("descendance"),
        "message FR attendu, reçu {message:?}"
    );
}

#[tokio::test]
async fn cycle_profond_refuse_et_delete_physique_refuse() {
    ensure_test_env();
    require_database_url();
    let (app, pool) = test_app().await;
    let token = access_token(&app, "docs-classeur-garde").await;
    let dossier_id = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/dossiers",
        &token,
        json!({
            "id": dossier_id,
            "idempotence_cle": format!("creer-d-{dossier_id}"),
            "nom": "Dossier classeur garde-fous",
            "chemise": "kraft",
            "juridiction": "TJ Lyon",
            "numero_rg": "26/00911",
            "restreint": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let a_id = Uuid::now_v7();
    let b_id = Uuid::now_v7();
    let c_id = Uuid::now_v7();
    for (id, parent, nom, ordre_attendu) in [
        (a_id, Value::Null, "A", 0),
        (b_id, json!(a_id), "B", 0),
        (c_id, json!(b_id), "C", 0),
    ] {
        let (st, corps) = json_auth(
            &app,
            "POST",
            "/repertoires",
            &token,
            json!({
                "id": id,
                "dossier_id": dossier_id,
                "parent_id": parent,
                "nom": nom,
                "idempotence_cle": format!("rep-{id}")
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "{corps:?}");
        assert_eq!(corps["ordre"], ordre_attendu, "{corps:?}");
    }

    // A → B → C : déplacer A sous C = cycle profond.
    let (st, refus) = json_auth(
        &app,
        "PATCH",
        &format!("/repertoires/{a_id}"),
        &token,
        json!({
            "base_revision": 1,
            "idempotence_cle": format!("cycle-profond-{a_id}"),
            "parent_id": c_id
        }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{refus:?}");
    let message = refus["message"].as_str().unwrap_or("");
    assert!(
        message.contains("descendance"),
        "message FR attendu, reçu {message:?}"
    );

    // Doublon de nom (casse) dans la même sous-chemise.
    let doublon_id = Uuid::now_v7();
    let (st, doublon) = json_auth(
        &app,
        "POST",
        "/repertoires",
        &token,
        json!({
            "id": doublon_id,
            "dossier_id": dossier_id,
            "parent_id": a_id,
            "nom": "b",
            "idempotence_cle": format!("rep-doublon-{doublon_id}")
        }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{doublon:?}");
    assert!(
        doublon["message"]
            .as_str()
            .unwrap_or("")
            .contains("déjà pris"),
        "{doublon:?}"
    );

    // Caractère interdit.
    let interdit_id = Uuid::now_v7();
    let (st, interdit) = json_auth(
        &app,
        "POST",
        "/repertoires",
        &token,
        json!({
            "id": interdit_id,
            "dossier_id": dossier_id,
            "parent_id": null,
            "nom": "mauvais:nom",
            "idempotence_cle": format!("rep-interdit-{interdit_id}")
        }),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "{interdit:?}");
    assert!(
        interdit["message"]
            .as_str()
            .unwrap_or("")
            .contains(r#"\ / : * ? " < > |"#),
        "{interdit:?}"
    );

    // DELETE physique refusé en base (répertoires, documents, versions).
    let document_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO documents (id, cabinet_id, dossier_id, nom, visibilite, dossier_texte, revision)
        SELECT $1, $2, dossiers.id, 'note-fictive.docx', dossiers.visibilite, dossiers.id::text, 1
        FROM dossiers WHERE dossiers.id = $3
        "#,
    )
    .bind(document_id)
    .bind(uuid_recette(DEMO_CABINET_ID))
    .bind(dossier_id)
    .execute(&pool)
    .await
    .expect("document");
    let version_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO document_versions (
            id, document_id, numero, empreinte, taille, auteur_id, cle_objet,
            cabinet_id, dossier_id, visibilite, dossier_texte, texte, parent_numero
        )
        SELECT $1, $2, 1, 'emp', 1, $3, 'documents/' || $2::text || '/v1',
               cabinet_id, dossier_id, visibilite, dossier_texte, '', NULL
        FROM documents WHERE id = $2
        "#,
    )
    .bind(version_id)
    .bind(document_id)
    .bind(uuid_recette(support::demo_seed::DEMO_USER_ID))
    .execute(&pool)
    .await
    .expect("version");

    for (sql, id, motif) in [
        ("DELETE FROM repertoires WHERE id = $1", c_id, "répertoires"),
        (
            "DELETE FROM document_versions WHERE id = $1",
            version_id,
            "versions de document",
        ),
        (
            "DELETE FROM documents WHERE id = $1",
            document_id,
            "documents",
        ),
    ] {
        let err = sqlx::query(sql)
            .bind(id)
            .execute(&pool)
            .await
            .expect_err(motif);
        let texte = err.to_string();
        assert!(
            texte.contains("suppression physique interdite"),
            "{motif}: {texte}"
        );
    }

    // Déclencheur SQL : cycle profond même hors API.
    let err = sqlx::query("UPDATE repertoires SET parent_id = $1 WHERE id = $2")
        .bind(c_id)
        .bind(a_id)
        .execute(&pool)
        .await
        .expect_err("cycle SQL");
    assert!(
        err.to_string().contains("descendance"),
        "déclencheur SQL: {err}"
    );

    let corps: String = sqlx::query_scalar(
        "SELECT prosrc FROM pg_proc WHERE proname = 'repertoires_parent_meme_dossier'",
    )
    .fetch_one(&pool)
    .await
    .expect("corps fonction cycle");
    assert!(
        corps.contains("1000") && corps.contains("profondeur"),
        "garde de profondeur 087 absente"
    );
}

#[tokio::test]
async fn divergence_deux_versions_meme_base() {
    ensure_test_env();
    require_database_url();
    let (app, pool) = test_app().await;
    let token = access_token(&app, "docs-div-poste").await;
    let dossier_id = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/dossiers",
        &token,
        json!({
            "id": dossier_id,
            "idempotence_cle": format!("creer-d-{dossier_id}"),
            "nom": "Dossier divergence",
            "chemise": "bleu-classeur",
            "juridiction": "TJ Paris",
            "numero_rg": "26/00902",
            "restreint": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let document_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO documents (id, cabinet_id, dossier_id, nom, visibilite, dossier_texte, revision)
        SELECT $1, $2, dossiers.id, 'note.docx', dossiers.visibilite, dossiers.id::text, 1
        FROM dossiers WHERE dossiers.id = $3
        "#,
    )
    .bind(document_id)
    .bind(uuid_recette(DEMO_CABINET_ID))
    .bind(dossier_id)
    .execute(&pool)
    .await
    .expect("document");

    let auteur = uuid_recette(support::demo_seed::DEMO_USER_ID);
    // Version 1 scellée (base).
    sqlx::query(
        r#"
        INSERT INTO document_versions (
            id, document_id, numero, empreinte, taille, auteur_id, cle_objet,
            cabinet_id, dossier_id, visibilite, dossier_texte, texte, parent_numero
        )
        SELECT $1, $2, 1, 'a', 1, $3, 'documents/' || $2::text || '/v1',
               cabinet_id, dossier_id, visibilite, dossier_texte, '', NULL
        FROM documents WHERE id = $2
        "#,
    )
    .bind(Uuid::now_v7())
    .bind(document_id)
    .bind(auteur)
    .execute(&pool)
    .await
    .expect("v1");

    // Deux versions issues de la même base (parent_numero = 1), conservées.
    for numero in [2_i32, 3_i32] {
        sqlx::query(
            r#"
            INSERT INTO document_versions (
                id, document_id, numero, empreinte, taille, auteur_id, cle_objet,
                cabinet_id, dossier_id, visibilite, dossier_texte, texte, parent_numero
            )
            SELECT $1, $2, $3, $4, 1, $5, 'documents/' || $2::text || '/v' || $3::text,
                   cabinet_id, dossier_id, visibilite, dossier_texte, 'extrait', 1
            FROM documents WHERE id = $2
            "#,
        )
        .bind(Uuid::now_v7())
        .bind(document_id)
        .bind(numero)
        .bind(format!("emp-{numero}"))
        .bind(auteur)
        .execute(&pool)
        .await
        .expect("branche");
    }

    let parents: Vec<(i32, Option<i32>)> = sqlx::query_as(
        "SELECT numero, parent_numero FROM document_versions WHERE document_id = $1 ORDER BY numero",
    )
    .bind(document_id)
    .fetch_all(&pool)
    .await
    .expect("lecture");
    assert_eq!(parents.len(), 3);
    assert_eq!(parents[1].1, Some(1));
    assert_eq!(parents[2].1, Some(1));

    let meme_parent: i64 = sqlx::query_scalar(
        r#"
        SELECT COUNT(*) FROM document_versions
        WHERE document_id = $1 AND parent_numero = 1
        "#,
    )
    .bind(document_id)
    .fetch_one(&pool)
    .await
    .expect("count");
    assert_eq!(meme_parent, 2);
}

#[test]
fn extraction_texte_docx_et_pdf() {
    let docx = fixture_docx();
    let texte = extraire_texte("piece-fictive.docx", &docx);
    assert!(
        texte.contains("Piece fictive dossier"),
        "texte docx attendu, reçu {texte:?}"
    );

    let pdf = fixture_pdf_sans_texte();
    let vide = extraire_texte("sans-texte.pdf", &pdf);
    assert_eq!(vide, "", "pdf sans couche texte → chaîne vide");
}

#[tokio::test]
async fn corbeille_repertoire_propage_puis_restaure() {
    ensure_test_env();
    require_database_url();
    let (app, pool) = test_app().await;
    let token = access_token(&app, "docs-corbeille-rep").await;
    let dossier_id = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/dossiers",
        &token,
        json!({
            "id": dossier_id,
            "idempotence_cle": format!("creer-d-{dossier_id}"),
            "nom": "Dossier corbeille répertoire",
            "chemise": "kraft",
            "juridiction": "TJ Lyon",
            "numero_rg": "26/00921",
            "restreint": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let parent_id = Uuid::now_v7();
    let enfant_id = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/repertoires",
        &token,
        json!({
            "id": parent_id,
            "dossier_id": dossier_id,
            "parent_id": null,
            "nom": "Pieces",
            "idempotence_cle": format!("rep-{parent_id}")
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = json_auth(
        &app,
        "POST",
        "/repertoires",
        &token,
        json!({
            "id": enfant_id,
            "dossier_id": dossier_id,
            "parent_id": parent_id,
            "nom": "Courriers",
            "idempotence_cle": format!("rep-{enfant_id}")
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let document_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO documents (id, cabinet_id, dossier_id, repertoire_id, nom, visibilite, dossier_texte, revision)
        SELECT $1, $2, dossiers.id, $3, 'note-fictive.docx', dossiers.visibilite, dossiers.id::text, 1
        FROM dossiers WHERE dossiers.id = $4
        "#,
    )
    .bind(document_id)
    .bind(uuid_recette(DEMO_CABINET_ID))
    .bind(enfant_id)
    .bind(dossier_id)
    .execute(&pool)
    .await
    .expect("document");

    let (st, corps) = json_auth(
        &app,
        "POST",
        &format!("/repertoires/{parent_id}/corbeille"),
        &token,
        json!({ "idempotence_cle": format!("corb-{parent_id}") }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{corps:?}");

    let vivants: i64 = sqlx::query_scalar(
        r#"
        SELECT COUNT(*)::bigint FROM repertoires
        WHERE dossier_id = $1 AND id IN ($2, $3) AND supprime_le IS NULL
        "#,
    )
    .bind(dossier_id)
    .bind(parent_id)
    .bind(enfant_id)
    .fetch_one(&pool)
    .await
    .expect("vivants");
    assert_eq!(vivants, 0, "répertoires absents du vivant");

    let doc_corb: bool =
        sqlx::query_scalar("SELECT (supprime_le IS NOT NULL) FROM documents WHERE id = $1")
            .bind(document_id)
            .fetch_one(&pool)
            .await
            .expect("doc");
    assert!(doc_corb, "document suit la sous-chemise");

    let parent_avant: Option<Uuid> =
        sqlx::query_scalar("SELECT parent_avant FROM repertoires WHERE id = $1")
            .bind(parent_id)
            .fetch_one(&pool)
            .await
            .expect("parent_avant");
    assert_eq!(parent_avant, None);

    let enfant_parent: Option<Uuid> =
        sqlx::query_scalar("SELECT parent_id FROM repertoires WHERE id = $1")
            .bind(enfant_id)
            .fetch_one(&pool)
            .await
            .expect("parent_id enfant");
    assert_eq!(enfant_parent, Some(parent_id), "parent_id enfant conservé");

    // Idempotence : second appel OK.
    let (st, _) = json_auth(
        &app,
        "POST",
        &format!("/repertoires/{parent_id}/corbeille"),
        &token,
        json!({ "idempotence_cle": format!("corb-{parent_id}") }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    // Conflit de nom à la restauration : une autre « Pieces » créée entre-temps.
    let doublon_id = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/repertoires",
        &token,
        json!({
            "id": doublon_id,
            "dossier_id": dossier_id,
            "parent_id": null,
            "nom": "Pieces",
            "idempotence_cle": format!("rep-{doublon_id}")
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, rest) = json_auth(
        &app,
        "POST",
        &format!("/repertoires/{parent_id}/restaurer"),
        &token,
        json!({ "idempotence_cle": format!("rest-{parent_id}") }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{rest:?}");
    assert_eq!(rest["nom"], "Pieces (2)");

    let restaurés: i64 = sqlx::query_scalar(
        r#"
        SELECT COUNT(*)::bigint FROM repertoires
        WHERE id IN ($1, $2) AND supprime_le IS NULL
        "#,
    )
    .bind(parent_id)
    .bind(enfant_id)
    .fetch_one(&pool)
    .await
    .expect("restaurés");
    assert_eq!(restaurés, 2);
    let doc_ok: bool =
        sqlx::query_scalar("SELECT (supprime_le IS NULL) FROM documents WHERE id = $1")
            .bind(document_id)
            .fetch_one(&pool)
            .await
            .expect("doc restauré");
    assert!(doc_ok);

    let err = sqlx::query("DELETE FROM repertoires WHERE id = $1")
        .bind(parent_id)
        .execute(&pool)
        .await
        .expect_err("delete physique");
    assert!(
        err.to_string().contains("suppression physique interdite"),
        "{err}"
    );
}

#[tokio::test]
async fn corbeille_document_et_restauration_racine_si_parent_corbeille() {
    ensure_test_env();
    require_database_url();
    let (app, pool) = test_app().await;
    let token = access_token(&app, "docs-corbeille-doc").await;
    let dossier_id = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/dossiers",
        &token,
        json!({
            "id": dossier_id,
            "idempotence_cle": format!("creer-d-{dossier_id}"),
            "nom": "Dossier corbeille document",
            "chemise": "kraft",
            "juridiction": "TJ Lyon",
            "numero_rg": "26/00922",
            "restreint": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let rep_id = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/repertoires",
        &token,
        json!({
            "id": rep_id,
            "dossier_id": dossier_id,
            "parent_id": null,
            "nom": "Archive",
            "idempotence_cle": format!("rep-{rep_id}")
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let document_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO documents (
            id, cabinet_id, dossier_id, repertoire_id, nom, visibilite, dossier_texte, revision
        )
        SELECT $1, $2, dossiers.id, $3, 'piece.docx', dossiers.visibilite, dossiers.id::text, 1
        FROM dossiers WHERE dossiers.id = $4
        "#,
    )
    .bind(document_id)
    .bind(uuid_recette(DEMO_CABINET_ID))
    .bind(rep_id)
    .bind(dossier_id)
    .execute(&pool)
    .await
    .expect("document");

    let (st, corps) = json_auth(
        &app,
        "POST",
        &format!("/documents/{document_id}/corbeille"),
        &token,
        json!({ "idempotence_cle": format!("corb-doc-{document_id}") }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{corps:?}");

    let vivant: i64 = sqlx::query_scalar(
        "SELECT COUNT(*)::bigint FROM documents WHERE id = $1 AND supprime_le IS NULL",
    )
    .bind(document_id)
    .fetch_one(&pool)
    .await
    .expect("vivant");
    assert_eq!(vivant, 0);

    // Mettre le parent en corbeille : restauration du document → racine.
    let (st, _) = json_auth(
        &app,
        "POST",
        &format!("/repertoires/{rep_id}/corbeille"),
        &token,
        json!({ "idempotence_cle": format!("corb-rep-{rep_id}") }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, rest) = json_auth(
        &app,
        "POST",
        &format!("/documents/{document_id}/restaurer"),
        &token,
        json!({ "idempotence_cle": format!("rest-doc-{document_id}") }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{rest:?}");
    assert!(rest["repertoire_id"].is_null(), "{rest:?}");

    let err = sqlx::query("DELETE FROM documents WHERE id = $1")
        .bind(document_id)
        .execute(&pool)
        .await
        .expect_err("delete physique document");
    assert!(
        err.to_string().contains("suppression physique interdite"),
        "{err}"
    );
}

#[tokio::test]
async fn creation_dossier_applique_modele_contentieux_sans_doublon() {
    ensure_test_env();
    require_database_url();
    let (app, pool) = test_app().await;
    let token = access_token(&app, "docs-modele-arbo").await;
    let dossier_id = Uuid::now_v7();
    let cle = format!("creer-modele-{dossier_id}");
    let corps = json!({
        "id": dossier_id,
        "idempotence_cle": cle,
        "nom": "Dossier modèle contentieux",
        "chemise": "bleu-classeur",
        "juridiction": "TJ Paris",
        "numero_rg": "26/00923",
        "restreint": false,
        "type_dossier": "contentieux"
    });
    let (st, _) = json_auth(&app, "POST", "/dossiers", &token, corps.clone()).await;
    assert_eq!(st, StatusCode::OK);

    let noms: Vec<String> = sqlx::query_scalar(
        r#"
        SELECT nom FROM repertoires
        WHERE dossier_id = $1 AND parent_id IS NULL AND supprime_le IS NULL
        ORDER BY ordre, nom
        "#,
    )
    .bind(dossier_id)
    .fetch_all(&pool)
    .await
    .expect("racines");
    assert_eq!(
        noms,
        vec![
            "Procédure".to_string(),
            "Pièces".to_string(),
            "Correspondance".to_string(),
            "Facturation".to_string(),
            "Notes internes".to_string(),
        ]
    );

    let sous: i64 = sqlx::query_scalar(
        r#"
        SELECT COUNT(*)::bigint FROM repertoires r
        INNER JOIN repertoires p ON r.parent_id = p.id
        WHERE r.dossier_id = $1 AND p.nom = 'Procédure'
        "#,
    )
    .bind(dossier_id)
    .fetch_one(&pool)
    .await
    .expect("sous");
    assert_eq!(sous, 2);

    let (st, _) = json_auth(&app, "POST", "/dossiers", &token, corps).await;
    assert_eq!(st, StatusCode::OK);
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*)::bigint FROM repertoires WHERE dossier_id = $1")
            .bind(dossier_id)
            .fetch_one(&pool)
            .await
            .expect("total");
    assert_eq!(total, 9, "rejeu ne double pas les sous-chemises");

    let modeles: i64 = sqlx::query_scalar(
        r#"
        SELECT COUNT(*)::bigint FROM modeles_arborescence
        WHERE cabinet_id = $1
        "#,
    )
    .bind(uuid_recette(DEMO_CABINET_ID))
    .fetch_one(&pool)
    .await
    .expect("modeles");
    assert_eq!(modeles, 4);
}

/// Deux déplacements simultanés A→B et B→A (sous-chemises sœurs) : une seule passe,
/// l'autre refuse le cycle. Le verrou consultatif sur le dossier sérialise les deux
/// transactions (sans lui, les deux contrôles de cycle passeraient).
#[tokio::test]
async fn deplacement_concurrent_croise_refuse_un_des_deux() {
    ensure_test_env();
    require_database_url();
    let (app, pool) = test_app().await;
    let token = access_token(&app, "docs-concurrent-poste").await;
    let dossier_id = Uuid::now_v7();
    let (st, _) = json_auth(
        &app,
        "POST",
        "/dossiers",
        &token,
        json!({
            "id": dossier_id,
            "idempotence_cle": format!("creer-d-{dossier_id}"),
            "nom": "Dossier déplacement concurrent",
            "chemise": "kraft",
            "juridiction": "TJ Lyon",
            "numero_rg": "26/00999",
            "restreint": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let a_id = Uuid::now_v7();
    let b_id = Uuid::now_v7();
    for (id, nom) in [(a_id, "SousA"), (b_id, "SousB")] {
        let (st, _) = json_auth(
            &app,
            "POST",
            "/repertoires",
            &token,
            json!({
                "id": id,
                "dossier_id": dossier_id,
                "parent_id": null,
                "nom": nom,
                "idempotence_cle": format!("rep-{id}")
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
    }

    let app_a = app.clone();
    let app_b = app.clone();
    let token_a = token.clone();
    let token_b = token.clone();
    let uri_a = format!("/repertoires/{a_id}");
    let uri_b = format!("/repertoires/{b_id}");
    let corps_ab = json!({
        "base_revision": 1,
        "idempotence_cle": format!("move-a-sous-b-{a_id}"),
        "parent_id": b_id
    });
    let corps_ba = json!({
        "base_revision": 1,
        "idempotence_cle": format!("move-b-sous-a-{b_id}"),
        "parent_id": a_id
    });
    let (res_ab, res_ba) = tokio::join!(
        json_auth(&app_a, "PATCH", &uri_a, &token_a, corps_ab),
        json_auth(&app_b, "PATCH", &uri_b, &token_b, corps_ba),
    );

    let ok = [res_ab.0, res_ba.0]
        .into_iter()
        .filter(|s| *s == StatusCode::OK)
        .count();
    let refus = [(&res_ab, a_id), (&res_ba, b_id)]
        .into_iter()
        .filter(|(r, _)| r.0 == StatusCode::BAD_REQUEST)
        .collect::<Vec<_>>();
    assert_eq!(ok, 1, "une seule passe : A→B={:?} B→A={:?}", res_ab, res_ba);
    assert_eq!(
        refus.len(),
        1,
        "une seule refuse : A→B={:?} B→A={:?}",
        res_ab,
        res_ba
    );
    let message = refus[0].0 .1["message"].as_str().unwrap_or("");
    assert!(
        message.contains("descendance"),
        "message FR attendu, reçu {message:?}"
    );

    let parents: Vec<(Uuid, Option<Uuid>)> =
        sqlx::query_as("SELECT id, parent_id FROM repertoires WHERE id = ANY($1) ORDER BY nom")
            .bind(&[a_id, b_id])
            .fetch_all(&pool)
            .await
            .expect("parents");
    let parent_a = parents.iter().find(|(id, _)| *id == a_id).map(|(_, p)| *p);
    let parent_b = parents.iter().find(|(id, _)| *id == b_id).map(|(_, p)| *p);
    let cycle = matches!(
        (parent_a, parent_b),
        (Some(Some(pa)), Some(Some(pb))) if pa == b_id && pb == a_id
    );
    assert!(
        !cycle,
        "pas de cycle en base : A.parent={parent_a:?} B.parent={parent_b:?}"
    );
}

#[tokio::test]
async fn cabinets_me_expose_la_limite_de_taille_document() {
    ensure_test_env();
    require_database_url();
    let (app, _pool) = test_app().await;
    let token = access_token(&app, "docs-limite-taille").await;
    let (st, corps) = json_auth(&app, "GET", "/cabinets/me", &token, Value::Null).await;
    assert_eq!(st, StatusCode::OK, "{corps:?}");
    assert_eq!(
        corps["document_taille_max_octets"],
        json!(104_857_600),
        "défaut 100 Mio exposé au poste"
    );
}
