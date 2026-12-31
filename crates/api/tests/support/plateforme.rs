//! Banc commun aux essais de la plateforme agréée et des encaissements : cabinet fictif prêt à facturer, factures
//! validées, et plateforme simulée par un serveur HTTP local qui garde ce qu'il reçoit et se laisse régler facture par
//! facture. Postgres réel et binaire Typst (variable `TYPST` ou `LEGALOS_TYPST`, comme la CI).
#![allow(clippy::expect_used, clippy::unwrap_used, dead_code)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Request, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use http_body_util::BodyExt;
use legalos_api::config::Config;
use legalos_api::state::AppState;
use legalos_api::{build_app_state, build_router};
use serde_json::{json, Value};
use totp_rs::{Algorithm, Builder, Secret, Totp};
use tower::ServiceExt;
use uuid::Uuid;

use crate::support::demo_seed::{DEMO_PASSWORD, DEMO_TOTP_SECRET_BASE32};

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

/// Ce que la plateforme répond à tout ce qui touche une facture.
#[derive(Clone)]
pub enum Reponse {
    /// Ce statut HTTP et ce corps, sans rien garder.
    Echec(u16, Value),
    /// Demande déjà reçue : 409 à l'envoi, statuts rendus.
    DejaRecue,
    /// Garde la demande, puis répond après ce délai.
    Lente(Duration),
}

#[derive(Clone)]
pub struct Appel {
    pub route: &'static str,
    pub reference: String,
    pub cle: String,
    pub corps: Value,
}

#[derive(Default)]
struct Fiche {
    identifiant: String,
    evenements: Vec<Value>,
}

#[derive(Default)]
struct Memoire {
    appels: Vec<Appel>,
    gardes: Vec<Appel>,
    reponses: HashMap<String, Reponse>,
    fiches: HashMap<String, Fiche>,
}

#[derive(Default)]
pub struct Pa(Mutex<Memoire>);

impl Pa {
    fn memoire(&self) -> MutexGuard<'_, Memoire> {
        self.0.lock().unwrap()
    }

    /// Tout ce qui est arrivé sur cette route pour cette facture, refusé ou non.
    pub fn appels(&self, route: &str, reference: Uuid) -> Vec<Appel> {
        let reference = reference.to_string();
        let memoire = self.memoire();
        let choisis = memoire.appels.iter();
        choisis
            .filter(|a| a.route == route && a.reference == reference)
            .cloned()
            .collect()
    }

    /// Ce que la plateforme a gardé : une demande par clé.
    pub fn gardes(&self, route: &str, reference: Uuid) -> Vec<Appel> {
        let reference = reference.to_string();
        let memoire = self.memoire();
        let choisis = memoire.gardes.iter();
        choisis
            .filter(|a| a.route == route && a.reference == reference)
            .cloned()
            .collect()
    }

    pub fn regler(&self, reference: Uuid, reponse: Reponse) {
        self.memoire()
            .reponses
            .insert(reference.to_string(), reponse);
    }

    pub fn retablir(&self, reference: Uuid) {
        self.memoire().reponses.remove(&reference.to_string());
    }

    /// La plateforme se prononce sur un dépôt déjà reçu.
    pub fn evenement(&self, reference: Uuid, evenement: Value) {
        let mut memoire = self.memoire();
        let fiche = memoire.fiches.entry(reference.to_string()).or_default();
        fiche.evenements.push(evenement);
    }
}

async fn recevoir(
    pa: &Pa,
    route: &'static str,
    entetes: &HeaderMap,
    corps: Value,
) -> (StatusCode, Json<Value>) {
    let appel = Appel {
        route,
        reference: corps["reference"].as_str().unwrap().to_owned(),
        cle: entetes["idempotency-key"].to_str().unwrap().to_owned(),
        corps,
    };
    let (attente, reponse) = {
        let mut memoire = pa.memoire();
        memoire.appels.push(appel.clone());
        let attente = match memoire.reponses.get(&appel.reference).cloned() {
            Some(Reponse::Echec(statut, corps)) => {
                return (StatusCode::from_u16(statut).unwrap(), Json(corps))
            }
            Some(Reponse::DejaRecue) => {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({ "message": "clé déjà reçue" })),
                )
            }
            Some(Reponse::Lente(attente)) => Some(attente),
            None => None,
        };
        let deja = memoire
            .gardes
            .iter()
            .any(|g| g.route == route && g.cle == appel.cle);
        if !deja {
            let rang = memoire.gardes.len() + 1;
            if route == "depot" {
                let fiche = memoire.fiches.entry(appel.reference.clone()).or_default();
                fiche.identifiant = format!("pa-{rang}");
                fiche.evenements.push(json!({ "statut": "deposee" }));
            }
            memoire.gardes.push(appel.clone());
        }
        let id = memoire
            .fiches
            .get(&appel.reference)
            .map(|f| f.identifiant.clone());
        (attente, json!({ "id": id }))
    };
    if let Some(attente) = attente {
        tokio::time::sleep(attente).await;
    }
    (StatusCode::OK, Json(reponse))
}

async fn deposer(
    State(pa): State<Arc<Pa>>,
    entetes: HeaderMap,
    Json(corps): Json<Value>,
) -> (StatusCode, Json<Value>) {
    recevoir(&pa, "depot", &entetes, corps).await
}

async fn encaissement(
    State(pa): State<Arc<Pa>>,
    entetes: HeaderMap,
    Json(corps): Json<Value>,
) -> (StatusCode, Json<Value>) {
    recevoir(&pa, "encaissement", &entetes, corps).await
}

async fn e_reporting(
    State(pa): State<Arc<Pa>>,
    entetes: HeaderMap,
    Json(corps): Json<Value>,
) -> (StatusCode, Json<Value>) {
    recevoir(&pa, "e-reporting", &entetes, corps).await
}

async fn statuts(
    State(pa): State<Arc<Pa>>,
    Path(reference): Path<String>,
) -> (StatusCode, Json<Value>) {
    let mut memoire = pa.memoire();
    memoire.appels.push(Appel {
        route: "statuts",
        reference: reference.clone(),
        cle: String::new(),
        corps: Value::Null,
    });
    if let Some(Reponse::Echec(statut, corps)) = memoire.reponses.get(&reference).cloned() {
        return (StatusCode::from_u16(statut).unwrap(), Json(corps));
    }
    match memoire.fiches.get(&reference) {
        Some(fiche) => (
            StatusCode::OK,
            Json(
                json!({ "id": fiche.identifiant, "reference": reference, "evenements": fiche.evenements }),
            ),
        ),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": "référence inconnue" })),
        ),
    }
}

/// Serveur de la plateforme simulée, lancé une fois par binaire de tests, sur son propre fil.
pub fn pa() -> &'static Arc<Pa> {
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
                    .route("/v1/factures/{reference}/statuts", get(statuts))
                    .route("/v1/encaissements", post(encaissement))
                    .route("/v1/e-reporting", post(e_reporting))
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

pub struct Banc {
    pub app: axum::Router,
    pub pool: sqlx::PgPool,
    pub etat: Arc<AppState>,
}

pub async fn banc() -> Banc {
    pa();
    banc_sans_plateforme().await
}

/// Aucune plateforme réglée : `PA_BASE_URL` n'est posée que par `pa()`.
pub async fn banc_sans_plateforme() -> Banc {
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
        etat: state,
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

pub async fn appel(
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

pub async fn octets(app: &axum::Router, uri: &str, jeton: &str) -> Vec<u8> {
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

pub struct Cabinet {
    pub id: Uuid,
    pub jeton: String,
}

/// Cabinet fictif avec son identité complète, un client professionnel désigné sur un dossier : de quoi valider.
pub struct Decor {
    pub cabinet: Cabinet,
    pub dossier: Uuid,
}

pub async fn decor(banc: &Banc, prefixe: u32) -> Decor {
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
pub async fn facture_validee(banc: &Banc, d: &Decor) -> Uuid {
    facture_de(
        banc,
        d,
        json!([
            { "libelle": "Consultation initiale", "nature": "honoraires", "montant_ht_centimes": 25_000 },
            { "libelle": "Droit de plaidoirie", "nature": "debours", "montant_ht_centimes": 1_300 },
            { "libelle": "Frais de reprographie", "nature": "frais", "montant_ht_centimes": 2_050 },
        ]),
        json!({}),
    )
    .await
}

/// Facture validée d'honoraires seuls : `ht` centimes, TVA à 20 %.
pub async fn facture_honoraires(banc: &Banc, d: &Decor, ht: i64) -> Uuid {
    let lignes =
        json!([{ "libelle": "Honoraires", "nature": "honoraires", "montant_ht_centimes": ht }]);
    facture_de(banc, d, lignes, json!({})).await
}

/// Facture validée ; `reste` complète la demande (`acompte`, `contact_id`, `type_client`).
pub async fn facture_de(banc: &Banc, d: &Decor, lignes: Value, reste: Value) -> Uuid {
    let id = Uuid::now_v7();
    let mut demande = json!({ "id": id, "dossier_id": d.dossier, "lignes": lignes });
    for (champ, valeur) in reste.as_object().unwrap() {
        demande[champ] = valeur.clone();
    }
    let jeton = &d.cabinet.jeton;
    let (statut, corps) = appel(&banc.app, "POST", "/factures", jeton, demande).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let valider = format!("/factures/{id}/valider");
    let (statut, corps) = appel(&banc.app, "POST", &valider, jeton, json!({})).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    id
}

/// Client particulier, avec son domicile.
pub async fn particulier(banc: &Banc, d: &Decor) -> Uuid {
    let id = Uuid::now_v7();
    let jeton = &d.cabinet.jeton;
    let fiche = json!({
        "id": id, "idempotence_cle": format!("contact-{id}"), "nature": "physique", "nom": "Martin",
        "prenoms": "Camille", "type_client": "particulier"
    });
    let (statut, corps) = appel(&banc.app, "POST", "/contacts", jeton, fiche).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let domicile = json!({
        "id": Uuid::now_v7(), "idempotence_cle": format!("domicile-{id}"), "genre": "adresse",
        "usage": "domicile", "valeur": "7 rue des Lilas 33000 Bordeaux", "principale": true
    });
    let chemin = format!("/contacts/{id}/coordonnees");
    let (statut, corps) = appel(&banc.app, "POST", &chemin, jeton, domicile).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    id
}

pub async fn avoir_de(banc: &Banc, d: &Decor, origine: Uuid) -> Uuid {
    let id = Uuid::now_v7();
    let chemin = format!("/factures/{origine}/avoir");
    let (statut, corps) = appel(
        &banc.app,
        "POST",
        &chemin,
        &d.cabinet.jeton,
        json!({ "id": id }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    id
}

pub async fn emettre(banc: &Banc, d: &Decor, id: Uuid, cle: &str) -> (StatusCode, Value) {
    appel(
        &banc.app,
        "POST",
        &format!("/factures/{id}/emettre"),
        &d.cabinet.jeton,
        json!({ "cle_idempotence": cle }),
    )
    .await
}

pub async fn encaisser(
    banc: &Banc,
    d: &Decor,
    id: Uuid,
    montant: i64,
    date: &str,
    cle: &str,
) -> (StatusCode, Value) {
    appel(
        &banc.app,
        "POST",
        &format!("/factures/{id}/encaissements"),
        &d.cabinet.jeton,
        json!({ "montant_centimes": montant, "date_reglement": date, "cle_idempotence": cle }),
    )
    .await
}

/// Date civile à Paris, `decalage` jours après aujourd'hui, lue dans la base de fuseaux de PostgreSQL.
pub async fn jour_paris(banc: &Banc, decalage: i32) -> String {
    sqlx::query_scalar(
        "SELECT to_char((NOW() AT TIME ZONE 'Europe/Paris')::date + $1, 'YYYY-MM-DD')",
    )
    .bind(decalage)
    .fetch_one(&banc.pool)
    .await
    .unwrap()
}

pub async fn statut_pa(banc: &Banc, id: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT statut_pa FROM factures WHERE id = $1")
        .bind(id)
        .fetch_one(&banc.pool)
        .await
        .unwrap()
}
