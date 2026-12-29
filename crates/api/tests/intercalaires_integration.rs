//! Intercalaires personnalisés : créer, renommer, conflit de champ, retrait sans perte métier, éléments rattachés.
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
        .expect("DATABASE_URL requis pour intercalaires_integration (Postgres réel)");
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
    sqlx::query("SELECT pg_advisory_lock(8042005)")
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
    sqlx::query("SELECT pg_advisory_unlock(8042005)")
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

async fn access_token(app: &axum::Router, email: &str, nom_appareil: &str) -> String {
    let connexion = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/connexion")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({
                        "email": email,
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

#[tokio::test]
async fn creer_renommer_conflit_retrait_conserve_piece() {
    ensure_test_env();
    require_database_url();
    let (app, pool) = test_app().await;
    let token_a = access_token(&app, DEMO_EMAIL, "intercalaires-poste-a").await;
    let token_b = access_token(&app, DEMO_EMAIL, "intercalaires-poste-b").await;
    let serie = Uuid::now_v7();
    let cle = |suffix: &str| format!("{serie}-{suffix}");

    let dossier_id = Uuid::now_v7();
    let (st, dossier) = json_auth(
        &app,
        "POST",
        "/dossiers",
        &token_a,
        json!({
            "id": dossier_id,
            "idempotence_cle": format!("creer-d-{dossier_id}"),
            "nom": "Dossier intercalaires",
            "chemise": "kraft",
            "juridiction": "TJ Nanterre",
            "numero_rg": "26/00042",
            "restreint": false
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{dossier:?}");

    // Pièce métier insérée directement (évite le dépôt S3 hors périmètre de ce test).
    let piece_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO documents (id, cabinet_id, dossier_id, nom, visibilite, dossier_texte)
        SELECT $1, $2, dossiers.id, 'Piece chronometree', dossiers.visibilite, dossiers.id::text
        FROM dossiers WHERE dossiers.id = $3
        "#,
    )
    .bind(piece_id)
    .bind(uuid_recette(DEMO_CABINET_ID))
    .bind(dossier_id)
    .execute(&pool)
    .await
    .expect("piece metier");

    let intercalaire_id = Uuid::now_v7();
    let (st, cree) = json_auth(
        &app,
        "POST",
        &format!("/dossiers/{dossier_id}/intercalaires"),
        &token_a,
        json!({
            "id": intercalaire_id,
            "idempotence_cle": format!("creer-i-{intercalaire_id}"),
            "nom": "Pieces utiles"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{cree:?}");
    assert_eq!(cree["nom"], "Pieces utiles");
    assert_eq!(cree["revision"], 1);

    let lien_id = Uuid::now_v7();
    let (st, lien) = json_auth(
        &app,
        "POST",
        &format!("/intercalaires/{intercalaire_id}/elements"),
        &token_a,
        json!({
            "id": lien_id,
            "idempotence_cle": format!("rattacher-{lien_id}"),
            "type_element": "piece",
            "element_id": piece_id
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{lien:?}");

    let piece_toujours: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM documents WHERE id = $1")
        .bind(piece_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        piece_toujours, 1,
        "rattacher ne retire pas la piece du chrono"
    );

    let (st, _) = json_auth(
        &app,
        "PATCH",
        &format!("/intercalaires/{intercalaire_id}"),
        &token_a,
        json!({
            "base_revision": 1,
            "idempotence_cle": cle("i-nom-a"),
            "nom": "Nom A"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (st, _) = json_auth(
        &app,
        "PATCH",
        &format!("/intercalaires/{intercalaire_id}"),
        &token_b,
        json!({
            "base_revision": 1,
            "idempotence_cle": cle("i-nom-b"),
            "nom": "Nom B"
        }),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let (val, conflit, d_id): (String, bool, Option<Uuid>) = sqlx::query_as(
        r#"
        SELECT valeur_appliquee, conflit, dossier_id FROM journal_modifications
        WHERE enregistrement_id = $1 AND champ = 'nom' AND table_cible = 'intercalaires_personnalises'
        ORDER BY revision_appliquee DESC LIMIT 1
        "#,
    )
    .bind(intercalaire_id)
    .fetch_one(&pool)
    .await
    .expect("journal intercalaire");
    assert_eq!(val, "Nom B");
    assert!(conflit, "conflit attendu entre deux postes");
    assert_eq!(d_id, Some(dossier_id));

    let (st, retire) = json_auth(
        &app,
        "DELETE",
        &format!("/intercalaires/{intercalaire_id}"),
        &token_a,
        json!({ "idempotence_cle": cle("i-delete") }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{retire:?}");
    assert_eq!(retire["retire"], true);

    let intercalaire_reste: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM intercalaires_personnalises WHERE id = $1")
            .bind(intercalaire_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(intercalaire_reste, 0);

    let liens_restants: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM intercalaire_elements WHERE intercalaire_id = $1")
            .bind(intercalaire_id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(liens_restants, 0, "CASCADE sur les rattachements seulement");

    let piece_apres: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM documents WHERE id = $1")
        .bind(piece_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        piece_apres, 1,
        "retrait intercalaire laisse la piece metier"
    );
}

/// Autre compte du cabinet, sans droit sur les dossiers restreints.
async fn collegue(app: &axum::Router, pool: &sqlx::PgPool) -> (Uuid, String) {
    let id = Uuid::now_v7();
    let email = format!("collegue-{id}@cabinet-fictif.example");
    sqlx::query(
        "INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif)
         SELECT $1, cabinet_id, $2, password_hash, totp_secret_chiffre, TRUE FROM utilisateurs WHERE id = $3",
    )
    .bind(id)
    .bind(&email)
    .bind(uuid_recette(support::demo_seed::DEMO_USER_ID))
    .execute(pool)
    .await
    .expect("collègue");
    let jeton = access_token(app, &email, "intercalaires-collegue").await;
    (id, jeton)
}

async fn creer_dossier(app: &axum::Router, jeton: &str, restreint: bool) -> Uuid {
    let id = Uuid::now_v7();
    let (statut, reponse) = json_auth(
        app,
        "POST",
        "/dossiers",
        jeton,
        json!({
            "id": id,
            "idempotence_cle": format!("dossier-{id}"),
            "nom": "Dossier fictif",
            "chemise": "kraft",
            "juridiction": "TJ fictif",
            "numero_rg": "26/00001",
            "restreint": restreint
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{reponse:?}");
    id
}

async fn creer_intercalaire(app: &axum::Router, jeton: &str, dossier: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    let (statut, reponse) = json_auth(
        app,
        "POST",
        &format!("/dossiers/{dossier}/intercalaires"),
        jeton,
        json!({ "id": id, "idempotence_cle": format!("intercalaire-{id}"), "nom": "Pièces utiles" }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{reponse:?}");
    id
}

fn corps_lien(lien: Uuid, type_element: &str, element: Uuid) -> Value {
    json!({
        "id": lien,
        "idempotence_cle": format!("lien-{lien}"),
        "type_element": type_element,
        "element_id": element
    })
}

async fn rattacher(
    app: &axum::Router,
    jeton: &str,
    intercalaire: Uuid,
    corps: &Value,
) -> (StatusCode, Value) {
    let chemin = format!("/intercalaires/{intercalaire}/elements");
    json_auth(app, "POST", &chemin, jeton, corps.clone()).await
}

async fn inserer_objet(pool: &sqlx::PgPool, sql: &str, dossier: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query(sql)
        .bind(id)
        .bind(dossier)
        .execute(pool)
        .await
        .expect("objet");
    id
}

const PIECE: &str =
    "INSERT INTO documents (id, cabinet_id, dossier_id, nom, visibilite, dossier_texte)
     SELECT $1, cabinet_id, id, 'Pièce fictive', visibilite, id::text FROM dossiers WHERE id = $2";
const PIECE_A_LA_CORBEILLE: &str = "INSERT INTO documents (id, cabinet_id, dossier_id, nom, visibilite, dossier_texte, supprime_le)
     SELECT $1, cabinet_id, id, 'Pièce supprimée', visibilite, id::text, NOW() FROM dossiers WHERE id = $2";
const FACTURE: &str = "INSERT INTO factures (id, cabinet_id, dossier_id, type, statut, montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, taux_tva_bp)
     SELECT $1, cabinet_id, id, 'facture', 'brouillon', 10000, 2000, 12000, 2000 FROM dossiers WHERE id = $2";
const AUDIENCE: &str = "INSERT INTO agenda_elements (id, cabinet_id, dossier_id, type_element, titre, debut, visibilite)
     SELECT $1, cabinet_id, id, 'audience', 'Audience fictive', '2026-12-30T13:00:00Z', visibilite FROM dossiers WHERE id = $2";

/// Boîte propre au message : aucune collision avec les autres essais.
async fn inserer_mail(pool: &sqlx::PgPool, dossier: Uuid) -> Uuid {
    let compte = inserer_objet(
        pool,
        "INSERT INTO comptes_mail (id, cabinet_id, type_compte, adresse, secret_ref)
         SELECT $1, cabinet_id, 'partage', $1::text || '@example.test', 'ref-fictive' FROM dossiers WHERE id = $2",
        dossier,
    )
    .await;
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO messages (id, cabinet_id, compte_id, dossier_id, message_id, uid_validity, uid, objet, expediteur, etat_classement)
         SELECT $1, cabinet_id, $3, id, $1::text || '@example.test', 1, 1, 'Mail fictif', 'client@example.test', 'classe' FROM dossiers WHERE id = $2",
    )
    .bind(id)
    .bind(dossier)
    .bind(compte)
    .execute(pool)
    .await
    .expect("mail");
    id
}

async fn nombre_de_liens(pool: &sqlx::PgPool, intercalaire: Uuid) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM intercalaire_elements WHERE intercalaire_id = $1")
        .bind(intercalaire)
        .fetch_one(pool)
        .await
        .expect("compte")
}

#[tokio::test]
async fn un_element_rattache_existe_dans_le_meme_dossier() {
    require_database_url();
    let (app, pool) = test_app().await;
    let jeton = access_token(&app, DEMO_EMAIL, "intercalaires-objets").await;
    let dossier = creer_dossier(&app, &jeton, false).await;
    let ailleurs = creer_dossier(&app, &jeton, false).await;
    let intercalaire = creer_intercalaire(&app, &jeton, dossier).await;

    let refus = [
        ("mail", Uuid::now_v7()),
        ("piece", Uuid::now_v7()),
        ("facture", Uuid::now_v7()),
        ("mail", inserer_mail(&pool, ailleurs).await),
        ("piece", inserer_objet(&pool, PIECE, ailleurs).await),
        ("facture", inserer_objet(&pool, FACTURE, ailleurs).await),
        (
            "piece",
            inserer_objet(&pool, PIECE_A_LA_CORBEILLE, dossier).await,
        ),
        // Un type ne vaut pas pour un autre.
        ("mail", inserer_objet(&pool, PIECE, dossier).await),
    ];
    for (rang, (type_element, element)) in refus.into_iter().enumerate() {
        let corps = corps_lien(Uuid::now_v7(), type_element, element);
        let (statut, reponse) = rattacher(&app, &jeton, intercalaire, &corps).await;
        assert_eq!(
            statut,
            StatusCode::NOT_FOUND,
            "{rang} {type_element} : {reponse:?}"
        );
    }
    let audience = inserer_objet(&pool, AUDIENCE, dossier).await;
    for type_element in ["note", "audience", "tache", ""] {
        let corps = corps_lien(Uuid::now_v7(), type_element, audience);
        let (statut, reponse) = rattacher(&app, &jeton, intercalaire, &corps).await;
        assert_eq!(
            statut,
            StatusCode::BAD_REQUEST,
            "{type_element} : {reponse:?}"
        );
    }
    assert_eq!(nombre_de_liens(&pool, intercalaire).await, 0);

    let acceptes = [
        ("mail", inserer_mail(&pool, dossier).await),
        ("piece", inserer_objet(&pool, PIECE, dossier).await),
        ("facture", inserer_objet(&pool, FACTURE, dossier).await),
    ];
    for (type_element, element) in acceptes {
        let lien = Uuid::now_v7();
        let corps = corps_lien(lien, type_element, element);
        let (statut, reponse) = rattacher(&app, &jeton, intercalaire, &corps).await;
        assert_eq!(statut, StatusCode::OK, "{type_element} : {reponse:?}");
        assert_eq!(
            reponse,
            json!({
                "id": lien,
                "intercalaire_id": intercalaire,
                "dossier_id": dossier,
                "type_element": type_element,
                "element_id": element,
                "revision": 1
            })
        );
        let doublon = corps_lien(Uuid::now_v7(), type_element, element);
        let (statut, reponse) = rattacher(&app, &jeton, intercalaire, &doublon).await;
        assert_eq!(statut, StatusCode::CONFLICT, "{type_element} : {reponse:?}");
    }
    assert_eq!(nombre_de_liens(&pool, intercalaire).await, 3);
}

#[tokio::test]
async fn un_rattachement_rejoue_rend_le_lien_enregistre_et_lui_seul() {
    require_database_url();
    let (app, pool) = test_app().await;
    let jeton = access_token(&app, DEMO_EMAIL, "intercalaires-rejeu").await;
    let dossier = creer_dossier(&app, &jeton, false).await;
    let intercalaire = creer_intercalaire(&app, &jeton, dossier).await;
    let piece = inserer_objet(&pool, PIECE, dossier).await;
    let autre = inserer_objet(&pool, PIECE, dossier).await;
    let lien = Uuid::now_v7();
    let corps = corps_lien(lien, "piece", piece);
    let premier = rattacher(&app, &jeton, intercalaire, &corps).await;
    assert_eq!(premier.0, StatusCode::OK, "{:?}", premier.1);

    // La réponse s'est perdue et la pièce est partie à la corbeille : le renvoi n'est pas refusé.
    sqlx::query("UPDATE documents SET supprime_le = NOW() WHERE id = $1")
        .bind(piece)
        .execute(&pool)
        .await
        .expect("corbeille");
    assert_eq!(rattacher(&app, &jeton, intercalaire, &corps).await, premier);

    // Le même identifiant ne sert pas à annoncer un autre lien que celui enregistré.
    let detourne = corps_lien(lien, "piece", autre);
    let (statut, reponse) = rattacher(&app, &jeton, intercalaire, &detourne).await;
    assert_eq!(statut, StatusCode::NOT_FOUND, "{reponse:?}");
    let voisin = creer_intercalaire(&app, &jeton, dossier).await;
    let (statut, reponse) = rattacher(&app, &jeton, voisin, &corps).await;
    assert_eq!(statut, StatusCode::NOT_FOUND, "{reponse:?}");
    assert_eq!(nombre_de_liens(&pool, intercalaire).await, 1);
    assert_eq!(nombre_de_liens(&pool, voisin).await, 0);
}

/// Le collègue écrit tant qu'il a accès au dossier restreint ; l'accès retiré, ses envois rejoués n'apprennent plus rien.
#[tokio::test]
async fn un_rejeu_ne_passe_pas_outre_les_droits_du_dossier() {
    require_database_url();
    let (app, pool) = test_app().await;
    let jeton = access_token(&app, DEMO_EMAIL, "intercalaires-restreint").await;
    let (collegue_id, jeton_collegue) = collegue(&app, &pool).await;
    let dossier = creer_dossier(&app, &jeton, true).await;
    let ouvert = creer_dossier(&app, &jeton, false).await;
    let ferme = creer_intercalaire(&app, &jeton, dossier).await;
    let pieces = [
        inserer_objet(&pool, PIECE, dossier).await,
        inserer_objet(&pool, PIECE, dossier).await,
    ];

    let (statut, _) = rattacher(
        &app,
        &jeton_collegue,
        ferme,
        &corps_lien(Uuid::now_v7(), "piece", pieces[0]),
    )
    .await;
    assert_eq!(statut, StatusCode::NOT_FOUND, "sans accès");
    // L'identifiant d'un intercalaire fermé, présenté comme une création dans un dossier ouvert.
    let sonde = json!({ "id": ferme, "idempotence_cle": "sonde", "nom": "Sonde" });
    let chemin_sonde = format!("/dossiers/{ouvert}/intercalaires");
    let (statut, reponse) = json_auth(&app, "POST", &chemin_sonde, &jeton_collegue, sonde).await;
    assert_eq!(statut, StatusCode::NOT_FOUND, "{reponse:?}");

    sqlx::query("INSERT INTO dossier_acces (dossier_id, utilisateur_id, dossier_texte, utilisateur_texte) VALUES ($1, $2, $1::text, $2::text)")
        .bind(dossier)
        .bind(collegue_id)
        .execute(&pool)
        .await
        .expect("accès");
    let intercalaire = creer_intercalaire(&app, &jeton_collegue, dossier).await;
    let retire = creer_intercalaire(&app, &jeton_collegue, dossier).await;
    let mut liens = Vec::new();
    for piece in pieces {
        let corps = corps_lien(Uuid::now_v7(), "piece", piece);
        let (statut, reponse) = rattacher(&app, &jeton_collegue, intercalaire, &corps).await;
        assert_eq!(statut, StatusCode::OK, "{reponse:?}");
        liens.push(corps);
    }
    let cle = json!({ "idempotence_cle": format!("retrait-{intercalaire}") });
    let lien_retire = format!(
        "/intercalaire-elements/{}",
        liens[0]["id"].as_str().unwrap()
    );
    let lien_reste = format!(
        "/intercalaire-elements/{}",
        liens[1]["id"].as_str().unwrap()
    );
    let retrait = json_auth(&app, "DELETE", &lien_retire, &jeton_collegue, cle.clone()).await;
    assert_eq!(retrait.0, StatusCode::OK, "{:?}", retrait.1);
    assert_eq!(retrait.1["retire"], true);
    // La même clé sur un autre lien ne retire rien et ne prétend pas l'avoir fait.
    let (statut, reponse) =
        json_auth(&app, "DELETE", &lien_reste, &jeton_collegue, cle.clone()).await;
    assert_eq!(statut, StatusCode::OK, "{reponse:?}");
    assert_eq!(reponse["retire"], false);
    let cle_intercalaire = json!({ "idempotence_cle": format!("retrait-{retire}") });
    let (statut, _) = json_auth(
        &app,
        "DELETE",
        &format!("/intercalaires/{retire}"),
        &jeton_collegue,
        cle_intercalaire.clone(),
    )
    .await;
    assert_eq!(statut, StatusCode::OK);

    sqlx::query("DELETE FROM dossier_acces WHERE dossier_id = $1 AND utilisateur_id = $2")
        .bind(dossier)
        .bind(collegue_id)
        .execute(&pool)
        .await
        .expect("accès retiré");
    let (statut, reponse) = rattacher(&app, &jeton_collegue, intercalaire, &liens[1]).await;
    assert_eq!(statut, StatusCode::NOT_FOUND, "{reponse:?}");
    for (chemin, cle) in [
        (lien_reste, cle.clone()),
        (format!("/intercalaires/{intercalaire}"), cle_intercalaire),
    ] {
        let (statut, reponse) = json_auth(&app, "DELETE", &chemin, &jeton_collegue, cle).await;
        assert_eq!(statut, StatusCode::NOT_FOUND, "{chemin} : {reponse:?}");
    }
    // Déjà parti : le rejeu le dit sans rien révéler, et la file du poste avance.
    assert_eq!(
        json_auth(&app, "DELETE", &lien_retire, &jeton_collegue, cle).await,
        retrait
    );
    assert_eq!(nombre_de_liens(&pool, intercalaire).await, 1);
}
