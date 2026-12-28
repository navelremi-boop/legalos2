//! Mentions d'une facture : identité du cabinet (vendeur), fiche du client (acheteur), date d'émission à Paris,
//! copies figées, régénération identique à l'octet, comparaison du CII aux données en base sur deux cabinets et deux
//! clients. Postgres réel et binaire Typst (variable `TYPST` ou `LEGALOS_TYPST`, comme la CI). Nécessite `DATABASE_URL`.
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::type_complexity)]

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use legalos_api::config::Config;
use legalos_api::identite_cabinet::{libelle_champ, CHAMPS_EXIGES};
use legalos_api::routes::factures::{cii_depuis_base, pdf_depuis_base, valider_a};
use legalos_api::state::AppState;
use legalos_api::{build_app_state, build_router};
use serde_json::{json, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;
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

struct Banc {
    app: axum::Router,
    pool: sqlx::PgPool,
    state: Arc<AppState>,
}

async fn banc() -> Banc {
    ensure_test_env();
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
        app: build_router(state.clone()),
        pool,
        state,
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
        .with_account_name("mentions@cabinet-fictif.example")
        .with_issuer(Some("LEGAL OS"))
        .build()
        .expect("totp");
    totp.generate_current().to_string()
}

async fn jeton(app: &axum::Router, email: &str, appareil: &str) -> String {
    let connexion = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/connexion")
                .header("content-type", "application/json")
                .body(Body::from(
                    json!({ "email": email, "password": DEMO_PASSWORD, "nom_appareil": appareil })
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
    admin: Uuid,
    jeton: String,
    jeton_membre: String,
    membre: Uuid,
}

async fn creer_cabinet(banc: &Banc, nom: &str, serie: Uuid) -> Cabinet {
    let hash = legalos_api::auth::password::hash_password(DEMO_PASSWORD).expect("hash");
    let totp = legalos_api::auth::totp::chiffrer_secret_totp(
        DEMO_TOTP_SECRET_BASE32.as_bytes(),
        b"legalos_demo_chiffrement_32oct!!",
    )
    .expect("totp");
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, $3, TRUE)")
        .bind(id)
        .bind(format!("mentions-{id}"))
        .bind(nom)
        .execute(&banc.pool)
        .await
        .expect("cabinet");
    let mut utilisateurs = Vec::new();
    for (local, role) in [("admin", "administrateur"), ("membre", "collaborateur")] {
        let uid = Uuid::now_v7();
        let email = format!("{local}-{serie}-{id}@cabinet-mentions.example");
        sqlx::query(
            "INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif, role) VALUES ($1, $2, $3, $4, $5, TRUE, $6)",
        )
        .bind(uid)
        .bind(id)
        .bind(&email)
        .bind(&hash)
        .bind(&totp)
        .bind(role)
        .execute(&banc.pool)
        .await
        .expect("utilisateur");
        utilisateurs.push((uid, email));
    }
    let jeton_admin = jeton(&banc.app, &utilisateurs[0].1, "mentions-admin").await;
    let jeton_membre = jeton(&banc.app, &utilisateurs[1].1, "mentions-membre").await;
    Cabinet {
        id,
        admin: utilisateurs[0].0,
        membre: utilisateurs[1].0,
        jeton: jeton_admin,
        jeton_membre,
    }
}

fn identite_complete(cabinet: &str, prefixe: u32, delai: i32) -> Value {
    let s = siren(prefixe);
    json!({
        "denomination": format!("Cabinet {cabinet}"),
        "forme_juridique": "SELARL",
        "siren": s,
        "numero_tva": tva_fr(&s),
        "adresse_ligne": format!("{prefixe} rue du Palais"),
        "code_postal": "75001",
        "ville": "Paris",
        "pays": "FR",
        "iban": iban_fr(&format!("{prefixe:023}")),
        "bic": format!("{}FRPP", cabinet.to_uppercase().chars().take(4).collect::<String>()),
        "delai_paiement_jours": delai,
        "taux_tva_bp": 2_000,
        "mentions_paiement": format!("Pénalités de retard : trois fois le taux d'intérêt légal ({cabinet})."),
    })
}

async fn ecrire_identite(
    banc: &Banc,
    c: &Cabinet,
    cle: &str,
    mut champs: Value,
) -> (StatusCode, Value) {
    let revision: i64 =
        sqlx::query_scalar("SELECT revision FROM identite_cabinet WHERE cabinet_id = $1")
            .bind(c.id)
            .fetch_one(&banc.pool)
            .await
            .expect("révision");
    let objet = champs.as_object_mut().unwrap();
    objet.insert("base_revision".into(), json!(revision));
    objet.insert(
        "idempotence_cle".into(),
        json!(format!("{cle}-{}", Uuid::now_v7())),
    );
    appel(&banc.app, "PATCH", "/cabinet/identite", &c.jeton, champs).await
}

async fn creer_dossier(banc: &Banc, c: &Cabinet) -> Uuid {
    let id = Uuid::now_v7();
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        "/dossiers",
        &c.jeton,
        json!({
            "id": id, "idempotence_cle": format!("dossier-{id}"), "nom": "Dossier d'essai",
            "chemise": "kraft", "juridiction": "TJ de Lyon", "numero_rg": format!("RG{id}"), "restreint": false
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    id
}

struct Fiche<'a> {
    nature: &'a str,
    nom: &'a str,
    prenoms: Option<&'a str>,
    siren: Option<String>,
    tva: Option<String>,
    type_client: &'a str,
    /// (usage, texte de l'adresse)
    adresses: Vec<(&'a str, &'a str)>,
}

async fn creer_contact(banc: &Banc, c: &Cabinet, fiche: &Fiche<'_>) -> Uuid {
    let id = Uuid::now_v7();
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        "/contacts",
        &c.jeton,
        json!({
            "id": id, "idempotence_cle": format!("contact-{id}"), "nature": fiche.nature, "nom": fiche.nom,
            "prenoms": fiche.prenoms, "siren": fiche.siren, "numero_tva": fiche.tva, "type_client": fiche.type_client
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    for (usage, texte) in &fiche.adresses {
        let coordonnee = Uuid::now_v7();
        let (statut, corps) = appel(
            &banc.app,
            "POST",
            &format!("/contacts/{id}/coordonnees"),
            &c.jeton,
            json!({
                "id": coordonnee, "idempotence_cle": format!("coordonnee-{coordonnee}"), "genre": "adresse",
                "usage": usage, "valeur": texte, "principale": true
            }),
        )
        .await;
        assert_eq!(statut, StatusCode::OK, "{corps:?}");
    }
    id
}

async fn designer_client(banc: &Banc, c: &Cabinet, dossier: Uuid, contact: Uuid) {
    let qualite: Uuid =
        sqlx::query_scalar("SELECT id FROM qualites WHERE cabinet_id = $1 AND code = 'client'")
            .bind(c.id)
            .fetch_one(&banc.pool)
            .await
            .expect("qualité client");
    let id = Uuid::now_v7();
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        &format!("/dossiers/{dossier}/intervenants"),
        &c.jeton,
        json!({ "id": id, "idempotence_cle": format!("intervenant-{id}"), "contact_id": contact, "qualite_id": qualite }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
}

fn lignes_standard() -> Value {
    json!([
        { "libelle": "Consultation initiale et analyse du dossier", "nature": "honoraires", "montant_ht_centimes": 25_000 },
        { "libelle": "Droit de plaidoirie", "nature": "debours", "montant_ht_centimes": 1_300 },
        { "libelle": "Frais de reprographie", "nature": "frais", "montant_ht_centimes": 2_050 },
    ])
}

/// Pose le taux de TVA du cabinet s'il manque (jeux d'essai) : le brouillon le lit dans l'identité, plus dans le corps.
async fn assurer_taux_tva(banc: &Banc, cabinet_id: Uuid) {
    sqlx::query(
        "UPDATE identite_cabinet SET taux_tva_bp = 2000 WHERE cabinet_id = $1 AND taux_tva_bp IS NULL",
    )
    .bind(cabinet_id)
    .execute(&banc.pool)
    .await
    .expect("taux de TVA d'essai");
}

async fn brouillon(banc: &Banc, c: &Cabinet, dossier: Uuid, extras: Value) -> Uuid {
    assurer_taux_tva(banc, c.id).await;
    let id = Uuid::now_v7();
    let mut corps = json!({ "id": id, "dossier_id": dossier, "lignes": lignes_standard() });
    for (cle, valeur) in extras.as_object().unwrap() {
        corps
            .as_object_mut()
            .unwrap()
            .insert(cle.clone(), valeur.clone());
    }
    let (statut, reponse) = appel(&banc.app, "POST", "/factures", &c.jeton, corps).await;
    assert_eq!(statut, StatusCode::OK, "{reponse:?}");
    id
}

async fn valider(banc: &Banc, c: &Cabinet, id: Uuid) -> (StatusCode, Value) {
    appel(
        &banc.app,
        "POST",
        &format!("/factures/{id}/valider"),
        &c.jeton,
        json!({}),
    )
    .await
}

fn message(corps: &Value) -> String {
    corps["message"].as_str().unwrap_or_default().to_owned()
}

/// Texte de la n-ième balise `<nom>` (0 pour la première).
fn balise(xml: &str, nom: &str, n: usize) -> String {
    let ouvrante = format!("<{nom}>");
    let fermante = format!("</{nom}>");
    let mut depart = 0;
    for _ in 0..=n {
        depart = xml[depart..].find(&ouvrante).expect(nom) + depart + ouvrante.len();
    }
    let fin = xml[depart..].find(&fermante).expect(nom) + depart;
    xml[depart..fin].to_owned()
}

fn echapper(texte: &str) -> String {
    texte
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn instant(texte: &str) -> OffsetDateTime {
    OffsetDateTime::parse(texte, &Rfc3339).expect("instant")
}

// ---------- identité du cabinet : API ----------

#[tokio::test]
async fn l_identite_du_cabinet_se_lit_par_tous_s_ecrit_par_l_administrateur_et_se_controle() {
    let banc = banc().await;
    let serie = Uuid::now_v7();
    let c = creer_cabinet(&banc, "Cabinet identité", serie).await;
    let autre = creer_cabinet(&banc, "Autre cabinet", serie).await;

    // Vide au départ, un membre la lit ; chaque champ exigé est nommé.
    let (statut, vide) = appel(
        &banc.app,
        "GET",
        "/cabinet/identite",
        &c.jeton_membre,
        json!({}),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{vide:?}");
    assert_eq!(vide["complete"], false);
    assert_eq!(vide["revision"], 1);
    assert_eq!(
        vide["champs_manquants"].as_array().unwrap().len(),
        CHAMPS_EXIGES.len()
    );
    assert!(vide["iban"].is_null() && vide["denomination"].is_null());

    // Un collaborateur ne l'écrit pas ; un jeton absent non plus.
    let corps =
        json!({ "base_revision": 1, "idempotence_cle": "membre-1", "denomination": "Intrus" });
    let (statut, _) = appel(
        &banc.app,
        "PATCH",
        "/cabinet/identite",
        &c.jeton_membre,
        corps,
    )
    .await;
    assert_eq!(statut, StatusCode::FORBIDDEN);

    // Contrôles refaits par l'API, messages en français.
    let s = siren(30_000_001);
    for (nom, champs, attendu) in [
        ("siren", json!({ "siren": "123456789" }), "SIREN invalide."),
        (
            "tva-cle",
            json!({ "numero_tva": "FR00100000009" }),
            "Numéro de TVA invalide.",
        ),
        (
            "tva-forme",
            json!({ "numero_tva": "1234" }),
            "Numéro de TVA invalide.",
        ),
        (
            "iban",
            json!({ "iban": format!("{}7", iban_fr(&format!("{:023}", 5))) }),
            "IBAN invalide.",
        ),
        ("bic", json!({ "bic": "PSSTFRP" }), "BIC invalide."),
        ("pays", json!({ "pays": "France" }), "Pays invalide"),
        (
            "delai",
            json!({ "delai_paiement_jours": 366 }),
            "Délai de paiement invalide",
        ),
        (
            "postal",
            json!({ "pays": "FR", "code_postal": "7500" }),
            "Code postal invalide",
        ),
    ] {
        let (statut, reponse) = ecrire_identite(&banc, &c, nom, champs).await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "{nom} : {reponse:?}");
        assert!(message(&reponse).contains(attendu), "{nom} : {reponse:?}");
    }
    let (statut, _) = ecrire_identite(&banc, &c, "vide", json!({})).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "corps sans champ");
    let (_, apres_refus) = appel(&banc.app, "GET", "/cabinet/identite", &c.jeton, json!({})).await;
    assert_eq!(apres_refus["revision"], 1, "un refus ne change rien");

    // Écriture complète : espaces et casse normalisés, indicateur « complète ».
    let mut champs = identite_complete("Exemple", 30_000_001, 30);
    champs["siren"] = json!(format!(" {} {} ", &s[..3], &s[3..]));
    champs["bic"] = json!("psstfrppxxx");
    champs["pays"] = json!("fr");
    let cle = format!("complete-{}", Uuid::now_v7());
    let mut corps = champs.clone();
    corps["base_revision"] = json!(1);
    corps["idempotence_cle"] = json!(cle);
    let (statut, ecrite) = appel(
        &banc.app,
        "PATCH",
        "/cabinet/identite",
        &c.jeton,
        corps.clone(),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{ecrite:?}");
    assert_eq!(ecrite["complete"], true);
    assert_eq!(ecrite["siren"], s);
    assert_eq!(ecrite["bic"], "PSSTFRPPXXX");
    assert_eq!(ecrite["pays"], "FR");
    assert_eq!(ecrite["champs_manquants"].as_array().unwrap().len(), 0);
    let revision = ecrite["revision"].as_i64().unwrap();
    assert!(revision > 1);
    // Rejeu par la même clé : sans effet ; mêmes valeurs sous une autre clé : sans effet non plus.
    let (statut, rejeu) = appel(
        &banc.app,
        "PATCH",
        "/cabinet/identite",
        &c.jeton,
        corps.clone(),
    )
    .await;
    assert_eq!(statut, StatusCode::OK);
    assert_eq!(rejeu["revision"], revision);
    corps["idempotence_cle"] = json!(format!("{cle}-bis"));
    let (_, memes) = appel(&banc.app, "PATCH", "/cabinet/identite", &c.jeton, corps).await;
    assert_eq!(memes["revision"], revision);

    // Effacer un champ le rend de nouveau manquant ; le membre lit l'état.
    let (statut, efface) =
        ecrire_identite(&banc, &c, "efface", json!({ "iban": null, "ville": "  " })).await;
    assert_eq!(statut, StatusCode::OK, "{efface:?}");
    assert_eq!(efface["complete"], false);
    let manquants: Vec<String> = efface["champs_manquants"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["champ"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(manquants, vec!["ville", "iban"]);
    assert_eq!(efface["champs_manquants"][1]["libelle"], "IBAN");

    // L'autre cabinet n'est pas touché, et le journal synchronisé ne reçoit jamais l'IBAN.
    let (_, intact) = appel(
        &banc.app,
        "GET",
        "/cabinet/identite",
        &autre.jeton,
        json!({}),
    )
    .await;
    assert_eq!(intact["revision"], 1);
    assert!(intact["denomination"].is_null());
    let journal: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM journal_modifications WHERE cabinet_id = $1 AND table_cible = 'identite_cabinet'",
    )
    .bind(c.id)
    .fetch_one(&banc.pool)
    .await
    .unwrap();
    assert_eq!(journal, 0, "l'IBAN ne passe pas par le journal synchronisé");
    let _ = (c.admin, c.membre, autre.admin);
}

/// Le flux d'identité s'exécute tel quel contre Postgres : dénomination et indicateur seulement, jamais d'IBAN.
#[tokio::test]
async fn le_flux_d_identite_ne_porte_ni_iban_ni_bic() {
    let banc = banc().await;
    let serie = Uuid::now_v7();
    let c = creer_cabinet(&banc, "Cabinet flux", serie).await;
    let autre = creer_cabinet(&banc, "Cabinet flux bis", serie).await;
    let (statut, _) =
        ecrire_identite(&banc, &c, "flux", identite_complete("Flux", 30_000_002, 15)).await;
    assert_eq!(statut, StatusCode::OK);
    let yaml = include_str!("../../../instance/powersync/sync-config.yaml");
    let debut = yaml
        .find("  identite_cabinet_cabinet:")
        .expect("flux identite_cabinet_cabinet");
    let requete = yaml[debut..]
        .lines()
        .find_map(|l| l.trim().strip_prefix("query: "))
        .expect("requête du flux")
        .replace("auth.parameter('cabinet_id')", "$1");
    use sqlx::{Column, Row};
    let lignes = sqlx::query(&requete)
        .bind(c.id.to_string())
        .fetch_all(&banc.pool)
        .await
        .expect("le flux s'exécute");
    assert_eq!(
        lignes.len(),
        1,
        "une seule ligne : celle du cabinet du jeton"
    );
    let mut noms: Vec<String> = lignes[0]
        .columns()
        .iter()
        .map(|col| col.name().to_owned())
        .collect();
    noms.sort();
    assert_eq!(
        noms,
        vec!["cabinet_id", "complete", "denomination", "id", "revision"]
    );
    assert_eq!(lignes[0].get::<i32, _>("complete"), 1);
    assert_eq!(lignes[0].get::<String, _>("denomination"), "Cabinet Flux");
    let autre_ligne = sqlx::query(&requete)
        .bind(autre.id.to_string())
        .fetch_all(&banc.pool)
        .await
        .unwrap();
    assert_eq!(autre_ligne[0].get::<i32, _>("complete"), 0);
    // Le flux des factures porte la date et l'objet, et se synchronise sans erreur.
    let debut = yaml
        .find("  factures_publics:")
        .expect("flux factures_publics");
    let requete = yaml[debut..]
        .lines()
        .find_map(|l| l.trim().strip_prefix("query: "))
        .expect("requête du flux")
        .replace("auth.parameter('cabinet_id')", "$1");
    let lignes = sqlx::query(&requete)
        .bind(c.id.to_string())
        .fetch_all(&banc.pool)
        .await
        .expect("flux factures");
    assert!(lignes.is_empty());
    for colonne in ["objet", "date_emission", "date_echeance"] {
        assert!(
            requete.contains(colonne),
            "{colonne} dans le flux des factures"
        );
    }
}

// ---------- création : taux de TVA du cabinet ----------

#[tokio::test]
async fn la_creation_refuse_sans_taux_de_tva_du_cabinet() {
    let banc = banc().await;
    let c = creer_cabinet(&banc, "Cabinet sans taux", Uuid::now_v7()).await;
    let dossier = creer_dossier(&banc, &c).await;
    let (statut, refus) = appel(
        &banc.app,
        "POST",
        "/factures",
        &c.jeton,
        json!({
            "id": Uuid::now_v7(),
            "dossier_id": dossier,
            "lignes": lignes_standard(),
            // Un taux dans le corps ne suffit plus : il doit être dans l'identité.
            "taux_tva_bp": 2_000,
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "{refus:?}");
    let texte = message(&refus);
    assert!(texte.contains("taux de TVA"), "{texte}");
    assert!(texte.contains("Réglages"), "{texte}");
    assert!(texte.contains("Identité du cabinet"), "{texte}");
}

// ---------- validation : refus, puis acceptation ----------

#[tokio::test]
async fn la_validation_est_refusee_tant_qu_une_mention_manque_et_ne_consomme_aucun_numero() {
    let banc = banc().await;
    let serie = Uuid::now_v7();
    let c = creer_cabinet(&banc, "Cabinet refus", serie).await;
    let dossier = creer_dossier(&banc, &c).await;
    let client = creer_contact(
        &banc,
        &c,
        &Fiche {
            nature: "morale",
            nom: "Société Cerise",
            prenoms: None,
            siren: Some(siren(40_000_001)),
            tva: Some(tva_fr(&siren(40_000_001))),
            type_client: "professionnel",
            adresses: vec![("siege", "12 avenue Foch\n69006 Lyon")],
        },
    )
    .await;
    designer_client(&banc, &c, dossier, client).await;
    let facture = brouillon(&banc, &c, dossier, json!({})).await;
    // Le brouillon pose un taux d'essai pour pouvoir créer la facture : on l'efface pour l'essai « identité vide ».
    sqlx::query("UPDATE identite_cabinet SET taux_tva_bp = NULL WHERE cabinet_id = $1")
        .bind(c.id)
        .execute(&banc.pool)
        .await
        .expect("effacer le taux");

    // Identité vide : tous les champs exigés sont nommés, aucun nom de client.
    let (statut, refus) = valider(&banc, &c, facture).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "{refus:?}");
    let texte = message(&refus);
    for champ in CHAMPS_EXIGES {
        assert!(
            texte.contains(libelle_champ(champ)),
            "{champ} absent de : {texte}"
        );
    }
    assert!(!texte.contains("Cerise"), "{texte}");
    // Identité partielle : seuls les champs encore absents sont nommés.
    let partielle = identite_complete("Refus", 40_000_002, 30);
    let mut moitie = partielle.clone();
    for champ in ["iban", "bic", "delai_paiement_jours", "taux_tva_bp"] {
        moitie.as_object_mut().unwrap().remove(champ);
    }
    let (statut, _) = ecrire_identite(&banc, &c, "moitie", moitie).await;
    assert_eq!(statut, StatusCode::OK);
    let (statut, refus) = valider(&banc, &c, facture).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST);
    let texte = message(&refus);
    for present in ["IBAN", "BIC", "délai de paiement", "taux de TVA"] {
        assert!(texte.contains(present), "{present} : {texte}");
    }
    for absent in ["dénomination", "SIREN", "adresse"] {
        assert!(!texte.contains(absent), "{absent} : {texte}");
    }
    let (statut, _) = ecrire_identite(&banc, &c, "reste", partielle).await;
    assert_eq!(statut, StatusCode::OK);

    // Fiche du client incomplète : refus nommant les champs, sans consommer de numéro.
    let sans_tva = creer_contact(
        &banc,
        &c,
        &Fiche {
            nature: "morale",
            nom: "Société Sans TVA",
            prenoms: None,
            siren: Some(siren(40_000_003)),
            tva: None,
            type_client: "professionnel",
            adresses: vec![("siege", "3 rue Neuve 75002 Paris")],
        },
    )
    .await;
    let sans_adresse = creer_contact(
        &banc,
        &c,
        &Fiche {
            nature: "morale",
            nom: "Société Sans Adresse",
            prenoms: None,
            siren: Some(siren(40_000_004)),
            tva: Some(tva_fr(&siren(40_000_004))),
            type_client: "professionnel",
            adresses: vec![("correspondance", "5 rue Ignorée 75003 Paris")],
        },
    )
    .await;
    let adresse_illisible = creer_contact(
        &banc,
        &c,
        &Fiche {
            nature: "physique",
            nom: "Durand",
            prenoms: Some("Alice"),
            siren: None,
            tva: None,
            type_client: "particulier",
            adresses: vec![("domicile", "quelque part à Lyon")],
        },
    )
    .await;
    for (contact, type_client, attendus, interdits) in [
        (
            sans_tva,
            "professionnel",
            vec!["numéro de TVA intracommunautaire"],
            vec!["SIREN", "adresse"],
        ),
        (
            sans_adresse,
            "professionnel",
            vec!["adresse de facturation"],
            vec!["SIREN", "TVA"],
        ),
        (
            adresse_illisible,
            "particulier",
            vec!["adresse de facturation"],
            vec!["TVA", "SIREN"],
        ),
    ] {
        let f = brouillon(
            &banc,
            &c,
            dossier,
            json!({ "contact_id": contact, "type_client": type_client }),
        )
        .await;
        let (statut, refus) = valider(&banc, &c, f).await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "{refus:?}");
        let texte = message(&refus);
        for attendu in attendus {
            assert!(texte.contains(attendu), "{attendu} : {texte}");
        }
        for interdit in interdits {
            assert!(!texte.contains(interdit), "{interdit} : {texte}");
        }
        for nom in ["Sans TVA", "Sans Adresse", "Durand", "Alice"] {
            assert!(
                !texte.contains(nom),
                "aucun nom de client dans l'erreur : {texte}"
            );
        }
    }
    // Type de client discordant : refus à la création et à la validation.
    assurer_taux_tva(&banc, c.id).await;
    let (statut, refus) = appel(
        &banc.app,
        "POST",
        "/factures",
        &c.jeton,
        json!({ "id": Uuid::now_v7(), "dossier_id": dossier, "lignes": lignes_standard(),
                "contact_id": client, "type_client": "particulier" }),
    )
    .await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "{refus:?}");
    let discordante = brouillon(&banc, &c, dossier, json!({ "type_client": "particulier" })).await;
    let (statut, refus) = valider(&banc, &c, discordante).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST);
    assert!(message(&refus).contains("type de client"), "{refus:?}");

    // Dossier sans client, puis avec deux clients : refus explicites.
    let sans_client = creer_dossier(&banc, &c).await;
    let f = brouillon(&banc, &c, sans_client, json!({})).await;
    let (statut, refus) = valider(&banc, &c, f).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST);
    assert!(message(&refus).contains("aucun client"), "{refus:?}");
    let deux_clients = creer_dossier(&banc, &c).await;
    designer_client(&banc, &c, deux_clients, client).await;
    designer_client(&banc, &c, deux_clients, sans_tva).await;
    let f = brouillon(&banc, &c, deux_clients, json!({})).await;
    let (statut, refus) = valider(&banc, &c, f).await;
    assert_eq!(statut, StatusCode::BAD_REQUEST);
    assert!(message(&refus).contains("plusieurs clients"), "{refus:?}");

    // Aucun refus n'a consommé de numéro : la première facture valide porte le numéro 1.
    let (statut, validee) = valider(&banc, &c, facture).await;
    assert_eq!(statut, StatusCode::OK, "{validee:?}");
    assert_eq!(validee["numero"], 1);
    assert_eq!(validee["statut"], "validee");
    assert!(validee["date_emission"].as_str().unwrap().len() == 10);
    let (statut, rejeu) = valider(&banc, &c, facture).await;
    assert_eq!(statut, StatusCode::OK);
    assert_eq!(rejeu["numero"], 1);
    assert_eq!(rejeu["date_emission"], validee["date_emission"]);
    // La base refuse de modifier la date et l'objet d'une facture validée, et de défaire les copies figées.
    for sql in [
        "UPDATE factures SET date_emission = date_emission + 1 WHERE id = $1",
        "UPDATE factures SET date_echeance = date_echeance + 1 WHERE id = $1",
        "UPDATE factures SET objet = 'autre' WHERE id = $1",
        "UPDATE facture_mentions SET deja_paye_centimes = 1 WHERE facture_id = $1",
        "DELETE FROM facture_mentions WHERE facture_id = $1",
    ] {
        assert!(
            sqlx::query(sql)
                .bind(facture)
                .execute(&banc.pool)
                .await
                .is_err(),
            "la base doit refuser : {sql}"
        );
    }
}

// ---------- date d'émission à Paris, échéance ----------

#[tokio::test]
async fn la_date_d_emission_est_la_date_de_paris_et_l_echeance_suit_le_delai() {
    let banc = banc().await;
    let c = creer_cabinet(&banc, "Cabinet dates", Uuid::now_v7()).await;
    let (statut, _) =
        ecrire_identite(&banc, &c, "id", identite_complete("Dates", 50_000_001, 30)).await;
    assert_eq!(statut, StatusCode::OK);
    let dossier = creer_dossier(&banc, &c).await;
    let client = creer_contact(
        &banc,
        &c,
        &Fiche {
            nature: "physique",
            nom: "Lefèvre",
            prenoms: Some("Hugo"),
            siren: None,
            tva: None,
            type_client: "particulier",
            adresses: vec![("domicile", "9 rue des Fleurs 44000 Nantes")],
        },
    )
    .await;
    designer_client(&banc, &c, dossier, client).await;
    // (instant UTC, date de Paris attendue, échéance attendue)
    for (utc, paris, echeance) in [
        ("2026-12-31T23:30:00Z", "2027-01-01", "2027-01-31"),
        ("2026-12-31T22:59:59Z", "2026-12-31", "2027-01-30"),
        ("2026-07-14T21:59:59Z", "2026-07-14", "2026-08-13"),
        ("2026-07-14T22:00:00Z", "2026-07-15", "2026-08-14"),
        ("2026-03-29T00:30:00Z", "2026-03-29", "2026-04-28"),
    ] {
        let id = brouillon(&banc, &c, dossier, json!({ "type_client": "particulier" })).await;
        let validee = valider_a(&banc.state, c.id, c.admin, id, instant(utc))
            .await
            .expect("validation");
        assert_eq!(
            validee.date_emission.as_deref(),
            Some(paris),
            "émission de {utc}"
        );
        assert_eq!(
            validee.date_echeance.as_deref(),
            Some(echeance),
            "échéance de {utc}"
        );
        let cii = cii_depuis_base(&banc.pool, id).await.expect("cii");
        let compact = paris.replace('-', "");
        assert!(
            cii.contains(&format!(
                "<udt:DateTimeString format=\"102\">{compact}</udt:DateTimeString>"
            )),
            "le CII porte la date d'émission {paris}"
        );
        assert!(
            cii.contains(&echeance.replace('-', "")),
            "le CII porte l'échéance {echeance}"
        );
    }
}

// ---------- CII et PDF comparés à la base, deux cabinets, deux clients chacun ----------

struct Scenario {
    cabinet: Cabinet,
    nom: &'static str,
    prefixe: u32,
    delai: i32,
}

#[tokio::test]
async fn le_cii_reprend_les_donnees_de_la_base_pour_deux_cabinets_et_deux_clients_et_se_regenere_a_l_octet(
) {
    let banc = banc().await;
    let serie = Uuid::now_v7();
    let scenarios = [
        Scenario {
            cabinet: creer_cabinet(&banc, "Cabinet Alpha", serie).await,
            nom: "Alpha",
            prefixe: 60_000_001,
            delai: 30,
        },
        Scenario {
            cabinet: creer_cabinet(&banc, "Cabinet Bravo", serie).await,
            nom: "Bravo",
            prefixe: 70_000_001,
            delai: 45,
        },
    ];
    let mut cii_par_facture: Vec<(Uuid, String, Uuid)> = Vec::new();
    for (indice, s) in scenarios.iter().enumerate() {
        let (statut, _) = ecrire_identite(
            &banc,
            &s.cabinet,
            "id",
            identite_complete(s.nom, s.prefixe, s.delai),
        )
        .await;
        assert_eq!(statut, StatusCode::OK);
        let siren_client = siren(s.prefixe + 500);
        let adresses_pro: Vec<(&str, &str)> = if indice == 0 {
            vec![
                ("siege", "1 place Bellecour 69002 Lyon"),
                (
                    "facturation",
                    "Service comptabilité\n8 rue Neuve\n69003 Lyon",
                ),
            ]
        } else {
            vec![("siege", "4 quai des Chartrons, 33000 Bordeaux, France")]
        };
        let adresse_particulier = if indice == 0 {
            "7 rue des Lilas\n33000 Bordeaux"
        } else {
            "21 impasse du Moulin 35000 Rennes"
        };
        let professionnel = creer_contact(
            &banc,
            &s.cabinet,
            &Fiche {
                nature: "morale",
                nom: if indice == 0 {
                    "Société Cerise & Fils"
                } else {
                    "SAS Prune <Sud>"
                },
                prenoms: None,
                siren: Some(siren_client.clone()),
                tva: Some(tva_fr(&siren_client)),
                type_client: "professionnel",
                adresses: adresses_pro,
            },
        )
        .await;
        let particulier = creer_contact(
            &banc,
            &s.cabinet,
            &Fiche {
                nature: "physique",
                nom: if indice == 0 { "Martin" } else { "Lambert" },
                prenoms: Some(if indice == 0 { "Camille" } else { "Julie" }),
                siren: None,
                tva: None,
                type_client: "particulier",
                adresses: vec![("domicile", adresse_particulier)],
            },
        )
        .await;
        for (client, objet) in [
            (professionnel, "Assistance contentieuse #1 {lot}"),
            (particulier, "Divorce — *convention*"),
        ] {
            let dossier = creer_dossier(&banc, &s.cabinet).await;
            designer_client(&banc, &s.cabinet, dossier, client).await;
            let id = brouillon(&banc, &s.cabinet, dossier, json!({ "objet": objet })).await;
            let (statut, validee) = valider(&banc, &s.cabinet, id).await;
            assert_eq!(statut, StatusCode::OK, "{validee:?}");
            assert_eq!(validee["objet"], objet);
            cii_par_facture.push((id, s.nom.to_owned(), client));
        }
    }

    for (id, cabinet_nom, client) in &cii_par_facture {
        let (id, client) = (*id, *client);
        let cabinet_id: Uuid = sqlx::query_scalar("SELECT cabinet_id FROM factures WHERE id = $1")
            .bind(id)
            .fetch_one(&banc.pool)
            .await
            .unwrap();
        // Valeurs lues en base, jamais celles qui ont servi à les écrire.
        let vendeur: (String, String, String, String, String, String, String, String, String, String, i32, Option<String>) =
            sqlx::query_as(
                "SELECT denomination, forme_juridique, siren, numero_tva, adresse_ligne, code_postal, ville, pays, iban, bic, delai_paiement_jours, mentions_paiement FROM identite_cabinet WHERE cabinet_id = $1",
            )
            .bind(cabinet_id)
            .fetch_one(&banc.pool)
            .await
            .unwrap();
        let acheteur: (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            String,
        ) = sqlx::query_as(
            "SELECT nom, prenoms, siren, numero_tva, type_client FROM contacts WHERE id = $1",
        )
        .bind(client)
        .fetch_one(&banc.pool)
        .await
        .unwrap();
        let adresse_facturation: Option<String> = sqlx::query_scalar(
            "SELECT valeur FROM contact_coordonnees WHERE contact_id = $1 AND usage = 'facturation'",
        )
        .bind(client)
        .fetch_optional(&banc.pool)
        .await
        .unwrap();
        let (numero, ht, tva, ttc, objet, emission, echeance): (i64, i64, i64, i64, Option<String>, String, String) =
            sqlx::query_as(
                "SELECT numero, montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, objet, to_char(date_emission, 'YYYYMMDD'), to_char(date_echeance, 'YYYYMMDD') FROM factures WHERE id = $1",
            )
            .bind(id)
            .fetch_one(&banc.pool)
            .await
            .unwrap();
        let lignes: Vec<(String, String, i64)> = sqlx::query_as(
            "SELECT libelle, nature, montant_ht_centimes FROM facture_lignes WHERE facture_id = $1 ORDER BY rang",
        )
        .bind(id)
        .fetch_all(&banc.pool)
        .await
        .unwrap();
        let artefact: (String, Vec<u8>) = sqlx::query_as(
            "SELECT cii_xml, pdf_octets FROM facture_artefacts WHERE facture_id = $1",
        )
        .bind(id)
        .fetch_one(&banc.pool)
        .await
        .unwrap();
        let cii = artefact.0;
        let euros = |c: i64| format!("{}.{:02}", c / 100, c % 100);

        // Vendeur.
        assert_eq!(balise(&cii, "ram:ID", 1), numero.to_string());
        assert_eq!(
            balise(&cii, "ram:Name", lignes.len()),
            echapper(&vendeur.0),
            "dénomination du vendeur ({cabinet_nom})"
        );
        for attendu in [
            format!(
                "<ram:Description>{}</ram:Description>",
                echapper(&vendeur.1)
            ),
            format!("<ram:ID schemeID=\"0002\">{}</ram:ID>", vendeur.2),
            format!("<ram:ID schemeID=\"VA\">{}</ram:ID>", vendeur.3),
            format!("<ram:LineOne>{}</ram:LineOne>", echapper(&vendeur.4)),
            format!("<ram:PostcodeCode>{}</ram:PostcodeCode>", vendeur.5),
            format!("<ram:CityName>{}</ram:CityName>", vendeur.6),
            format!("<ram:CountryID>{}</ram:CountryID>", vendeur.7),
            format!("<ram:IBANID>{}</ram:IBANID>", vendeur.8),
            format!("<ram:BICID>{}</ram:BICID>", vendeur.9),
            format!(
                "<ram:Description>{}</ram:Description>",
                echapper(vendeur.11.as_deref().unwrap())
            ),
        ] {
            assert!(cii.contains(&attendu), "vendeur : {attendu}\n{cii}");
        }
        // Acheteur : dénomination, identifiants et adresse viennent de la fiche, rien du vendeur ni de l'autre cabinet.
        let nom_acheteur = match &acheteur.1 {
            Some(prenoms) => format!("{prenoms} {}", acheteur.0),
            None => acheteur.0.clone(),
        };
        let acheteur_xml = &cii[cii.find("<ram:BuyerTradeParty>").unwrap()
            ..cii.find("</ram:BuyerTradeParty>").unwrap()];
        assert!(
            acheteur_xml.contains(&format!("<ram:Name>{}</ram:Name>", echapper(&nom_acheteur))),
            "{acheteur_xml}"
        );
        match acheteur.4.as_str() {
            "professionnel" => {
                assert!(acheteur_xml.contains(&format!(
                    "<ram:ID schemeID=\"0002\">{}</ram:ID>",
                    acheteur.2.as_ref().unwrap()
                )));
                assert!(acheteur_xml.contains(&format!(
                    "<ram:ID schemeID=\"VA\">{}</ram:ID>",
                    acheteur.3.as_ref().unwrap()
                )));
            }
            _ => {
                assert!(
                    !acheteur_xml.contains("schemeID=\"VA\""),
                    "un particulier ne porte pas de n° de TVA"
                );
                assert!(!acheteur_xml.contains("schemeID=\"0002\""));
            }
        }
        if let Some(adresse) = adresse_facturation {
            assert!(adresse.contains("Service comptabilité"));
            assert!(
                acheteur_xml
                    .contains("<ram:LineOne>Service comptabilité, 8 rue Neuve</ram:LineOne>"),
                "{acheteur_xml}"
            );
            assert!(acheteur_xml.contains("<ram:PostcodeCode>69003</ram:PostcodeCode>"));
            assert!(acheteur_xml.contains("<ram:CityName>Lyon</ram:CityName>"));
        }
        let autre_cabinet = cii_par_facture
            .iter()
            .find(|(_, n, _)| n != cabinet_nom)
            .unwrap()
            .1
            .clone();
        let autre_siren: String = sqlx::query_scalar(
            "SELECT siren FROM identite_cabinet WHERE cabinet_id = (SELECT id FROM cabinets WHERE nom = $1 ORDER BY cree_le DESC LIMIT 1)",
        )
        .bind(format!("Cabinet {autre_cabinet}"))
        .fetch_one(&banc.pool)
        .await
        .unwrap();
        assert!(
            !cii.contains(&autre_siren),
            "le CII d'un cabinet ne porte rien de l'autre"
        );
        // Dates, lignes dans l'ordre, totaux.
        assert!(cii.contains(&format!(
            "<udt:DateTimeString format=\"102\">{emission}</udt:DateTimeString>"
        )));
        assert!(cii.contains(&format!(
            "<udt:DateTimeString format=\"102\">{echeance}</udt:DateTimeString>"
        )));
        let mut curseur = 0;
        for (rang, (libelle, _nature, montant)) in lignes.iter().enumerate() {
            let attendu = format!("<ram:Name>{}</ram:Name>", echapper(libelle));
            let position = cii[curseur..].find(&attendu);
            assert!(position.is_some(), "ligne {libelle} dans l'ordre");
            curseur += position.unwrap();
            assert!(cii.contains(&format!("<ram:LineID>{}</ram:LineID>", rang + 1)));
            assert!(cii.contains(&format!(
                "<ram:LineTotalAmount>{}</ram:LineTotalAmount>",
                euros(*montant)
            )));
        }
        assert!(!cii.contains("Débours fictifs") && !cii.contains("Honoraires fictifs"));
        assert!(cii.contains(&format!(
            "<ram:TaxBasisTotalAmount>{}</ram:TaxBasisTotalAmount>",
            euros(ht)
        )));
        assert!(cii.contains(&format!(
            "<ram:TaxTotalAmount currencyID=\"EUR\">{}</ram:TaxTotalAmount>",
            euros(tva)
        )));
        assert!(cii.contains(&format!(
            "<ram:GrandTotalAmount>{}</ram:GrandTotalAmount>",
            euros(ttc)
        )));
        assert_eq!(ht, 25_000 + 1_300 + 2_050);
        assert_eq!(tva, 5_410, "TVA sur 25 000 + 2 050 centimes, hors débours");
        assert!(objet.is_some());

        // Régénération : même texte, mêmes octets, avant et après modification de l'identité et de la fiche.
        assert_eq!(
            cii_depuis_base(&banc.pool, id).await.unwrap(),
            cii,
            "CII régénéré identique"
        );
        let pdf_a = pdf_depuis_base(&banc.pool, id).await.unwrap();
        let pdf_b = pdf_depuis_base(&banc.pool, id).await.unwrap();
        assert_eq!(
            pdf_a, pdf_b,
            "deux générations successives du PDF : mêmes octets"
        );
        assert_eq!(
            pdf_a, artefact.1,
            "le PDF régénéré est celui de la validation"
        );
    }

    // Après changement de l'identité du cabinet et de la fiche du client, la régénération relit les copies figées.
    let (id, nom, client) = &cii_par_facture[0];
    let cabinet = &scenarios
        .iter()
        .find(|s| s.nom == nom.as_str())
        .unwrap()
        .cabinet;
    let avant = cii_depuis_base(&banc.pool, *id).await.unwrap();
    let pdf_avant = pdf_depuis_base(&banc.pool, *id).await.unwrap();
    let (statut, _) = ecrire_identite(
        &banc,
        cabinet,
        "changement",
        json!({ "denomination": "Cabinet Renommé", "iban": iban_fr(&format!("{:023}", 99)), "adresse_ligne": "99 boulevard Nouveau" }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK);
    sqlx::query("UPDATE contacts SET nom = 'Nom changé' WHERE id = $1")
        .bind(client)
        .execute(&banc.pool)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE contact_coordonnees SET valeur = '1 rue Autre 75008 Paris' WHERE contact_id = $1",
    )
    .bind(client)
    .execute(&banc.pool)
    .await
    .unwrap();
    assert_eq!(cii_depuis_base(&banc.pool, *id).await.unwrap(), avant);
    assert_eq!(pdf_depuis_base(&banc.pool, *id).await.unwrap(), pdf_avant);
    assert!(!avant.contains("Cabinet Renommé") && !avant.contains("Nom changé"));
    // La facture suivante, elle, prend l'identité courante.
    let dossier = creer_dossier(&banc, cabinet).await;
    let suivante_client = creer_contact(
        &banc,
        cabinet,
        &Fiche {
            nature: "physique",
            nom: "Perrin",
            prenoms: Some("Luc"),
            siren: None,
            tva: None,
            type_client: "particulier",
            adresses: vec![("domicile", "2 rue Basse 13001 Marseille")],
        },
    )
    .await;
    designer_client(&banc, cabinet, dossier, suivante_client).await;
    let suivante = brouillon(&banc, cabinet, dossier, json!({})).await;
    let (statut, corps) = valider(&banc, cabinet, suivante).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let cii = cii_depuis_base(&banc.pool, suivante).await.unwrap();
    assert!(cii.contains("Cabinet Renommé") && cii.contains("99 boulevard Nouveau"));
}

// ---------- avoir, fusion ----------

#[tokio::test]
async fn un_avoir_garde_les_identites_de_la_facture_et_la_fusion_laisse_les_factures_validees() {
    let banc = banc().await;
    let c = creer_cabinet(&banc, "Cabinet avoir", Uuid::now_v7()).await;
    let (statut, _) =
        ecrire_identite(&banc, &c, "id", identite_complete("Avoir", 80_000_001, 20)).await;
    assert_eq!(statut, StatusCode::OK);
    let dossier = creer_dossier(&banc, &c).await;
    let s = siren(80_000_501);
    let client = creer_contact(
        &banc,
        &c,
        &Fiche {
            nature: "morale",
            nom: "Société Mûre",
            prenoms: None,
            siren: Some(s.clone()),
            tva: Some(tva_fr(&s)),
            type_client: "professionnel",
            adresses: vec![("siege", "15 cours Mirabeau 13100 Aix-en-Provence")],
        },
    )
    .await;
    designer_client(&banc, &c, dossier, client).await;
    let facture = brouillon(
        &banc,
        &c,
        dossier,
        json!({ "objet": "Honoraires de plaidoirie" }),
    )
    .await;
    let (statut, validee) = valider(&banc, &c, facture).await;
    assert_eq!(statut, StatusCode::OK, "{validee:?}");
    // L'identité du cabinet change avant l'avoir : l'avoir garde celle de la facture.
    let (statut, _) = ecrire_identite(
        &banc,
        &c,
        "renom",
        json!({ "denomination": "Cabinet Renommé" }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK);
    let avoir = Uuid::now_v7();
    let (statut, a) = appel(
        &banc.app,
        "POST",
        &format!("/factures/{facture}/avoir"),
        &c.jeton,
        json!({ "id": avoir }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{a:?}");
    assert_eq!(a["objet"], "Honoraires de plaidoirie");
    assert_eq!(
        a["date_echeance"], a["date_emission"],
        "un avoir ne se règle pas"
    );
    let cii = cii_depuis_base(&banc.pool, avoir).await.unwrap();
    assert!(cii.contains("<ram:TypeCode>381</ram:TypeCode>"));
    assert!(cii.contains(&format!(
        "<ram:IssuerAssignedID>{}</ram:IssuerAssignedID>",
        validee["numero"]
    )));
    assert!(cii.contains("Cabinet Avoir") && !cii.contains("Cabinet Renommé"));
    assert!(cii.contains("Société Mûre") && cii.contains("13100"));
    let ordre_origine: Vec<String> = sqlx::query_scalar(
        "SELECT libelle FROM facture_lignes WHERE facture_id = $1 ORDER BY rang",
    )
    .bind(facture)
    .fetch_all(&banc.pool)
    .await
    .unwrap();
    let ordre_avoir: Vec<String> = sqlx::query_scalar(
        "SELECT libelle FROM facture_lignes WHERE facture_id = $1 ORDER BY rang",
    )
    .bind(avoir)
    .fetch_all(&banc.pool)
    .await
    .unwrap();
    assert_eq!(ordre_origine, ordre_avoir);
    let pdf = pdf_depuis_base(&banc.pool, avoir).await.unwrap();
    assert_eq!(pdf, pdf_depuis_base(&banc.pool, avoir).await.unwrap());

    // Régression : la fusion de deux fiches ne modifie pas une facture validée (le déclencheur la refusait).
    let doublon = creer_contact(
        &banc,
        &c,
        &Fiche {
            nature: "morale",
            nom: "Société Mûre bis",
            prenoms: None,
            siren: None,
            tva: None,
            type_client: "professionnel",
            adresses: vec![],
        },
    )
    .await;
    let brouillon_absorbe = brouillon(
        &banc,
        &c,
        dossier,
        json!({ "contact_id": client, "type_client": "professionnel" }),
    )
    .await;
    let mut tx = banc.pool.begin().await.unwrap();
    legalos_api::fusion_contacts::fusionner(&mut tx, c.id, doublon, client, &[], None)
        .await
        .expect("la fusion ne touche pas aux factures validées");
    tx.commit().await.unwrap();
    let rattachee: Uuid = sqlx::query_scalar("SELECT contact_id FROM factures WHERE id = $1")
        .bind(facture)
        .fetch_one(&banc.pool)
        .await
        .unwrap();
    assert_eq!(
        rattachee, client,
        "la facture validée garde sa fiche d'origine"
    );
    let rattachee: Option<Uuid> =
        sqlx::query_scalar("SELECT contact_id FROM factures WHERE id = $1")
            .bind(brouillon_absorbe)
            .fetch_one(&banc.pool)
            .await
            .unwrap();
    assert_eq!(
        rattachee,
        Some(doublon),
        "un brouillon suit la fiche conservée"
    );
    let cii_apres = cii_depuis_base(&banc.pool, facture).await.unwrap();
    assert!(cii_apres.contains("Société Mûre"));
}

// ---------- temps saisi au formulaire, puis validé : sa diligence suit la facture ----------

/// Saisie de temps du poste, par les trois routes que sa file d'envoi appelle : le temps, son brouillon sans numéro, et
/// la diligence du même identifiant. Aucune colonne écrite en SQL : l'API seule fait le lien.
async fn saisie_de_temps(banc: &Banc, c: &Cabinet, dossier: Uuid) -> (Uuid, Uuid) {
    let temps = Uuid::now_v7();
    let brouillon = Uuid::now_v7();
    let type_temps: Uuid = sqlx::query_scalar(
        "SELECT id FROM types_diligence WHERE cabinet_id = $1 AND code = 'temps_passe'",
    )
    .bind(c.id)
    .fetch_one(&banc.pool)
    .await
    .expect("type temps passé");
    for (route, corps) in [
        (
            "/temps",
            json!({ "id": temps, "dossier_id": dossier, "minutes": 60, "libelle": "Étude",
                    "taux_centimes_heure": 25_000, "idempotence_cle": format!("{temps}:temps") }),
        ),
        (
            "/brouillons-facture",
            json!({ "id": brouillon, "dossier_id": dossier, "temps_id": temps, "libelle": "Étude",
                    "ht_centimes": 25_000, "taux_centimes_heure": 25_000,
                    "idempotence_cle": format!("{brouillon}:brouillon") }),
        ),
        (
            "/diligences",
            json!({ "id": temps, "dossier_id": dossier, "date_diligence": "2026-10-05", "type_id": type_temps,
                    "quantite_milli": 60_000, "prix_unitaire_centimes": 25_000, "description": "Étude",
                    "idempotence_cle": format!("{temps}:diligence") }),
        ),
    ] {
        let (statut, reponse) = appel(&banc.app, "POST", route, &c.jeton, corps).await;
        assert!(statut.is_success(), "{route} : {statut} {reponse:?}");
    }
    (temps, brouillon)
}

async fn etat_diligence(banc: &Banc, id: Uuid) -> (String, Option<Uuid>) {
    sqlx::query_as("SELECT etat, facture_id FROM diligences WHERE id = $1")
        .bind(id)
        .fetch_one(&banc.pool)
        .await
        .expect("diligence")
}

async fn facture_du_temps(banc: &Banc, c: &Cabinet, dossier: Uuid, id: Uuid) {
    assurer_taux_tva(banc, c.id).await;
    let (statut, reponse) = appel(
        &banc.app,
        "POST",
        "/factures",
        &c.jeton,
        json!({ "id": id, "dossier_id": dossier, "lignes": [
            { "libelle": "Étude", "nature": "honoraires", "montant_ht_centimes": 25_000 }
        ] }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{reponse:?}");
}

#[tokio::test]
async fn valider_un_temps_saisi_facture_sa_diligence_et_ne_la_facture_pas_deux_fois() {
    let banc = banc().await;
    let serie = Uuid::now_v7();
    let c = creer_cabinet(&banc, "Cabinet temps", serie).await;
    let (statut, _) = ecrire_identite(
        &banc,
        &c,
        "temps",
        identite_complete("Temps", 50_000_001, 30),
    )
    .await;
    assert_eq!(statut, StatusCode::OK);
    let dossier = creer_dossier(&banc, &c).await;
    let client = creer_contact(
        &banc,
        &c,
        &Fiche {
            nature: "morale",
            nom: "Société Prune",
            prenoms: None,
            siren: Some(siren(50_000_002)),
            tva: Some(tva_fr(&siren(50_000_002))),
            type_client: "professionnel",
            adresses: vec![("siege", "12 avenue Foch\n69006 Lyon")],
        },
    )
    .await;
    designer_client(&banc, &c, dossier, client).await;

    let (temps, facture) = saisie_de_temps(&banc, &c, dossier).await;
    facture_du_temps(&banc, &c, dossier, facture).await;
    let (statut, corps) = valider(&banc, &c, facture).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    assert_eq!(
        etat_diligence(&banc, temps).await,
        ("facturee".to_owned(), Some(facture))
    );

    // Le même temps, déjà réservé par un autre brouillon : la validation est refusée, rien ne change.
    let (autre_temps, legs) = saisie_de_temps(&banc, &c, dossier).await;
    let reservation = brouillon(&banc, &c, dossier, json!({})).await;
    sqlx::query("UPDATE diligences SET etat = 'reservee', brouillon_id = $2 WHERE id = $1")
        .bind(autre_temps)
        .bind(reservation)
        .execute(&banc.pool)
        .await
        .expect("réservation");
    facture_du_temps(&banc, &c, dossier, legs).await;
    let (statut, refus) = valider(&banc, &c, legs).await;
    assert_eq!(statut, StatusCode::CONFLICT, "{refus:?}");
    assert_eq!(
        etat_diligence(&banc, autre_temps).await,
        ("reservee".to_owned(), None)
    );
    let restee: (String, Option<i64>) =
        sqlx::query_as("SELECT statut, numero FROM factures WHERE id = $1")
            .bind(legs)
            .fetch_one(&banc.pool)
            .await
            .expect("facture");
    assert_eq!(restee, ("brouillon".to_owned(), None));

    // Diligence corrigée, déplacée ou supprimée après la saisie : la facture ne la reprend plus, elle est refusée.
    let ailleurs = creer_dossier(&banc, &c).await;
    for modification in [
        "UPDATE diligences SET montant_ht_centimes = 50000 WHERE id = $1 AND $2::uuid IS NOT NULL",
        "UPDATE diligences SET dossier_id = $2 WHERE id = $1",
        "UPDATE diligences SET facturable = FALSE WHERE id = $1 AND $2::uuid IS NOT NULL",
        "DELETE FROM diligences WHERE id = $1 AND $2::uuid IS NOT NULL",
    ] {
        let (temps, facture) = saisie_de_temps(&banc, &c, dossier).await;
        let touchees = sqlx::query(modification)
            .bind(temps)
            .bind(ailleurs)
            .execute(&banc.pool)
            .await
            .expect("modification")
            .rows_affected();
        assert_eq!(touchees, 1, "{modification}");
        facture_du_temps(&banc, &c, dossier, facture).await;
        let (statut, refus) = valider(&banc, &c, facture).await;
        assert_eq!(statut, StatusCode::CONFLICT, "{modification} : {refus:?}");
    }
}
