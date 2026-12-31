//! Agenda : instants validés à la création et à la modification, élément fait, date changée à la main, échéance saisie
//! à la main et sa note, droits et rejeu. Postgres réel, `DATABASE_URL` requis.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use legalos_api::config::Config;
use legalos_api::{build_app_state, build_router};
use serde_json::{json, Value};
use sqlx::PgPool;
use totp_rs::{Algorithm, Builder, Secret, Totp};
use tower::ServiceExt;
use uuid::Uuid;

#[path = "support/mod.rs"]
mod support;

use support::demo_seed::{DEMO_PASSWORD, DEMO_TOTP_SECRET_BASE32};

const CLE: &[u8; 32] = b"legalos_demo_chiffrement_32oct!!";

/// Rien de tout cela n'est un instant que tous les postes liraient pareil.
const ILLISIBLES: &[&str] = &[
    "30/12/2026 14 h",
    "1 heure avant",
    "2026-12-30",
    "2026-12-30T14:00:00",
    "2026-12-30T14:00Z",
    "2026-12-30 14:00:00Z",
    "2026-02-30T08:00:00Z",
    "2026-12-30T24:00:00Z",
    "2026-12-31T23:59:60Z",
    "2026-12-30T14:00:00+0100",
    "0206-12-30T14:00:00Z",
];

struct Banc {
    app: Router,
    pool: PgPool,
    cabinet: Uuid,
    jeton: String,
    dossier: Uuid,
}

impl Banc {
    async fn nouveau() -> Self {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            let _ = dotenvy::dotenv();
            std::env::set_var(
                "SECRETS_CHIFFREMENT_KEY",
                "legalos_demo_chiffrement_32oct!!",
            );
            std::env::set_var("LEGALOS_MODE", "development");
        });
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
        let app = build_router(state);
        let cabinet = nouveau_cabinet(&pool).await;
        let jeton = collaborateur(&app, &pool, cabinet).await;
        let mut banc = Self {
            app,
            pool,
            cabinet,
            jeton,
            dossier: Uuid::nil(),
        };
        banc.dossier = banc.creer_dossier(false).await;
        banc
    }

    async fn creer_dossier(&self, restreint: bool) -> Uuid {
        let id = Uuid::now_v7();
        let (statut, reponse) = appel(
            &self.app,
            "POST",
            "/dossiers",
            &self.jeton,
            json!({
                "id": id, "idempotence_cle": format!("agenda-{id}"), "nom": "Dossier fictif", "chemise": "kraft",
                "juridiction": "TJ fictif", "numero_rg": "26/00001", "restreint": restreint
            }),
        )
        .await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        id
    }

    async fn creer(&self, id: Uuid, champs: Value) -> (StatusCode, Value) {
        let mut corps = json!({
            "id": id, "idempotence_cle": format!("{id}:agenda_elements:put"), "type_element": "tache",
            "titre": "Conclusions", "debut": "2026-12-30T13:00:00Z"
        });
        fusionner(&mut corps, champs);
        let uri = format!("/dossiers/{}/agenda", self.dossier);
        appel(&self.app, "POST", &uri, &self.jeton, corps).await
    }

    async fn modifier(&self, id: Uuid, cle: &str, champs: Value) -> (StatusCode, Value) {
        let revision = self.ligne(id).await["revision"].clone();
        let mut corps =
            json!({ "base_revision": revision, "idempotence_cle": format!("{id}:{cle}") });
        fusionner(&mut corps, champs);
        appel(
            &self.app,
            "PATCH",
            &format!("/agenda/{id}"),
            &self.jeton,
            corps,
        )
        .await
    }

    /// Ligne entière en JSON ; `null` si elle n'existe pas.
    async fn ligne(&self, id: Uuid) -> Value {
        sqlx::query_scalar("SELECT to_jsonb(a) FROM agenda_elements AS a WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await
            .expect("ligne")
            .unwrap_or(Value::Null)
    }
}

fn fusionner(corps: &mut Value, champs: Value) {
    let champs = champs.as_object().expect("objet").clone();
    corps.as_object_mut().expect("objet").extend(champs);
}

async fn nouveau_cabinet(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, 'Cabinet fictif', TRUE)")
        .bind(id)
        .bind(format!("agenda-{id}"))
        .execute(pool)
        .await
        .expect("cabinet");
    id
}

/// Jeton d'accès d'un nouveau membre du cabinet.
async fn collaborateur(app: &Router, pool: &PgPool, cabinet: Uuid) -> String {
    let id = Uuid::now_v7();
    let email = format!("{id}@cabinet-fictif.example");
    let hash = legalos_api::auth::password::hash_password(DEMO_PASSWORD).expect("hash");
    let secret =
        legalos_api::auth::totp::chiffrer_secret_totp(DEMO_TOTP_SECRET_BASE32.as_bytes(), CLE)
            .expect("totp");
    sqlx::query("INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif) VALUES ($1, $2, $3, $4, $5, TRUE)")
        .bind(id).bind(cabinet).bind(&email).bind(hash).bind(secret)
        .execute(pool).await.expect("utilisateur");
    let (statut, session) = appel(
        app,
        "POST",
        "/auth/connexion",
        "",
        json!({ "email": email, "password": DEMO_PASSWORD, "nom_appareil": "essai-agenda" }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{session}");
    let totp: Totp = Builder::new()
        .with_secret(
            Secret::try_from_base32(DEMO_TOTP_SECRET_BASE32)
                .expect("secret")
                .as_bytes()
                .to_vec(),
        )
        .with_algorithm(Algorithm::SHA1)
        .with_account_name(email)
        .with_issuer(Some("LEGAL OS"))
        .build()
        .expect("totp");
    let (statut, acces) = appel(
        app,
        "POST",
        "/auth/totp/verifier",
        "",
        json!({ "session_token": session["session_token"], "code_totp": totp.generate_current().to_string() }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{acces}");
    acces["access_token"].as_str().expect("jeton").to_owned()
}

async fn appel(
    app: &Router,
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
    let octets = reponse
        .into_body()
        .collect()
        .await
        .expect("corps")
        .to_bytes();
    (
        statut,
        serde_json::from_slice(&octets).unwrap_or(Value::Null),
    )
}

/// Un refus porte une phrase en français, sans la valeur reçue.
fn assert_phrase(reponse: &Value, valeur: &str, contexte: &str) {
    let message = reponse["message"].as_str().unwrap_or_default();
    assert!(message.contains(' '), "{contexte} : {reponse}");
    assert!(!message.contains(valeur), "{contexte} : {reponse}");
}

#[tokio::test]
async fn une_creation_dont_la_date_n_est_pas_un_instant_est_refusee_puis_acceptee_corrigee() {
    let banc = Banc::nouveau().await;
    for champ in ["debut", "rappel_le", "fait_le"] {
        for valeur in ILLISIBLES {
            let id = Uuid::now_v7();
            let contexte = format!("{champ} = {valeur}");
            let (statut, reponse) = banc.creer(id, json!({ champ: valeur })).await;
            assert_eq!(statut, StatusCode::BAD_REQUEST, "{contexte} : {reponse}");
            assert_phrase(&reponse, valeur, &contexte);
            assert_eq!(banc.ligne(id).await, Value::Null, "{contexte}");
            // La clé d'un envoi refusé reste libre : le même envoi, corrigé, passe.
            let (statut, reponse) = banc
                .creer(id, json!({ champ: "2026-12-30T14:00:00+01:00" }))
                .await;
            assert_eq!(statut, StatusCode::OK, "{contexte} : {reponse}");
        }
    }
}

#[tokio::test]
async fn une_creation_valide_enregistre_les_instants_et_les_champs_du_calcul() {
    let banc = Banc::nouveau().await;
    let id = Uuid::now_v7();
    let (statut, reponse) = banc
        .creer(
            id,
            json!({
                "debut": "2026-12-30T14:00:00+01:00", "rappel_le": "2026-12-30T12:00:00.000Z",
                "fait_le": "2026-12-29T08:30:00Z", "origine_calcul": "2026-10-30", "mois_calcul": 1,
                "augmentation_mois": 1, "debut_manuel": true
            }),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    let ligne = banc.ligne(id).await;
    for (champ, attendu) in [
        ("debut", json!("2026-12-30T14:00:00+01:00")),
        ("rappel_le", json!("2026-12-30T12:00:00.000Z")),
        ("fait_le", json!("2026-12-29T08:30:00Z")),
        ("augmentation_mois", json!(1)),
        ("debut_manuel", json!(true)),
    ] {
        assert_eq!(ligne[champ], attendu, "{champ} en base");
        assert_eq!(reponse[champ], attendu, "{champ} rendu");
    }

    // Vides ou absents : aucun rappel, pas fait, augmentation inconnue, date non changée à la main.
    for champs in [json!({ "rappel_le": "", "fait_le": " " }), json!({})] {
        let id = Uuid::now_v7();
        let (statut, reponse) = banc.creer(id, champs).await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        let ligne = banc.ligne(id).await;
        for champ in ["rappel_le", "fait_le", "augmentation_mois"] {
            assert_eq!(ligne[champ], Value::Null, "{champ}");
        }
        assert_eq!(ligne["debut_manuel"], json!(false));
    }
}

#[tokio::test]
async fn l_augmentation_pour_distance_est_de_zero_un_ou_deux_mois() {
    let banc = Banc::nouveau().await;
    for (mois, attendu) in [
        (-1, StatusCode::BAD_REQUEST),
        (0, StatusCode::OK),
        (1, StatusCode::OK),
        (2, StatusCode::OK),
        (3, StatusCode::BAD_REQUEST),
    ] {
        let (statut, reponse) = banc
            .creer(Uuid::now_v7(), json!({ "augmentation_mois": mois }))
            .await;
        assert_eq!(statut, attendu, "{mois} : {reponse}");
    }
}

#[tokio::test]
async fn une_modification_dont_la_date_n_est_pas_un_instant_ne_change_rien() {
    let banc = Banc::nouveau().await;
    let id = Uuid::now_v7();
    banc.creer(id, json!({ "rappel_le": "2026-12-30T12:00:00Z" }))
        .await;
    let avant = banc.ligne(id).await;
    for champ in ["debut", "rappel_le", "fait_le"] {
        for valeur in ILLISIBLES {
            let contexte = format!("{champ} = {valeur}");
            let (statut, reponse) = banc
                .modifier(
                    id,
                    &contexte,
                    json!({ "titre": "Autre titre", champ: valeur }),
                )
                .await;
            assert_eq!(statut, StatusCode::BAD_REQUEST, "{contexte} : {reponse}");
            assert_phrase(&reponse, valeur, &contexte);
            assert_eq!(banc.ligne(id).await, avant, "{contexte}");
        }
    }
    let (statut, _) = banc.modifier(id, "vide", json!({ "debut": "" })).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "début vide");
    assert_eq!(banc.ligne(id).await, avant, "début vide");

    let (statut, reponse) = banc
        .modifier(
            id,
            "valide",
            json!({ "debut": "2026-12-31T09:00:00.000Z", "rappel_le": "2026-12-31T08:00:00.000Z" }),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    let apres = banc.ligne(id).await;
    assert_eq!(apres["debut"], "2026-12-31T09:00:00.000Z");
    assert_eq!(apres["rappel_le"], "2026-12-31T08:00:00.000Z");
}

#[tokio::test]
async fn un_element_se_marque_fait_puis_a_refaire_et_son_rappel_s_enleve() {
    let banc = Banc::nouveau().await;
    // Le poste écrit NULL pour vider une colonne ; une chaîne vide vaut la même chose.
    for (tour, vide) in [Value::Null, json!("")].into_iter().enumerate() {
        let id = Uuid::now_v7();
        banc.creer(id, json!({ "rappel_le": "2026-12-30T12:00:00Z" }))
            .await;
        let (statut, reponse) = banc
            .modifier(id, "fait", json!({ "fait_le": "2026-12-29T08:30:00Z" }))
            .await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        assert_eq!(reponse["fait_le"], "2026-12-29T08:30:00Z");
        assert_eq!(banc.ligne(id).await["fait_le"], "2026-12-29T08:30:00Z");

        // Un champ absent reste tel quel.
        banc.modifier(id, "titre", json!({ "titre": "Autre titre" }))
            .await;
        let ligne = banc.ligne(id).await;
        assert_eq!(ligne["fait_le"], "2026-12-29T08:30:00Z", "tour {tour}");
        assert_eq!(ligne["rappel_le"], "2026-12-30T12:00:00Z", "tour {tour}");

        let (statut, reponse) = banc
            .modifier(id, "vide", json!({ "fait_le": vide, "rappel_le": vide }))
            .await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        let ligne = banc.ligne(id).await;
        assert_eq!(ligne["fait_le"], Value::Null, "tour {tour}");
        assert_eq!(ligne["rappel_le"], Value::Null, "tour {tour}");
    }
}

#[tokio::test]
async fn une_date_changee_a_la_main_est_marquee_puis_effacee_et_journalisee() {
    let banc = Banc::nouveau().await;
    let id = Uuid::now_v7();
    banc.creer(
        id,
        json!({ "origine_calcul": "2026-11-30", "mois_calcul": 1, "augmentation_mois": 0 }),
    )
    .await;
    for (cle, manuel) in [("main", true), ("calcul", false)] {
        let (statut, reponse) = banc
            .modifier(id, cle, json!({ "debut_manuel": manuel }))
            .await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        assert_eq!(reponse["debut_manuel"], json!(manuel));
        assert_eq!(banc.ligne(id).await["debut_manuel"], json!(manuel));
    }
    let journal: Vec<(Option<String>, String)> = sqlx::query_as(
        "SELECT valeur_remplacee, valeur_appliquee FROM journal_modifications
         WHERE enregistrement_id = $1 AND champ = 'debut_manuel' ORDER BY revision_appliquee",
    )
    .bind(id)
    .fetch_all(&banc.pool)
    .await
    .expect("journal");
    let attendu = |avant: &str, apres: &str| (Some(avant.to_owned()), apres.to_owned());
    assert_eq!(
        journal,
        [attendu("false", "true"), attendu("true", "false")]
    );
}

#[tokio::test]
async fn une_ligne_deja_illisible_garde_sa_date_jusqu_a_sa_correction() {
    let banc = Banc::nouveau().await;
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO agenda_elements (id, cabinet_id, dossier_id, type_element, titre, debut, rappel_le, visibilite) VALUES ($1, $2, $3, 'audience', 'Audience', '30/12/2026 14 h', '1 heure avant', 'public')")
        .bind(id).bind(banc.cabinet).bind(banc.dossier)
        .execute(&banc.pool).await.expect("ligne ancienne");
    let (statut, reponse) = banc
        .modifier(id, "titre", json!({ "titre": "Audience de plaidoirie" }))
        .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    let ligne = banc.ligne(id).await;
    assert_eq!(ligne["titre"], "Audience de plaidoirie");
    assert_eq!(ligne["debut"], "30/12/2026 14 h");
    assert_eq!(ligne["rappel_le"], "1 heure avant");

    let (statut, reponse) = banc
        .modifier(id, "date", json!({ "debut": "2026-12-30T13:00:00.000Z" }))
        .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    assert_eq!(banc.ligne(id).await["debut"], "2026-12-30T13:00:00.000Z");
}

#[tokio::test]
async fn une_echeance_se_saisit_a_la_main_avec_une_note_facultative() {
    let banc = Banc::nouveau().await;
    let id = Uuid::now_v7();
    let note = "Calendrier de procédure du 8 septembre 2026";
    let (statut, reponse) = banc
        .creer(
            id,
            json!({ "type_element": "echeance", "note": format!(" {note} ") }),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    let ligne = banc.ligne(id).await;
    for (champ, attendu) in [("type_element", json!("echeance")), ("note", json!(note))] {
        assert_eq!(ligne[champ], attendu, "{champ} en base");
        assert_eq!(reponse[champ], attendu, "{champ} rendu");
    }
    assert_eq!(ligne["origine_calcul"], Value::Null);

    for champs in [json!({ "note": " " }), json!({ "note": null }), json!({})] {
        let id = Uuid::now_v7();
        let (statut, reponse) = banc.creer(id, champs).await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        assert_eq!(banc.ligne(id).await["note"], Value::Null);
    }

    let id = Uuid::now_v7();
    let (statut, _) = banc.creer(id, json!({ "type_element": "delai" })).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST);
    assert_eq!(banc.ligne(id).await, Value::Null);
}

#[tokio::test]
async fn une_note_se_modifie_puis_s_enleve() {
    let banc = Banc::nouveau().await;
    for vide in [Value::Null, json!(""), json!(" ")] {
        let id = Uuid::now_v7();
        banc.creer(id, json!({ "type_element": "echeance" })).await;
        let (statut, reponse) = banc
            .modifier(id, "note", json!({ "note": " Calendrier modifié " }))
            .await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        assert_eq!(reponse["note"], "Calendrier modifié");

        // Un champ absent reste tel quel.
        banc.modifier(id, "titre", json!({ "titre": "Autre titre" }))
            .await;
        assert_eq!(banc.ligne(id).await["note"], "Calendrier modifié");

        let (statut, reponse) = banc.modifier(id, "vide", json!({ "note": vide })).await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        assert_eq!(banc.ligne(id).await["note"], Value::Null, "{vide}");
    }
}

#[tokio::test]
async fn une_tache_devient_une_echeance_et_le_changement_est_journalise() {
    let banc = Banc::nouveau().await;
    let id = Uuid::now_v7();
    banc.creer(id, json!({ "rappel_le": "2026-12-30T12:00:00Z" }))
        .await;
    let mut attendu = banc.ligne(id).await;
    let corps = json!({
        "base_revision": 1, "idempotence_cle": format!("{id}:echeance"),
        "type_element": "echeance", "note": "Calendrier de procédure"
    });
    let uri = format!("/agenda/{id}");
    // Le second envoi est un rejeu.
    for _ in 0..2 {
        let (statut, reponse) = appel(&banc.app, "PATCH", &uri, &banc.jeton, corps.clone()).await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        assert_eq!(reponse["type_element"], "echeance");
        assert_eq!(reponse["revision"], 3);
    }
    attendu["type_element"] = json!("echeance");
    attendu["note"] = json!("Calendrier de procédure");
    attendu["revision"] = json!(3);
    assert_eq!(banc.ligne(id).await, attendu, "rien d'autre ne change");
    let journal: Vec<(String, Option<String>, String)> = sqlx::query_as(
        "SELECT champ, valeur_remplacee, valeur_appliquee FROM journal_modifications
         WHERE enregistrement_id = $1 ORDER BY revision_appliquee",
    )
    .bind(id)
    .fetch_all(&banc.pool)
    .await
    .expect("journal");
    let changement = |champ: &str, avant: &str, apres: &str| {
        (champ.to_owned(), Some(avant.to_owned()), apres.to_owned())
    };
    assert_eq!(
        journal,
        [
            changement("type_element", "tache", "echeance"),
            changement("note", "", "Calendrier de procédure"),
        ]
    );

    // Un second poste demande le même changement : rien à faire, pas de refus.
    let (statut, reponse) = banc
        .modifier(id, "encore", json!({ "type_element": "echeance" }))
        .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    assert_eq!(reponse["revision"], 3);
}

#[tokio::test]
async fn tout_autre_changement_de_type_est_refuse_et_ne_change_rien() {
    let banc = Banc::nouveau().await;
    let types = ["audience", "rendez_vous", "tache", "echeance"];
    let mut refus = 0;
    for depart in types {
        let id = Uuid::now_v7();
        banc.creer(id, json!({ "type_element": depart })).await;
        let avant = banc.ligne(id).await;
        assert_eq!(avant["type_element"], depart);
        for arrivee in types.into_iter().chain(["delai", ""]) {
            if arrivee == depart || (depart, arrivee) == ("tache", "echeance") {
                continue;
            }
            let contexte = format!("{depart} vers {arrivee}");
            let champs = json!({ "type_element": arrivee, "titre": "Autre titre" });
            let (statut, reponse) = banc.modifier(id, &contexte, champs).await;
            assert_eq!(statut, StatusCode::BAD_REQUEST, "{contexte} : {reponse}");
            assert_phrase(&reponse, "Autre titre", &contexte);
            assert_eq!(banc.ligne(id).await, avant, "{contexte}");
            refus += 1;
        }
    }
    assert_eq!(refus, 19);
}

#[tokio::test]
async fn une_tache_issue_d_un_calcul_ne_devient_pas_une_echeance_saisie_a_la_main() {
    let banc = Banc::nouveau().await;
    let calculee = Uuid::now_v7();
    banc.creer(
        calculee,
        json!({ "origine_calcul": "2026-11-30", "mois_calcul": 1 }),
    )
    .await;
    let simple = Uuid::now_v7();
    banc.creer(simple, json!({})).await;
    for (cle, id, champs) in [
        ("calculée", calculee, json!({ "type_element": "echeance" })),
        (
            "origine effacée au passage",
            calculee,
            json!({ "type_element": "echeance", "origine_calcul": "" }),
        ),
        (
            "origine donnée au passage",
            simple,
            json!({ "type_element": "echeance", "origine_calcul": "2026-11-30" }),
        ),
    ] {
        let avant = banc.ligne(id).await;
        let (statut, reponse) = banc.modifier(id, cle, champs).await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "{cle} : {reponse}");
        assert_eq!(banc.ligne(id).await, avant, "{cle}");
    }
}

#[tokio::test]
async fn les_droits_et_le_rejeu_valent_pour_les_champs_nouveaux() {
    let mut banc = Banc::nouveau().await;
    banc.dossier = banc.creer_dossier(true).await;
    let id = Uuid::now_v7();
    let champs = json!({ "augmentation_mois": 1, "note": "Calendrier de procédure" });
    for _ in 0..2 {
        let (statut, reponse) = banc.creer(id, champs.clone()).await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        assert_eq!(reponse["revision"], 1);
    }

    let avant = banc.ligne(id).await;
    let hors_dossier = collaborateur(&banc.app, &banc.pool, banc.cabinet).await;
    let autre_cabinet = nouveau_cabinet(&banc.pool).await;
    let hors_cabinet = collaborateur(&banc.app, &banc.pool, autre_cabinet).await;
    for (qui, jeton) in [
        ("hors dossier", hors_dossier),
        ("hors cabinet", hors_cabinet),
    ] {
        let corps = json!({
            "base_revision": 1, "idempotence_cle": "fait", "fait_le": "2026-12-29T08:30:00Z", "debut_manuel": true,
            "type_element": "echeance", "note": "Autre note"
        });
        let uri = format!("/agenda/{id}");
        let (statut, _) = appel(&banc.app, "PATCH", &uri, &jeton, corps).await;
        assert_eq!(statut, StatusCode::NOT_FOUND, "{qui}");
        let corps = json!({
            "id": Uuid::now_v7(), "idempotence_cle": "creation", "type_element": "echeance", "titre": "Échéance",
            "debut": "2026-12-30T13:00:00Z", "fait_le": "2026-12-29T08:30:00Z", "note": "Note"
        });
        let uri = format!("/dossiers/{}/agenda", banc.dossier);
        let (statut, _) = appel(&banc.app, "POST", &uri, &jeton, corps).await;
        assert_eq!(statut, StatusCode::NOT_FOUND, "{qui}");
        assert_eq!(banc.ligne(id).await, avant, "{qui}");
    }

    for _ in 0..2 {
        let (statut, reponse) = banc
            .modifier(id, "fait", json!({ "fait_le": "2026-12-29T08:30:00Z" }))
            .await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        assert_eq!(reponse["revision"], 2);
        assert_eq!(reponse["fait_le"], "2026-12-29T08:30:00Z");
    }
}

/// Une clé déjà employée fait répondre par une lecture : elle ne doit rien rendre d'un dossier restreint.
#[tokio::test]
async fn un_rejeu_ne_rend_pas_un_element_d_un_dossier_restreint() {
    let mut banc = Banc::nouveau().await;
    let ouvert = banc.dossier;
    banc.dossier = banc.creer_dossier(true).await;
    let restreint = Uuid::now_v7();
    let (statut, reponse) = banc.creer(restreint, json!({ "note": "Note" })).await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    let jeton = collaborateur(&banc.app, &banc.pool, banc.cabinet).await;
    let creation = |id: Uuid| {
        json!({
            "id": id, "idempotence_cle": "cle", "type_element": "tache", "titre": "Tâche",
            "debut": "2026-12-30T13:00:00Z"
        })
    };
    let uri = format!("/dossiers/{ouvert}/agenda");
    let sien = creation(Uuid::now_v7());
    let (statut, reponse) = appel(&banc.app, "POST", &uri, &jeton, sien).await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");

    let (statut, reponse) = appel(&banc.app, "POST", &uri, &jeton, creation(restreint)).await;
    assert_eq!(
        statut,
        StatusCode::NOT_FOUND,
        "création rejouée : {reponse}"
    );
    let uri = format!("/agenda/{restreint}");
    let corps = json!({ "base_revision": 1, "idempotence_cle": "cle", "titre": "Autre" });
    let (statut, reponse) = appel(&banc.app, "PATCH", &uri, &jeton, corps).await;
    assert_eq!(
        statut,
        StatusCode::NOT_FOUND,
        "modification rejouée : {reponse}"
    );
}

/// Un mois à compter du 1er décembre 2026, partie en outre-mer devant une juridiction métropolitaine.
fn calcul_outre_mer() -> Value {
    json!({
        "type_element": "echeance", "debut": "2027-02-01T08:00:00Z", "origine_calcul": "2026-12-01",
        "jours_calcul": 0, "mois_calcul": 1, "annees_calcul": 0, "augmentation_mois": 1,
        "type_delai_calcul": "appel-538", "regime_distance_calcul": "oui", "siege_calcul": "metropole",
        "lieu_partie_calcul": "outre-mer", "departement_partie_calcul": " 976 ",
        "role_partie_calcul": "expediteur", "date_expedition_calcul": "2026-12-01",
        "date_remise_calcul": "2026-12-09"
    })
}

const PARAMETRES: [&str; 9] = [
    "type_delai_calcul",
    "regime_distance_calcul",
    "siege_calcul",
    "departement_siege_calcul",
    "lieu_partie_calcul",
    "departement_partie_calcul",
    "role_partie_calcul",
    "date_expedition_calcul",
    "date_remise_calcul",
];

#[tokio::test]
async fn les_parametres_du_calcul_sont_enregistres_et_rendus() {
    let banc = Banc::nouveau().await;
    let id = Uuid::now_v7();
    let mut attendu = calcul_outre_mer();
    let (statut, reponse) = banc.creer(id, attendu.clone()).await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    attendu["departement_partie_calcul"] = json!("976");
    let ligne = banc.ligne(id).await;
    for champ in PARAMETRES {
        assert_eq!(ligne[champ], attendu[champ], "{champ} en base");
        assert_eq!(reponse[champ], attendu[champ], "{champ} rendu");
    }
    assert_eq!(ligne["departement_siege_calcul"], Value::Null);

    // Une échéance envoyée sans paramètres n'en reçoit aucun : ni métropole, ni autre défaut.
    let ancienne = Uuid::now_v7();
    let (statut, reponse) = banc
        .creer(
            ancienne,
            json!({ "type_element": "echeance", "origine_calcul": "2026-12-01", "mois_calcul": 1 }),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    let ligne = banc.ligne(ancienne).await;
    for champ in PARAMETRES {
        assert_eq!(ligne[champ], Value::Null, "{champ}");
        assert_eq!(reponse[champ], Value::Null, "{champ}");
    }
}

#[tokio::test]
async fn des_parametres_incomplets_ou_inconnus_sont_refuses_et_rien_n_est_ecrit() {
    let banc = Banc::nouveau().await;
    for (champ, valeur) in [
        ("siege_calcul", Value::Null),
        ("lieu_partie_calcul", Value::Null),
        ("regime_distance_calcul", Value::Null),
        ("type_delai_calcul", Value::Null),
        ("origine_calcul", Value::Null),
        ("origine_calcul", json!("2026-02-30")),
        ("mois_calcul", json!(0)),
        ("mois_calcul", json!(-1)),
        ("siege_calcul", json!("mars")),
        ("lieu_partie_calcul", json!("lune")),
        ("regime_distance_calcul", json!("peut-être")),
        ("role_partie_calcul", json!("témoin")),
        ("date_expedition_calcul", json!("01/12/2026")),
        ("date_remise_calcul", json!("2026-13-01")),
    ] {
        let contexte = format!("{champ} = {valeur}");
        let id = Uuid::now_v7();
        let mut corps = calcul_outre_mer();
        corps[champ] = valeur;
        let (statut, reponse) = banc.creer(id, corps).await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "{contexte} : {reponse}");
        assert_phrase(&reponse, "calcul_", &contexte);
        assert_eq!(banc.ligne(id).await, Value::Null, "{contexte}");
    }
    // Rôle ou dates sans les autres paramètres : un calcul dont on ne sait pas s'il est métropolitain.
    let id = Uuid::now_v7();
    let (statut, reponse) = banc
        .creer(id, json!({ "origine_calcul": "2026-12-01", "mois_calcul": 1, "date_remise_calcul": "2026-12-01" }))
        .await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "{reponse}");
}

#[tokio::test]
async fn un_recalcul_au_point_de_depart_illisible_est_refuse() {
    let banc = Banc::nouveau().await;
    let id = Uuid::now_v7();
    let (statut, reponse) = banc.creer(id, calcul_outre_mer()).await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    let avant = banc.ligne(id).await;
    for origine in ["2026-02-30", "demain", "2026-12-15T08:00:00Z"] {
        let (statut, reponse) = banc
            .modifier(id, origine, json!({ "origine_calcul": origine }))
            .await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "{origine} : {reponse}");
    }
    assert_eq!(banc.ligne(id).await, avant, "rien n'est écrit");
}

#[tokio::test]
async fn un_recalcul_enregistre_l_augmentation_et_la_date_de_notification_dont_il_part() {
    let banc = Banc::nouveau().await;
    let id = Uuid::now_v7();
    let (statut, reponse) = banc.creer(id, calcul_outre_mer()).await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    let mut attendu = banc.ligne(id).await;
    let champs = json!({
        "origine_calcul": "2026-12-15", "debut": "2027-02-15T08:00:00Z", "augmentation_mois": 2,
        "date_expedition_calcul": "2026-12-15"
    });
    let (statut, reponse) = banc.modifier(id, "recalcul", champs.clone()).await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    fusionner(&mut attendu, champs);
    attendu["revision"] = json!(5);
    assert_eq!(banc.ligne(id).await, attendu, "rien d'autre ne change");
    let journal: Vec<String> = sqlx::query_scalar(
        "SELECT champ FROM journal_modifications WHERE enregistrement_id = $1 ORDER BY champ",
    )
    .bind(id)
    .fetch_all(&banc.pool)
    .await
    .expect("journal");
    assert_eq!(
        journal,
        [
            "augmentation_mois",
            "date_expedition_calcul",
            "debut",
            "origine_calcul"
        ]
    );

    for (champ, valeur) in [
        ("augmentation_mois", json!(3)),
        ("date_expedition_calcul", json!("2026-02-30")),
        ("date_remise_calcul", json!("demain")),
    ] {
        let (statut, reponse) = banc.modifier(id, champ, json!({ champ: valeur })).await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "{champ} : {reponse}");
        assert_eq!(banc.ligne(id).await, attendu, "{champ}");
    }

    // Une date de notification s'enlève.
    let (statut, reponse) = banc
        .modifier(id, "sans remise", json!({ "date_remise_calcul": null }))
        .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    assert_eq!(banc.ligne(id).await["date_remise_calcul"], Value::Null);
}
