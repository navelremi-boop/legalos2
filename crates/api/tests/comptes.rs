//! Comptes du cabinet (consigne du 27/12/2026, D) : invitation, activation, mot de passe, réinitialisation, rôle,
//! désactivation, validité des sessions, limites d'essais. Postgres réel, `DATABASE_URL` requis.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::net::SocketAddr;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use axum::Router;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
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

use support::demo_seed::{DEMO_CIPHER_KEY, DEMO_PASSWORD, DEMO_TOTP_SECRET_BASE32};

const NOUVEAU: &str = "Un autre mot de passe 2027";
/// Mandataire de l'instance (Caddy), sur le réseau privé.
const MANDATAIRE: &str = "172.20.0.5:40000";

/// `cinq_refus…` met fin à toutes les attentes de la base : les essais qui en dépendent se jouent un par un.
static ATTENTES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Compte {
    id: Uuid,
    email: String,
    mot_de_passe: String,
    secret: String,
}

struct Session {
    acces: String,
    renouvellement: String,
}

struct Banc {
    app: Router,
    pool: PgPool,
    cabinet: Uuid,
    admin: Compte,
    jeton: String,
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
        let app = build_router(
            build_app_state(&config, pool.clone())
                .await
                .expect("AppState"),
        );
        let cabinet = nouveau_cabinet(&pool).await;
        let admin = compte_sql(&pool, cabinet, "administrateur").await;
        let jeton = ouvrir(&app, &admin).await.acces;
        Self {
            app,
            pool,
            cabinet,
            admin,
            jeton,
        }
    }

    async fn par_admin(&self, methode: &str, uri: &str, corps: Value) -> (StatusCode, Value) {
        appel(&self.app, methode, uri, &self.jeton, corps).await
    }

    async fn public(&self, uri: &str, corps: Value) -> (StatusCode, Value) {
        appel(&self.app, "POST", uri, "", corps).await
    }

    async fn collaborateur(&self) -> Compte {
        compte_sql(&self.pool, self.cabinet, "collaborateur").await
    }

    async fn inviter(&self, email: &str, role: &str) -> (Uuid, String) {
        let (statut, r) = self
            .par_admin("POST", "/collaborateurs", invitation(email, role))
            .await;
        assert_eq!(statut, StatusCode::OK, "{r}");
        (
            r["utilisateur_id"]
                .as_str()
                .expect("identifiant")
                .parse()
                .unwrap(),
            r["code"].as_str().expect("code").to_owned(),
        )
    }

    /// Première étape : rend le secret du second facteur.
    async fn choisir(&self, code: &str, mot_de_passe: &str) -> String {
        let (statut, r) = self
            .public(
                "/auth/activation",
                json!({ "code": code, "mot_de_passe": mot_de_passe }),
            )
            .await;
        assert_eq!(statut, StatusCode::OK, "{r}");
        r["secret_totp_base32"].as_str().expect("secret").to_owned()
    }

    async fn confirmer(&self, code: &str, secret: &str) -> (StatusCode, Value) {
        self.public(
            "/auth/activation/confirmer",
            json!({ "code": code, "code_totp": code_totp(secret) }),
        )
        .await
    }

    /// Nouveaux codes de secours, par leur titulaire.
    async fn codes_secours(&self, compte: &Compte, jeton: &str) -> Vec<Value> {
        let uri = "/auth/codes-secours";
        let (statut, r) = appel(&self.app, "POST", uri, jeton, preuve(compte)).await;
        assert_eq!(statut, StatusCode::OK, "{r}");
        let codes = r["codes"].as_array().expect("codes").clone();
        assert_eq!(codes.len(), 10);
        codes
    }

    async fn renouveler(&self, jeton: &str) -> StatusCode {
        self.public("/auth/rafraichir", json!({ "refresh_token": jeton }))
            .await
            .0
    }

    async fn compter(&self, requete: &str, lien: Uuid) -> i64 {
        sqlx::query_scalar(requete)
            .bind(lien)
            .fetch_one(&self.pool)
            .await
            .expect("compte SQL")
    }

    async fn texte(&self, requete: &str, lien: Uuid) -> String {
        sqlx::query_scalar::<_, Option<String>>(requete)
            .bind(lien)
            .fetch_one(&self.pool)
            .await
            .expect("lecture SQL")
            .unwrap_or_default()
    }

    async fn sql(&self, requete: &str, lien: Uuid) {
        sqlx::query(requete)
            .bind(lien)
            .execute(&self.pool)
            .await
            .expect("préparation SQL");
    }
}

fn invitation(email: &str, role: &str) -> Value {
    json!({ "email": email, "role": role, "prenom": "Camille", "nom": "Exemple", "qualite": "juriste" })
}

fn adresse_neuve() -> String {
    format!("{}@cabinet-fictif.example", Uuid::now_v7())
}

async fn nouveau_cabinet(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, 'Cabinet fictif', TRUE)")
        .bind(id)
        .bind(format!("comptes-{id}"))
        .execute(pool)
        .await
        .expect("cabinet");
    id
}

/// Compte déjà en service, tel qu'une version antérieure l'a laissé.
async fn compte_sql(pool: &PgPool, cabinet: Uuid, role: &str) -> Compte {
    let id = Uuid::now_v7();
    let email = adresse_neuve();
    let hash = legalos_api::auth::password::hash_password(DEMO_PASSWORD).expect("hash");
    let secret = legalos_api::auth::totp::chiffrer_secret_totp(
        DEMO_TOTP_SECRET_BASE32.as_bytes(),
        DEMO_CIPHER_KEY,
    )
    .expect("totp");
    sqlx::query("INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, role) VALUES ($1, $2, $3, $4, $5, $6)")
        .bind(id).bind(cabinet).bind(&email).bind(hash).bind(secret).bind(role)
        .execute(pool).await.expect("utilisateur");
    Compte {
        id,
        email,
        mot_de_passe: DEMO_PASSWORD.to_owned(),
        secret: DEMO_TOTP_SECRET_BASE32.to_owned(),
    }
}

fn code_totp(secret: &str) -> String {
    let totp: Totp = Builder::new()
        .with_secret(
            Secret::try_from_base32(secret)
                .expect("secret")
                .as_bytes()
                .to_vec(),
        )
        .with_algorithm(Algorithm::SHA1)
        .with_account_name("essai")
        .with_issuer(Some("LEGAL OS"))
        .build()
        .expect("totp");
    totp.generate_current().to_string()
}

/// Code à six chiffres qui n'est celui d'aucun pas voisin.
fn code_faux(secret: &str) -> String {
    let juste: u32 = code_totp(secret).parse().unwrap();
    format!("{:06}", (juste + 500_000) % 1_000_000)
}

async fn appel(
    app: &Router,
    methode: &str,
    uri: &str,
    jeton: &str,
    corps: Value,
) -> (StatusCode, Value) {
    envoyer(app, methode, uri, jeton, corps, None).await
}

/// `adresse` : client vu par le mandataire de l'instance.
async fn envoyer(
    app: &Router,
    methode: &str,
    uri: &str,
    jeton: &str,
    corps: Value,
    adresse: Option<&str>,
) -> (StatusCode, Value) {
    let mut demande = Request::builder()
        .method(methode)
        .uri(uri)
        .header("content-type", "application/json");
    if !jeton.is_empty() {
        demande = demande.header("authorization", format!("Bearer {jeton}"));
    }
    if let Some(adresse) = adresse {
        let pair: SocketAddr = MANDATAIRE.parse().unwrap();
        demande = demande
            .header("x-forwarded-for", adresse)
            .extension(ConnectInfo(pair));
    }
    let reponse = app
        .clone()
        .oneshot(demande.body(Body::from(corps.to_string())).unwrap())
        .await
        .unwrap();
    let statut = reponse.status();
    let octets = reponse.into_body().collect().await.unwrap().to_bytes();
    let texte = String::from_utf8_lossy(&octets).into_owned();
    (
        statut,
        serde_json::from_slice(&octets).unwrap_or(Value::String(texte)),
    )
}

async fn premiere_etape(app: &Router, compte: &Compte) -> (StatusCode, Value) {
    appel(
        app,
        "POST",
        "/auth/connexion",
        "",
        json!({ "email": compte.email, "password": compte.mot_de_passe, "nom_appareil": "essai-comptes" }),
    )
    .await
}

async fn ouvrir(app: &Router, compte: &Compte) -> Session {
    let (statut, r) = premiere_etape(app, compte).await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    let (statut, r) = appel(
        app,
        "POST",
        "/auth/totp/verifier",
        "",
        json!({ "session_token": r["session_token"], "code_totp": code_totp(&compte.secret) }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    session_de(&r)
}

/// Ce que le titulaire donne pour régénérer ses codes de secours.
fn preuve(compte: &Compte) -> Value {
    json!({ "mot_de_passe": compte.mot_de_passe, "code_totp": code_totp(&compte.secret) })
}

fn session_de(reponse: &Value) -> Session {
    Session {
        acces: reponse["access_token"].as_str().expect("accès").to_owned(),
        renouvellement: reponse["refresh_token"]
            .as_str()
            .expect("renouvellement")
            .to_owned(),
    }
}

fn contenu(jeton: &str) -> Value {
    let partie = jeton.split('.').nth(1).expect("contenu");
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(partie).expect("base64")).expect("json")
}

/// Demande d'une version antérieure du poste, champs nouveaux compris : elle passe la lecture des deux côtés.
fn creation_ancienne(email: &str, mot_de_passe: &str) -> Value {
    let mut corps = invitation(email, "collaborateur");
    corps["password"] = json!(mot_de_passe);
    corps["totp_secret_base32"] = json!("NB2W45DFOJXXE4ZAMFXGI2LTORUGS4ZA");
    corps
}

// ---------------------------------------------------------------------------------------------
// Constats de la consigne
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn un_e_mail_deja_connu_est_refuse_sans_rien_remplacer() {
    let banc = Banc::nouveau().await;
    let collegue = banc.collaborateur().await;
    let ailleurs = compte_sql(
        &banc.pool,
        nouveau_cabinet(&banc.pool).await,
        "collaborateur",
    )
    .await;
    let mut refus = Vec::new();
    for connu in [
        collegue.email.clone(),
        format!("  {} ", collegue.email.to_uppercase()),
        ailleurs.email.clone(),
    ] {
        let (statut, r) = banc
            .par_admin(
                "POST",
                "/collaborateurs",
                creation_ancienne(&connu, NOUVEAU),
            )
            .await;
        assert_eq!(statut, StatusCode::CONFLICT);
        refus.push(r);
    }
    assert!(
        refus.iter().all(|r| *r == refus[0]),
        "le refus ne dit pas dans quel cabinet : {refus:?}"
    );
    ouvrir(&banc.app, &collegue).await;
    ouvrir(&banc.app, &ailleurs).await;
}

#[tokio::test]
async fn l_administrateur_ne_choisit_ni_mot_de_passe_ni_secret() {
    let banc = Banc::nouveau().await;
    let email = adresse_neuve();
    let (statut, r) = banc
        .par_admin(
            "POST",
            "/collaborateurs",
            creation_ancienne(&email, NOUVEAU),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    assert!(
        r.get("codes_secours").is_none(),
        "codes de secours d'autrui"
    );
    let invite = Compte {
        id: Uuid::nil(),
        email,
        mot_de_passe: NOUVEAU.to_owned(),
        secret: String::new(),
    };
    assert_eq!(
        premiere_etape(&banc.app, &invite).await.0,
        StatusCode::UNAUTHORIZED,
        "un mot de passe choisi par l'administrateur n'ouvre rien"
    );
}

#[tokio::test]
async fn un_compte_desactive_ne_renouvelle_plus_son_acces() {
    let banc = Banc::nouveau().await;
    let collegue = banc.collaborateur().await;
    let session = ouvrir(&banc.app, &collegue).await;
    assert_eq!(
        banc.renouveler(&session.renouvellement).await,
        StatusCode::OK
    );
    banc.sql(
        "UPDATE utilisateurs SET actif = FALSE WHERE id = $1",
        collegue.id,
    )
    .await;
    assert_eq!(
        banc.renouveler(&session.renouvellement).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn le_refus_de_connexion_est_le_meme_pour_tous() {
    let banc = Banc::nouveau().await;
    let actif = banc.collaborateur().await;
    let desactive = banc.collaborateur().await;
    banc.sql(
        "UPDATE utilisateurs SET actif = FALSE WHERE id = $1",
        desactive.id,
    )
    .await;
    let essai = |email: String, mot_de_passe: &str| {
        let compte = Compte {
            id: Uuid::nil(),
            email,
            mot_de_passe: mot_de_passe.to_owned(),
            secret: String::new(),
        };
        let app = banc.app.clone();
        async move { premiere_etape(&app, &compte).await }
    };
    let faux = essai(actif.email.clone(), "mauvais mot de passe").await;
    assert_eq!(faux.0, StatusCode::UNAUTHORIZED);
    assert_eq!(essai(desactive.email.clone(), DEMO_PASSWORD).await, faux);
    assert_eq!(essai(desactive.email.clone(), "mauvais").await, faux);
    assert_eq!(essai(adresse_neuve(), DEMO_PASSWORD).await, faux);
}

/// Un compte inconnu coûte le même calcul qu'un mot de passe faux : le temps de réponse ne le trahit pas.
#[tokio::test]
async fn le_temps_de_reponse_ne_dit_pas_si_le_compte_existe() {
    let banc = Banc::nouveau().await;
    let connu = Compte {
        mot_de_passe: "mauvais mot de passe".to_owned(),
        ..banc.collaborateur().await
    };
    let inconnu = Compte {
        id: Uuid::nil(),
        email: adresse_neuve(),
        mot_de_passe: "mauvais mot de passe".to_owned(),
        secret: String::new(),
    };
    let mut durees = [Vec::new(), Vec::new()];
    for _ in 0..9 {
        for (serie, compte) in durees.iter_mut().zip([&connu, &inconnu]) {
            let debut = std::time::Instant::now();
            assert_eq!(
                premiere_etape(&banc.app, compte).await.0,
                StatusCode::UNAUTHORIZED
            );
            serie.push(debut.elapsed());
        }
    }
    let [connu, inconnu] = durees.map(|mut serie| {
        serie.sort();
        serie[serie.len() / 2]
    });
    assert!(
        inconnu * 2 > connu,
        "médianes : compte connu {connu:?}, inconnu {inconnu:?}"
    );
}

// ---------------------------------------------------------------------------------------------
// Invitation et activation
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn l_invite_active_son_compte_en_deux_temps() {
    let banc = Banc::nouveau().await;
    let email = adresse_neuve();
    let saisie = format!("  {}\t", email.to_uppercase());
    let (id, code) = banc.inviter(&saisie, "administrateur").await;
    assert_eq!(
        banc.texte("SELECT email FROM utilisateurs WHERE id = $1", id)
            .await,
        email,
        "e-mail rogné, en minuscules"
    );
    let etat = |id: Uuid| {
        let banc = &banc;
        async move {
            let (_, liste) = banc.par_admin("GET", "/utilisateurs", Value::Null).await;
            liste
                .as_array()
                .unwrap()
                .iter()
                .find(|u| u["id"] == json!(id))
                .map(|u| (u["etat"].clone(), u["actif"].clone(), u["role"].clone()))
                .expect("membre listé")
        }
    };
    assert_eq!(
        etat(id).await,
        (json!("invite"), json!(false), json!("administrateur"))
    );
    let (_, actifs) = banc.par_admin("GET", "/collaborateurs", Value::Null).await;
    assert!(actifs
        .as_array()
        .unwrap()
        .iter()
        .all(|u| u["id"] != json!(id)));

    let brut: String = code.chars().filter(|c| *c != '-').collect();
    assert!(brut.len() * 5 >= 100, "au moins 100 bits : {}", brut.len());
    let ranges = banc
        .texte(
            "SELECT string_agg(c::text, ' ') FROM codes_activation c WHERE utilisateur_id = $1",
            id,
        )
        .await;
    assert!(!ranges.contains(&code) && !ranges.contains(&brut));

    // Confirmer sans avoir choisi de mot de passe n'active rien.
    assert_eq!(
        banc.confirmer(&code, DEMO_TOTP_SECRET_BASE32).await.0,
        StatusCode::BAD_REQUEST
    );
    let (statut, _) = banc
        .public(
            "/auth/activation",
            json!({ "code": code, "mot_de_passe": "onze lettre" }),
        )
        .await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "moins de 12 caractères");
    let abandonne = banc.choisir(&code, "Un premier choix abandonné").await;
    let secret = banc
        .choisir(&format!(" {} ", code.to_lowercase()), NOUVEAU)
        .await;
    assert_ne!(abandonne, secret, "recommencer remplace le secret");
    let invite = Compte {
        id,
        email: email.clone(),
        mot_de_passe: NOUVEAU.to_owned(),
        secret: secret.clone(),
    };
    assert_eq!(
        premiere_etape(&banc.app, &invite).await.0,
        StatusCode::UNAUTHORIZED,
        "rien n'est actif avant le premier code"
    );
    assert_eq!(
        banc.confirmer(&code, &abandonne).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (statut, r) = banc.confirmer(&code, &secret).await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    assert_eq!(r["email"], json!(email));
    let secours = r["codes_secours"].as_array().expect("codes").clone();
    assert_eq!(secours.len(), 10);
    assert_eq!(
        etat(id).await,
        (json!("actif"), json!(true), json!("administrateur"))
    );

    // Code rejoué : comme un code inconnu, aux deux étapes.
    let inconnu = banc
        .public(
            "/auth/activation",
            json!({ "code": "AAAAA-AAAAA-AAAAA-AAAAA-AAAAA", "mot_de_passe": NOUVEAU }),
        )
        .await;
    assert_eq!(inconnu.0, StatusCode::UNAUTHORIZED);
    assert_eq!(
        banc.public(
            "/auth/activation",
            json!({ "code": code, "mot_de_passe": "Un voleur de code 2027" })
        )
        .await,
        inconnu
    );
    assert_eq!(banc.confirmer(&code, &secret).await, inconnu);

    ouvrir(&banc.app, &invite).await;
    let (_, etape) = premiere_etape(&banc.app, &invite).await;
    let (statut, _) = banc
        .public(
            "/auth/totp/secours",
            json!({ "session_token": etape["session_token"], "code": secours[0] }),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "code de secours");
}

#[tokio::test]
async fn deux_activations_simultanees_n_aboutissent_qu_une_fois() {
    let banc = Banc::nouveau().await;
    for _ in 0..5 {
        let (id, code) = banc.inviter(&adresse_neuve(), "collaborateur").await;
        let secret = banc.choisir(&code, NOUVEAU).await;
        let (a, b) = tokio::join!(
            banc.confirmer(&code, &secret),
            banc.confirmer(&code, &secret)
        );
        let mut statuts = [a.0, b.0];
        statuts.sort();
        assert_eq!(statuts, [StatusCode::OK, StatusCode::UNAUTHORIZED]);
        assert_eq!(
            banc.compter(
                "SELECT COUNT(*) FROM codes_secours WHERE utilisateur_id = $1",
                id
            )
            .await,
            10
        );
    }
}

#[tokio::test]
async fn un_code_vaut_72_heures_et_une_nouvelle_invitation_eteint_l_ancien() {
    let banc = Banc::nouveau().await;
    let (id, premier) = banc.inviter(&adresse_neuve(), "collaborateur").await;
    let secondes: i64 = banc
        .compter(
            "SELECT ROUND(EXTRACT(EPOCH FROM expire_le - NOW()))::bigint FROM codes_activation WHERE utilisateur_id = $1",
            id,
        )
        .await;
    assert!(
        (72 * 3600 - 60..=72 * 3600).contains(&secondes),
        "{secondes}"
    );
    let secret = banc.choisir(&premier, NOUVEAU).await;
    let (statut, r) = banc
        .par_admin(
            "POST",
            &format!("/utilisateurs/{id}/reinviter"),
            Value::Null,
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    let second = r["code"].as_str().unwrap().to_owned();
    assert_ne!(premier, second);
    assert_eq!(
        banc.confirmer(&premier, &secret).await.0,
        StatusCode::UNAUTHORIZED,
        "activation commencée avec l'ancien code"
    );
    assert_eq!(
        banc.confirmer(&second, &secret).await.0,
        StatusCode::BAD_REQUEST,
        "le mot de passe choisi avec l'ancien code ne suit pas"
    );
    let secret = banc.choisir(&second, NOUVEAU).await;
    banc.sql(
        "UPDATE codes_activation SET expire_le = NOW() - INTERVAL '1 second' WHERE utilisateur_id = $1",
        id,
    )
    .await;
    assert_eq!(
        banc.confirmer(&second, &secret).await.0,
        StatusCode::UNAUTHORIZED,
        "échu entre les deux étapes"
    );
    let (statut, _) = banc
        .public(
            "/auth/activation",
            json!({ "code": second, "mot_de_passe": NOUVEAU }),
        )
        .await;
    assert_eq!(statut, StatusCode::UNAUTHORIZED, "échu");
}

#[tokio::test]
async fn une_invitation_incomplete_ou_impossible_est_refusee() {
    let banc = Banc::nouveau().await;
    for (champ, valeur) in [
        ("email", json!("sans-arobase")),
        ("email", json!("deux mots@cabinet-fictif.example")),
        ("email", json!("@cabinet-fictif.example")),
        ("email", json!("élise@cabinet-fictif.example")),
        ("email", json!("elise@cabinet-privé.example")),
        // Signe kelvin : sa minuscule est un « k » ordinaire.
        ("email", json!("\u{212a}arl@cabinet-fictif.example")),
        ("role", json!("superviseur")),
        ("prenom", json!("  ")),
        ("nom", json!("")),
        ("qualite", json!("stagiaire")),
        ("barreau", json!("Paris")),
    ] {
        let mut corps = invitation(&adresse_neuve(), "collaborateur");
        corps[champ] = valeur;
        let (statut, r) = banc.par_admin("POST", "/collaborateurs", corps).await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "{champ} : {r}");
    }
    // Deux invitations du même e-mail en même temps : une seule passe, la base tranche.
    let email = adresse_neuve();
    let (a, b) = tokio::join!(
        banc.par_admin(
            "POST",
            "/collaborateurs",
            invitation(&email, "collaborateur")
        ),
        banc.par_admin(
            "POST",
            "/collaborateurs",
            invitation(&email.to_uppercase(), "collaborateur")
        ),
    );
    let mut statuts = [a.0, b.0];
    statuts.sort();
    assert_eq!(statuts, [StatusCode::OK, StatusCode::CONFLICT]);
}

// ---------------------------------------------------------------------------------------------
// Mot de passe
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn changer_son_mot_de_passe_ferme_les_autres_sessions() {
    let banc = Banc::nouveau().await;
    let mut compte = banc.collaborateur().await;
    let autre_poste = ouvrir(&banc.app, &compte).await;
    let session = ouvrir(&banc.app, &compte).await;
    let (_, en_vol) = premiere_etape(&banc.app, &compte).await;
    let demande = |ancien: &str, nouveau: &str, reste: Value| {
        let mut corps = json!({ "ancien_mot_de_passe": ancien, "nouveau_mot_de_passe": nouveau });
        corps
            .as_object_mut()
            .unwrap()
            .extend(reste.as_object().unwrap().clone());
        let (app, jeton) = (banc.app.clone(), session.acces.clone());
        async move { appel(&app, "POST", "/auth/mot-de-passe", &jeton, corps).await }
    };
    let juste = json!({ "code_totp": code_totp(&compte.secret) });
    let mauvais_ancien = demande("mauvais mot de passe", NOUVEAU, juste.clone()).await;
    assert_eq!(mauvais_ancien.0, StatusCode::FORBIDDEN);
    assert_eq!(
        demande(
            DEMO_PASSWORD,
            NOUVEAU,
            json!({ "code_totp": code_faux(&compte.secret) })
        )
        .await,
        mauvais_ancien,
        "le refus ne dit pas lequel des deux est faux"
    );
    assert_eq!(
        demande(DEMO_PASSWORD, NOUVEAU, json!({})).await.0,
        StatusCode::BAD_REQUEST,
        "second facteur exigé"
    );
    assert_eq!(
        demande(DEMO_PASSWORD, "onze lettre", juste.clone()).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        banc.renouveler(&autre_poste.renouvellement).await,
        StatusCode::OK
    );

    let (statut, r) = demande(DEMO_PASSWORD, NOUVEAU, juste).await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    let nouvelle = session_de(&r);
    for ancien in [&autre_poste.renouvellement, &session.renouvellement] {
        assert_eq!(banc.renouveler(ancien).await, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(
        banc.renouveler(&nouvelle.renouvellement).await,
        StatusCode::OK,
        "le poste qui a changé le mot de passe garde sa session"
    );
    let (statut, _) = banc
        .public(
            "/auth/totp/verifier",
            json!({ "session_token": en_vol["session_token"], "code_totp": code_totp(&compte.secret) }),
        )
        .await;
    assert_eq!(
        statut,
        StatusCode::UNAUTHORIZED,
        "première étape passée avec l'ancien mot de passe"
    );
    assert_eq!(
        premiere_etape(&banc.app, &compte).await.0,
        StatusCode::UNAUTHORIZED
    );
    compte.mot_de_passe = NOUVEAU.to_owned();
    ouvrir(&banc.app, &compte).await;
}

#[tokio::test]
async fn un_code_de_secours_tient_lieu_de_second_facteur_une_seule_fois() {
    let banc = Banc::nouveau().await;
    let compte = banc.collaborateur().await;
    let session = ouvrir(&banc.app, &compte).await;
    let code = banc.codes_secours(&compte, &session.acces).await[0].clone();
    let changer = |jeton: String, ancien: &str, nouveau: &str| {
        let corps = json!({ "ancien_mot_de_passe": ancien, "nouveau_mot_de_passe": nouveau, "code_secours": code });
        let app = banc.app.clone();
        async move { appel(&app, "POST", "/auth/mot-de-passe", &jeton, corps).await }
    };
    assert_eq!(
        changer(session.acces.clone(), "mauvais mot de passe", NOUVEAU)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    let (statut, r) = changer(session.acces.clone(), DEMO_PASSWORD, NOUVEAU).await;
    assert_eq!(
        statut,
        StatusCode::OK,
        "un mauvais mot de passe ne consomme pas le code : {r}"
    );
    assert_eq!(
        changer(session_de(&r).acces, NOUVEAU, "Encore un autre 2027")
            .await
            .0,
        StatusCode::FORBIDDEN,
        "code déjà employé"
    );
}

/// Sans cela, un accès volé donnerait le second facteur que le changement de mot de passe exige.
#[tokio::test]
async fn regenerer_les_codes_de_secours_exige_le_mot_de_passe_et_un_code_totp() {
    let banc = Banc::nouveau().await;
    let compte = banc.collaborateur().await;
    let session = ouvrir(&banc.app, &compte).await;
    let regenerer = |corps: Value| {
        let (app, jeton) = (banc.app.clone(), session.acces.clone());
        async move { appel(&app, "POST", "/auth/codes-secours", &jeton, corps).await }
    };
    let (statut, r) = regenerer(json!({})).await;
    assert!(
        statut.is_client_error() && r.get("codes").is_none(),
        "le seul jeton d'accès ne suffit pas : {statut} {r}"
    );
    let codes = banc.codes_secours(&compte, &session.acces).await;
    for (cle, valeur) in [
        ("mot_de_passe", json!("mauvais mot de passe")),
        ("code_totp", json!(code_faux(&compte.secret))),
        ("code_totp", codes[0].clone()),
    ] {
        let mut corps = preuve(&compte);
        corps[cle] = valeur;
        let (statut, r) = regenerer(corps).await;
        assert_eq!(statut, StatusCode::FORBIDDEN, "{cle} : {r}");
    }
    let changer = json!({ "ancien_mot_de_passe": compte.mot_de_passe, "nouveau_mot_de_passe": NOUVEAU, "code_secours": codes[0] });
    let (statut, r) = appel(
        &banc.app,
        "POST",
        "/auth/mot-de-passe",
        &session.acces,
        changer,
    )
    .await;
    assert_eq!(
        statut,
        StatusCode::OK,
        "les refus n'ont rien remplacé : {r}"
    );
}

/// Le cabinet exige le second facteur, le compte n'en a pas : la connexion ne rend qu'un accès court, rien ne l'allonge.
#[tokio::test]
async fn un_compte_sans_secret_n_obtient_aucun_jeton_durable() {
    let banc = Banc::nouveau().await;
    let compte = banc.collaborateur().await;
    banc.sql(
        "UPDATE utilisateurs SET totp_secret_chiffre = NULL WHERE id = $1",
        compte.id,
    )
    .await;
    let (statut, r) = premiere_etape(&banc.app, &compte).await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    assert!(r["refresh_token"].is_null(), "{r}");
    let acces = r["access_token"].as_str().expect("accès court").to_owned();
    let (statut, r) = appel(
        &banc.app,
        "POST",
        "/auth/codes-secours",
        &acces,
        preuve(&compte),
    )
    .await;
    assert!(
        statut.is_client_error() && r.get("codes").is_none(),
        "{statut} {r}"
    );
    // Des codes d'avant cette règle ne servent pas davantage.
    let mut tx = banc.pool.begin().await.unwrap();
    let codes = legalos_api::auth::secours::remplacer(&mut tx, compte.id, DEMO_CIPHER_KEY)
        .await
        .expect("codes");
    tx.commit().await.unwrap();
    let corps = json!({ "ancien_mot_de_passe": compte.mot_de_passe, "nouveau_mot_de_passe": NOUVEAU, "code_secours": codes[0] });
    let (statut, r) = appel(&banc.app, "POST", "/auth/mot-de-passe", &acces, corps).await;
    assert!(
        statut.is_client_error() && r.get("refresh_token").is_none(),
        "{statut} {r}"
    );
}

#[tokio::test]
async fn reinitialiser_coupe_tout_de_suite_et_rend_un_code() {
    let banc = Banc::nouveau().await;
    let mut compte = banc.collaborateur().await;
    let session = ouvrir(&banc.app, &compte).await;
    banc.codes_secours(&compte, &session.acces).await;
    let (_, en_vol) = premiere_etape(&banc.app, &compte).await;
    let route = format!("/utilisateurs/{}/reinitialiser", compte.id);
    let (statut, r) = banc.par_admin("POST", &route, Value::Null).await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    let champs: Vec<&String> = r.as_object().unwrap().keys().collect();
    assert_eq!(
        champs,
        ["code", "email", "expire_le", "role", "utilisateur_id"],
        "ni mot de passe ni secret"
    );
    let ancien_code = r["code"].as_str().unwrap().to_owned();
    assert_eq!(
        banc.renouveler(&session.renouvellement).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        premiere_etape(&banc.app, &compte).await.0,
        StatusCode::UNAUTHORIZED
    );
    for (uri, champ, valeur) in [
        (
            "/auth/totp/verifier",
            "code_totp",
            code_totp(&compte.secret),
        ),
        ("/auth/totp/secours", "code", "ABCD-EFGH".to_owned()),
    ] {
        let mut corps = json!({ "session_token": en_vol["session_token"] });
        corps[champ] = json!(valeur);
        assert_eq!(
            banc.public(uri, corps).await.0,
            StatusCode::UNAUTHORIZED,
            "{uri}"
        );
    }
    assert_eq!(
        banc.compter(
            "SELECT COUNT(*) FROM codes_secours WHERE utilisateur_id = $1",
            compte.id
        )
        .await,
        0,
        "anciens codes de secours"
    );
    // L'accès court encore valable ne sert plus à refaire un second facteur.
    let (statut, _) = appel(
        &banc.app,
        "POST",
        "/auth/codes-secours",
        &session.acces,
        preuve(&compte),
    )
    .await;
    assert_eq!(statut, StatusCode::UNAUTHORIZED);

    // Seconde réinitialisation pendant l'activation : l'activation commencée tombe.
    let secret = banc.choisir(&ancien_code, "Un choix interrompu 2027").await;
    let (_, r) = banc.par_admin("POST", &route, Value::Null).await;
    let code = r["code"].as_str().unwrap().to_owned();
    assert_eq!(
        banc.confirmer(&ancien_code, &secret).await.0,
        StatusCode::UNAUTHORIZED
    );
    compte.secret = banc.choisir(&code, NOUVEAU).await;
    assert_eq!(
        banc.confirmer(&code, &compte.secret).await.0,
        StatusCode::OK
    );
    compte.mot_de_passe = NOUVEAU.to_owned();
    ouvrir(&banc.app, &compte).await;
    assert_eq!(
        banc.renouveler(&session.renouvellement).await,
        StatusCode::UNAUTHORIZED,
        "l'ancienne session ne revient pas"
    );
}

/// La connexion a lu l'ancien mot de passe ; la réinitialisation passe avant l'émission du jeton.
#[tokio::test]
async fn une_connexion_en_vol_ne_survit_pas_a_une_reinitialisation() {
    let banc = Banc::nouveau().await;
    let compte = banc.collaborateur().await;
    let mut tx = banc.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM utilisateurs WHERE id = $1 FOR NO KEY UPDATE")
        .bind(compte.id)
        .execute(&mut *tx)
        .await
        .unwrap();
    let (app, email) = (banc.app.clone(), compte.email.clone());
    let connexion = tokio::spawn(async move {
        let compte = Compte {
            id: Uuid::nil(),
            email,
            mot_de_passe: DEMO_PASSWORD.to_owned(),
            secret: String::new(),
        };
        premiere_etape(&app, &compte).await
    });
    tokio::time::sleep(std::time::Duration::from_secs(4)).await;
    sqlx::query("UPDATE utilisateurs SET password_hash = '!', sessions_valides_depuis = clock_timestamp() WHERE id = $1")
        .bind(compte.id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let (statut, r) = connexion.await.unwrap();
    assert_eq!(statut, StatusCode::UNAUTHORIZED, "{r}");
}

// ---------------------------------------------------------------------------------------------
// Validité des sessions
// ---------------------------------------------------------------------------------------------

/// `iat` est à la seconde : un jeton émis dans la seconde du changement, mais avant lui, doit tomber.
#[tokio::test]
async fn un_jeton_de_la_meme_seconde_tombe_s_il_precede_et_vit_s_il_suit() {
    let banc = Banc::nouveau().await;
    let compte = banc.collaborateur().await;
    let route = |verbe: &str| format!("/utilisateurs/{}/{verbe}", compte.id);
    let seconde = "SELECT FLOOR(EXTRACT(EPOCH FROM sessions_valides_depuis))::bigint FROM utilisateurs WHERE id = $1";
    let mut eprouve = false;
    for _ in 0..30 {
        let avant = ouvrir(&banc.app, &compte).await;
        for verbe in ["desactiver", "reactiver"] {
            assert_eq!(
                banc.par_admin("POST", &route(verbe), Value::Null).await.0,
                StatusCode::OK
            );
        }
        assert_eq!(
            banc.renouveler(&avant.renouvellement).await,
            StatusCode::UNAUTHORIZED
        );
        if contenu(&avant.renouvellement)["iat"] == json!(banc.compter(seconde, compte.id).await) {
            eprouve = true;
            break;
        }
    }
    assert!(eprouve, "aucun jeton émis dans la seconde du changement");

    // Le changement et son jeton peuvent tomber de part et d'autre d'une seconde : on recommence jusqu'à la même.
    let mut session = ouvrir(&banc.app, &compte).await;
    let mut mot_de_passe = compte.mot_de_passe.clone();
    let mut eprouve = false;
    for essai in 0..30 {
        let nouveau = format!("{NOUVEAU} {essai}");
        let corps = json!({
            "ancien_mot_de_passe": mot_de_passe, "nouveau_mot_de_passe": nouveau, "code_totp": code_totp(&compte.secret)
        });
        let (statut, r) = appel(
            &banc.app,
            "POST",
            "/auth/mot-de-passe",
            &session.acces,
            corps,
        )
        .await;
        assert_eq!(statut, StatusCode::OK);
        session = session_de(&r);
        mot_de_passe = nouveau;
        assert_eq!(
            banc.renouveler(&session.renouvellement).await,
            StatusCode::OK
        );
        if contenu(&session.renouvellement)["iat"] == json!(banc.compter(seconde, compte.id).await)
        {
            eprouve = true;
            break;
        }
    }
    assert!(eprouve, "aucun jeton émis dans la seconde du changement");
}

/// Jetons d'avant la migration : pas d'instant précis, `iat` seul.
#[tokio::test]
async fn un_jeton_d_avant_la_migration_reste_valable_jusqu_au_premier_changement() {
    #[derive(serde::Serialize)]
    struct Ancien {
        sub: Uuid,
        cabinet_id: Uuid,
        poste_id: String,
        iss: &'static str,
        exp: i64,
        iat: i64,
        typ: &'static str,
    }
    let (_, pem) = legalos_api::auth::jwt::JwtKeys::generer().expect("clé");
    let banc = Banc::nouveau().await;
    let mut config = Config::from_env().expect("configuration");
    config.jwt_rsa_private_key_pem = Some(pem.clone());
    let app = build_router(
        build_app_state(&config, banc.pool.clone())
            .await
            .expect("AppState"),
    );
    let compte = banc.collaborateur().await;
    let poste = contenu(&ouvrir(&app, &compte).await.renouvellement)["poste_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let maintenant = time::OffsetDateTime::now_utc().unix_timestamp();
    let ancien = jsonwebtoken::encode(
        &jsonwebtoken::Header::new(jsonwebtoken::Algorithm::RS256),
        &Ancien {
            sub: compte.id,
            cabinet_id: banc.cabinet,
            poste_id: poste,
            iss: "legalos-api",
            exp: maintenant + 3600,
            iat: maintenant,
            typ: "refresh",
        },
        &jsonwebtoken::EncodingKey::from_rsa_pem(pem.as_bytes()).expect("clé"),
    )
    .expect("jeton");
    let renouveler = || {
        let (app, corps) = (app.clone(), json!({ "refresh_token": ancien }));
        async move { appel(&app, "POST", "/auth/rafraichir", "", corps).await.0 }
    };
    assert_eq!(renouveler().await, StatusCode::OK);
    banc.sql(
        "UPDATE utilisateurs SET sessions_valides_depuis = clock_timestamp() WHERE id = $1",
        compte.id,
    )
    .await;
    assert_eq!(renouveler().await, StatusCode::UNAUTHORIZED);
}

// ---------------------------------------------------------------------------------------------
// Désactivation, rôle, dernier administrateur
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn desactiver_puis_reactiver() {
    let banc = Banc::nouveau().await;
    let compte = banc.collaborateur().await;
    let session = ouvrir(&banc.app, &compte).await;
    let route = |verbe: &str| format!("/utilisateurs/{}/{verbe}", compte.id);
    let (statut, r) = banc
        .par_admin("POST", &route("desactiver"), Value::Null)
        .await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    assert_eq!(
        (&r["etat"], &r["actif"]),
        (&json!("desactive"), &json!(false))
    );
    assert_eq!(
        premiere_etape(&banc.app, &compte).await.0,
        StatusCode::UNAUTHORIZED
    );
    let (statut, _) = banc
        .par_admin("POST", &route("reinitialiser"), Value::Null)
        .await;
    assert_eq!(
        statut,
        StatusCode::CONFLICT,
        "réinitialiser ne réactive pas un compte désactivé"
    );
    let (statut, r) = banc
        .par_admin("POST", &route("reactiver"), Value::Null)
        .await;
    assert_eq!((statut, &r["etat"]), (StatusCode::OK, &json!("actif")));
    assert_eq!(
        banc.renouveler(&session.renouvellement).await,
        StatusCode::UNAUTHORIZED,
        "réactiver ne rend pas les anciennes sessions"
    );
    ouvrir(&banc.app, &compte).await;
}

#[tokio::test]
async fn desactiver_un_invite_eteint_son_code() {
    let banc = Banc::nouveau().await;
    let (id, code) = banc.inviter(&adresse_neuve(), "collaborateur").await;
    let secret = banc.choisir(&code, NOUVEAU).await;
    let route = |verbe: &str| format!("/utilisateurs/{id}/{verbe}");
    assert_eq!(
        banc.par_admin("POST", &route("desactiver"), Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        banc.confirmer(&code, &secret).await.0,
        StatusCode::UNAUTHORIZED
    );
    for verbe in ["reactiver", "reinitialiser"] {
        assert_eq!(
            banc.par_admin("POST", &route(verbe), Value::Null).await.0,
            StatusCode::CONFLICT,
            "{verbe} : jamais activé, il se réinvite"
        );
    }
    let (statut, r) = banc
        .par_admin("POST", &route("reinviter"), Value::Null)
        .await;
    assert_eq!(statut, StatusCode::OK);
    let code = r["code"].as_str().unwrap().to_owned();
    let secret = banc.choisir(&code, NOUVEAU).await;
    assert_eq!(banc.confirmer(&code, &secret).await.0, StatusCode::OK);
    assert_eq!(
        banc.par_admin("POST", &route("reinviter"), Value::Null)
            .await
            .0,
        StatusCode::CONFLICT,
        "un compte activé ne se réinvite pas"
    );
}

#[tokio::test]
async fn le_dernier_administrateur_reste() {
    let banc = Banc::nouveau().await;
    // Ni un invité, ni un désactivé, ni un compte qui attend son code ne peuvent administrer à sa place.
    banc.inviter(&adresse_neuve(), "administrateur").await;
    let desactive = compte_sql(&banc.pool, banc.cabinet, "administrateur").await;
    let en_attente = compte_sql(&banc.pool, banc.cabinet, "administrateur").await;
    for (compte, verbe) in [(&desactive, "desactiver"), (&en_attente, "reinitialiser")] {
        let (statut, r) = banc
            .par_admin(
                "POST",
                &format!("/utilisateurs/{}/{verbe}", compte.id),
                Value::Null,
            )
            .await;
        assert_eq!(statut, StatusCode::OK, "{r}");
    }
    let id = banc.admin.id;
    let role = format!("/utilisateurs/{id}/role");
    for (methode, uri, corps) in [
        ("PATCH", role.clone(), json!({ "role": "collaborateur" })),
        (
            "POST",
            format!("/utilisateurs/{id}/desactiver"),
            Value::Null,
        ),
        (
            "POST",
            format!("/utilisateurs/{id}/reinitialiser"),
            Value::Null,
        ),
    ] {
        let (statut, r) = banc.par_admin(methode, &uri, corps).await;
        assert_eq!(statut, StatusCode::CONFLICT, "{uri} : {r}");
    }
    assert_eq!(
        banc.par_admin("PATCH", &role, json!({ "role": "administrateur" }))
            .await
            .0,
        StatusCode::OK,
        "sans changement"
    );
    assert_eq!(
        banc.par_admin("PATCH", &role, json!({ "role": "superviseur" }))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let releve = banc.collaborateur().await;
    let (statut, r) = banc
        .par_admin(
            "PATCH",
            &format!("/utilisateurs/{}/role", releve.id),
            json!({ "role": "administrateur" }),
        )
        .await;
    assert_eq!(
        (statut, &r["role"]),
        (StatusCode::OK, &json!("administrateur"))
    );
    assert_eq!(
        banc.par_admin("PATCH", &role, json!({ "role": "collaborateur" }))
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        banc.par_admin("GET", "/utilisateurs", Value::Null).await.0,
        StatusCode::FORBIDDEN,
        "rétrogradé, son jeton d'accès encore valable n'administre plus"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deux_retraits_simultanes_laissent_un_administrateur() {
    let banc = Banc::nouveau().await;
    for tour in 0..8 {
        banc.sql(
            "UPDATE utilisateurs SET role = 'collaborateur' WHERE cabinet_id = $1",
            banc.cabinet,
        )
        .await;
        let a = compte_sql(&banc.pool, banc.cabinet, "administrateur").await;
        let b = compte_sql(&banc.pool, banc.cabinet, "administrateur").await;
        let (jeton_a, jeton_b) = (
            ouvrir(&banc.app, &a).await.acces,
            ouvrir(&banc.app, &b).await.acces,
        );
        // Chacun se retire, puis chacun retire l'autre ; par le rôle, puis par la désactivation.
        let (cible_a, cible_b) = if tour % 2 == 0 {
            (a.id, b.id)
        } else {
            (b.id, a.id)
        };
        let retirer = |jeton: String, cible: Uuid| {
            let app = banc.app.clone();
            tokio::spawn(async move {
                if tour < 4 {
                    let corps = json!({ "role": "collaborateur" });
                    let uri = format!("/utilisateurs/{cible}/role");
                    appel(&app, "PATCH", &uri, &jeton, corps).await.0
                } else {
                    let uri = format!("/utilisateurs/{cible}/desactiver");
                    appel(&app, "POST", &uri, &jeton, Value::Null).await.0
                }
            })
        };
        let (x, y) = (retirer(jeton_a, cible_a), retirer(jeton_b, cible_b));
        let (x, y) = (x.await.unwrap(), y.await.unwrap());
        assert!(
            (x == StatusCode::OK) != (y == StatusCode::OK),
            "tour {tour} : {x}, {y}"
        );
        assert_eq!(
            banc.compter(
                "SELECT COUNT(*) FROM utilisateurs WHERE cabinet_id = $1 AND actif AND role = 'administrateur'",
                banc.cabinet
            )
            .await,
            1
        );
    }
}

#[tokio::test]
async fn les_operations_sont_reservees_aux_administrateurs_du_cabinet() {
    let banc = Banc::nouveau().await;
    let collegue = banc.collaborateur().await;
    let jeton = ouvrir(&banc.app, &collegue).await.acces;
    let ailleurs = compte_sql(
        &banc.pool,
        nouveau_cabinet(&banc.pool).await,
        "collaborateur",
    )
    .await;
    let operations = |cible: Uuid| {
        [
            ("POST", "reinviter", Value::Null),
            ("POST", "reinitialiser", Value::Null),
            ("POST", "desactiver", Value::Null),
            ("POST", "reactiver", Value::Null),
            ("PATCH", "role", json!({ "role": "administrateur" })),
        ]
        .map(|(methode, verbe, corps)| (methode, format!("/utilisateurs/{cible}/{verbe}"), corps))
    };
    for (methode, uri, corps) in operations(collegue.id) {
        assert_eq!(
            appel(&banc.app, methode, &uri, &jeton, corps.clone())
                .await
                .0,
            StatusCode::FORBIDDEN,
            "{uri}"
        );
        assert_eq!(
            appel(&banc.app, methode, &uri, "", corps).await.0,
            StatusCode::UNAUTHORIZED,
            "{uri}"
        );
    }
    let inconnu = operations(Uuid::now_v7());
    for ((methode, uri, corps), (_, absent, _)) in operations(ailleurs.id).into_iter().zip(inconnu)
    {
        let vu = banc.par_admin(methode, &uri, corps.clone()).await;
        assert_eq!(vu.0, StatusCode::NOT_FOUND, "{uri}");
        assert_eq!(vu, banc.par_admin(methode, &absent, corps).await, "{uri}");
    }
    ouvrir(&banc.app, &ailleurs).await;
}

/// Un accès volé ne survit pas, pour administrer, à la réinitialisation de l'administrateur à qui il a été pris.
#[tokio::test]
async fn un_acces_anterieur_a_la_reinitialisation_n_administre_plus() {
    let banc = Banc::nouveau().await;
    let second = compte_sql(&banc.pool, banc.cabinet, "administrateur").await;
    let vole = ouvrir(&banc.app, &second).await.acces;
    let inviter = |jeton: String| {
        let app = banc.app.clone();
        async move {
            let corps = invitation(&adresse_neuve(), "administrateur");
            appel(&app, "POST", "/collaborateurs", &jeton, corps)
                .await
                .0
        }
    };
    assert_eq!(inviter(vole.clone()).await, StatusCode::OK);
    let (statut, _) = banc
        .par_admin(
            "POST",
            &format!("/utilisateurs/{}/reinitialiser", second.id),
            Value::Null,
        )
        .await;
    assert_eq!(statut, StatusCode::OK);
    assert_eq!(inviter(vole).await, StatusCode::FORBIDDEN);
}

/// Ni pour changer les membres d'un dossier restreint ou d'une boîte partagée, que la session soit tombée par une
/// réinitialisation ou par un nouveau mot de passe : l'effet survivrait au jeton.
#[tokio::test]
async fn un_acces_d_une_session_fermee_ne_change_plus_aucun_membre() {
    let banc = Banc::nouveau().await;
    let (complice, victime) = (banc.collaborateur().await, banc.collaborateur().await);
    let second = compte_sql(&banc.pool, banc.cabinet, "administrateur").await;
    let vole = ouvrir(&banc.app, &victime).await.acces;
    let vole_admin = ouvrir(&banc.app, &second).await.acces;
    let (ferme, a_rouvrir) = (
        banc.dossier_restreint(&vole).await,
        banc.dossier_restreint(&vole).await,
    );
    let mut ouvert = json!({
        "id": Uuid::now_v7(), "idempotence_cle": "ouvert", "nom": "Affaire fictive", "chemise": "kraft",
        "juridiction": "TJ fictif", "numero_rg": "26/00001", "restreint": false
    });
    let creer = |corps: Value| appel(&banc.app, "POST", "/dossiers", &vole, corps);
    assert_eq!(creer(ouvert.clone()).await.0, StatusCode::OK);
    let a_restreindre = ouvert["id"].as_str().unwrap().to_owned();
    let boite = Uuid::now_v7();
    let demande = json!({
        "id": boite, "adresse": "partagee@cabinet-fictif.example", "hote": "127.0.0.1", "port": 1,
        "utilisateur": "partagee", "mot_de_passe": "MotDePasseFictif", "membres": [victime.id]
    });
    let boites = "/messagerie/boites-partagees";
    let (statut, r) = appel(&banc.app, "POST", boites, &vole, demande.clone()).await;
    assert_eq!(statut, StatusCode::OK, "{r}");

    let uri = format!("/utilisateurs/{}/reinitialiser", second.id);
    let (statut, r) = banc.par_admin("POST", &uri, Value::Null).await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    let changer = json!({
        "ancien_mot_de_passe": victime.mot_de_passe, "nouveau_mot_de_passe": NOUVEAU, "code_totp": code_totp(&victime.secret)
    });
    let sienne = ouvrir(&banc.app, &victime).await.acces;
    let (statut, _) = appel(&banc.app, "POST", "/auth/mot-de-passe", &sienne, changer).await;
    assert_eq!(statut, StatusCode::OK);
    ouvert["id"] = json!(Uuid::now_v7());
    ouvert["idempotence_cle"] = json!("restreint");
    ouvert["restreint"] = json!(true);
    let mut autre_boite = demande;
    autre_boite["id"] = json!(Uuid::now_v7());
    let membres_boite = format!("{boites}/{boite}/membres");
    let intrus = json!({ "membres": [complice.id] });
    let mut passees = Vec::new();
    for (jeton, methode, uri, corps) in [
        (
            &vole,
            "PUT",
            format!("/dossiers/{ferme}/membres/{}", complice.id),
            Value::Null,
        ),
        (
            &vole,
            "DELETE",
            format!("/dossiers/{ferme}/membres/{}", complice.id),
            Value::Null,
        ),
        (
            &vole,
            "POST",
            format!("/dossiers/{a_rouvrir}/rouvrir"),
            Value::Null,
        ),
        (
            &vole,
            "POST",
            format!("/dossiers/{a_restreindre}/restreindre"),
            intrus.clone(),
        ),
        (&vole, "POST", "/dossiers".to_owned(), ouvert),
        (&vole, "PUT", membres_boite.clone(), intrus.clone()),
        (&vole_admin, "PUT", membres_boite, intrus),
        (&vole, "POST", boites.to_owned(), autre_boite),
    ] {
        let (statut, r) = appel(&banc.app, methode, &uri, jeton, corps).await;
        if statut != StatusCode::UNAUTHORIZED {
            passees.push(format!("{methode} {uri} : {statut} {r}"));
        }
    }
    assert!(passees.is_empty(), "passées :\n{}", passees.join("\n"));
    assert_eq!(banc.membres(ferme).await, [victime.id]);
    let membres: Vec<Uuid> = sqlx::query_scalar(
        "SELECT utilisateur_id FROM membres_boite_partagee WHERE compte_id = $1",
    )
    .bind(boite)
    .fetch_all(&banc.pool)
    .await
    .unwrap();
    assert_eq!(membres, [victime.id]);
}

// ---------------------------------------------------------------------------------------------
// Limites d'essais et journal
// ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn cinq_codes_faux_ferment_l_activation_a_cette_adresse() {
    let _seul = ATTENTES.lock().await;
    let banc = Banc::nouveau().await;
    let (_, code) = banc.inviter(&adresse_neuve(), "collaborateur").await;
    let activer = |code: String, adresse: &'static str| {
        let app = banc.app.clone();
        async move {
            let corps = json!({ "code": code, "mot_de_passe": NOUVEAU });
            envoyer(&app, "POST", "/auth/activation", "", corps, Some(adresse))
                .await
                .0
        }
    };
    for essai in 0..5 {
        assert_eq!(
            activer("AAAAA-AAAAA-AAAAA-AAAAA-AAAAA".to_owned(), "203.0.113.7").await,
            StatusCode::UNAUTHORIZED,
            "essai {essai}"
        );
    }
    assert_eq!(
        activer(code.clone(), "203.0.113.7").await,
        StatusCode::TOO_MANY_REQUESTS
    );
    // Un en-tête forgé par le client ne change pas l'adresse que le mandataire ajoute.
    assert_eq!(
        activer(code.clone(), "198.51.100.1, 203.0.113.7").await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(activer(code, "203.0.113.8").await, StatusCode::OK);
    assert_eq!(
        banc.compter(
            "SELECT COUNT(*) FROM essais_secrets e WHERE e::text LIKE '%203.0.113%' AND $1::uuid IS NOT NULL",
            Uuid::nil()
        )
        .await,
        0,
        "l'adresse n'est pas rangée en clair"
    );
}

#[tokio::test]
async fn cinq_refus_ferment_le_compte_d_ou_qu_ils_viennent() {
    let _seul = ATTENTES.lock().await;
    let banc = Banc::nouveau().await;
    let compte = banc.collaborateur().await;
    let session = ouvrir(&banc.app, &compte).await;
    let (_, code) = banc.inviter(&adresse_neuve(), "collaborateur").await;
    let secret = banc.choisir(&code, NOUVEAU).await;
    let changer = |ancien: &str, adresse: String| {
        let corps = json!({ "ancien_mot_de_passe": ancien, "nouveau_mot_de_passe": NOUVEAU, "code_totp": code_totp(&compte.secret) });
        let (app, jeton) = (banc.app.clone(), session.acces.clone());
        async move {
            envoyer(
                &app,
                "POST",
                "/auth/mot-de-passe",
                &jeton,
                corps,
                Some(&adresse),
            )
            .await
            .0
        }
    };
    let confirmer = |code_totp: String, adresse: String| {
        let corps = json!({ "code": code, "code_totp": code_totp });
        let app = banc.app.clone();
        async move {
            envoyer(
                &app,
                "POST",
                "/auth/activation/confirmer",
                "",
                corps,
                Some(&adresse),
            )
            .await
            .0
        }
    };
    for essai in 0..5 {
        assert_eq!(
            changer("mauvais mot de passe", format!("203.0.113.{}", 20 + essai)).await,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            confirmer(code_faux(&secret), format!("203.0.113.{}", 30 + essai)).await,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        changer(DEMO_PASSWORD, "203.0.113.40".to_owned()).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        confirmer(code_totp(&secret), "203.0.113.41".to_owned()).await,
        StatusCode::TOO_MANY_REQUESTS
    );
    // Le délai passé, le bon code aboutit et remet le compte à zéro.
    sqlx::query(
        "UPDATE essais_secrets SET bloque_jusqu_le = NOW() WHERE bloque_jusqu_le IS NOT NULL",
    )
    .execute(&banc.pool)
    .await
    .unwrap();
    assert_eq!(
        confirmer(code_totp(&secret), "203.0.113.42".to_owned()).await,
        StatusCode::OK
    );
    assert_eq!(
        changer(DEMO_PASSWORD, "203.0.113.43".to_owned()).await,
        StatusCode::OK
    );
}

/// Les essais se comptent avant la vérification : une rafale simultanée n'en gagne aucun.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn une_rafale_simultanee_n_obtient_que_cinq_verifications() {
    let _seul = ATTENTES.lock().await;
    let banc = Banc::nouveau().await;
    let (_, code) = banc.inviter(&adresse_neuve(), "collaborateur").await;
    let secret = banc.choisir(&code, NOUVEAU).await;
    let corps = json!({ "code": code, "code_totp": code_faux(&secret) });
    let demandes: Vec<_> = (0..20)
        .map(|_| {
            let (app, corps) = (banc.app.clone(), corps.clone());
            tokio::spawn(async move {
                appel(&app, "POST", "/auth/activation/confirmer", "", corps)
                    .await
                    .0
            })
        })
        .collect();
    let mut verifies = 0;
    for demande in demandes {
        match demande.await.unwrap() {
            StatusCode::UNAUTHORIZED => verifies += 1,
            statut => assert_eq!(statut, StatusCode::TOO_MANY_REQUESTS),
        }
    }
    assert_eq!(verifies, 5);
}

#[tokio::test]
async fn chaque_operation_est_au_journal_sans_secret() {
    let banc = Banc::nouveau().await;
    let email = adresse_neuve();
    let (id, code) = banc.inviter(&email, "collaborateur").await;
    let secret = banc.choisir(&code, NOUVEAU).await;
    assert_eq!(banc.confirmer(&code, &secret).await.0, StatusCode::OK);
    let mut codes = vec![code];
    for (methode, verbe, corps) in [
        ("PATCH", "role", json!({ "role": "administrateur" })),
        ("POST", "desactiver", Value::Null),
        ("POST", "desactiver", Value::Null),
        ("POST", "reactiver", Value::Null),
        ("POST", "reinitialiser", Value::Null),
    ] {
        let (statut, r) = banc
            .par_admin(methode, &format!("/utilisateurs/{id}/{verbe}"), corps)
            .await;
        assert_eq!(statut, StatusCode::OK, "{verbe} : {r}");
        codes.extend(r["code"].as_str().map(str::to_owned));
    }
    let lignes: Vec<(String, Uuid, String)> = sqlx::query_as(
        "SELECT operation, auteur_id, j::text FROM journal_comptes j WHERE cible_id = $1 ORDER BY cree_le, id",
    )
    .bind(id)
    .fetch_all(&banc.pool)
    .await
    .unwrap();
    let admin = banc.admin.id;
    assert_eq!(
        lignes
            .iter()
            .map(|(operation, auteur, _)| (operation.as_str(), *auteur))
            .collect::<Vec<_>>(),
        [
            ("invitation", admin),
            ("activation", id),
            ("role_administrateur", admin),
            ("desactivation", admin),
            ("reactivation", admin),
            ("reinitialisation", admin),
        ],
        "une demande sans effet ne s'écrit pas"
    );
    let tout: String = lignes.iter().map(|(_, _, texte)| texte.as_str()).collect();
    for secret in codes
        .iter()
        .map(String::as_str)
        .chain([email.as_str(), secret.as_str(), NOUVEAU])
    {
        assert!(!tout.contains(secret));
    }
}

// ---------------------------------------------------------------------------------------------
// Dossiers restreints du compte désactivé (consigne du 27/12/2026, E)
// ---------------------------------------------------------------------------------------------

impl Banc {
    async fn dossier_restreint(&self, jeton: &str) -> Uuid {
        let id = Uuid::now_v7();
        let (statut, r) = appel(
            &self.app,
            "POST",
            "/dossiers",
            jeton,
            json!({
                "id": id, "idempotence_cle": format!("dossier-{id}"), "nom": "Affaire confidentielle", "chemise": "kraft",
                "juridiction": "TJ fictif", "numero_rg": "26/00001", "restreint": true
            }),
        )
        .await;
        assert_eq!(statut, StatusCode::OK, "{r}");
        id
    }

    async fn membres(&self, dossier: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar(
            "SELECT utilisateur_id FROM dossier_acces WHERE dossier_id = $1 ORDER BY 1",
        )
        .bind(dossier)
        .fetch_all(&self.pool)
        .await
        .expect("membres")
    }
}

#[tokio::test]
async fn desactiver_le_seul_membre_d_un_dossier_exige_un_successeur() {
    let banc = Banc::nouveau().await;
    let (partant, autre, successeur) = (
        banc.collaborateur().await,
        banc.collaborateur().await,
        banc.collaborateur().await,
    );
    let jeton = ouvrir(&banc.app, &partant).await.acces;
    let seuls = [
        banc.dossier_restreint(&jeton).await,
        banc.dossier_restreint(&jeton).await,
    ];
    let partage = banc.dossier_restreint(&jeton).await;
    // Un autre membre désactivé ne compte pas.
    let inactif = banc.collaborateur().await;
    for (dossier, membre) in [(partage, autre.id), (seuls[0], inactif.id)] {
        let uri = format!("/dossiers/{dossier}/membres/{membre}");
        let (statut, r) = appel(&banc.app, "PUT", &uri, &jeton, Value::Null).await;
        assert_eq!(statut, StatusCode::OK, "{r}");
    }
    banc.sql(
        "UPDATE utilisateurs SET actif = FALSE WHERE id = $1",
        inactif.id,
    )
    .await;

    let desactiver = format!("/utilisateurs/{}/desactiver", partant.id);
    let (statut, r) = banc.par_admin("POST", &desactiver, Value::Null).await;
    assert_eq!(
        (statut, r["code"].as_str()),
        (StatusCode::CONFLICT, Some("successeur_requis")),
        "{r}"
    );
    assert!(
        r["message"].as_str().unwrap().contains(" 2 dossiers"),
        "{r}"
    );
    let texte = r.to_string();
    assert!(
        !texte.contains("confidentielle") && !seuls.iter().any(|d| texte.contains(&d.to_string())),
        "le refus ne donne que le nombre : {r}"
    );

    // Un successeur qui ne pourrait pas ouvrir les dossiers est refusé.
    let ailleurs = compte_sql(
        &banc.pool,
        nouveau_cabinet(&banc.pool).await,
        "collaborateur",
    )
    .await;
    for candidat in [partant.id, inactif.id, ailleurs.id, Uuid::now_v7()] {
        let (statut, r) = banc
            .par_admin("POST", &desactiver, json!({ "successeur_id": candidat }))
            .await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "{r}");
    }
    assert!(
        premiere_etape(&banc.app, &partant).await.0 == StatusCode::OK,
        "un refus ne désactive rien"
    );

    let (statut, r) = banc
        .par_admin(
            "POST",
            &desactiver,
            json!({ "successeur_id": successeur.id }),
        )
        .await;
    assert_eq!(
        (statut, &r["etat"]),
        (StatusCode::OK, &json!("desactive")),
        "{r}"
    );
    assert!(!seuls.iter().any(|d| r.to_string().contains(&d.to_string())));
    for dossier in seuls {
        assert!(banc.membres(dossier).await.contains(&successeur.id));
        let jeton = ouvrir(&banc.app, &successeur).await.acces;
        let uri = format!("/dossiers/{dossier}/membres");
        let (statut, r) = appel(&banc.app, "GET", &uri, &jeton, Value::Null).await;
        assert_eq!(statut, StatusCode::OK, "{r}");
        let (statut, _) = banc.par_admin("GET", &uri, Value::Null).await;
        assert_eq!(
            statut,
            StatusCode::NOT_FOUND,
            "l'administrateur n'y entre pas"
        );
    }
    assert!(
        !banc.membres(partage).await.contains(&successeur.id),
        "un dossier qui garde un membre actif ne change pas de mains"
    );
    let operations = banc
        .texte(
            "SELECT string_agg(operation, ',' ORDER BY cree_le) FROM journal_comptes WHERE cible_id = $1",
            partant.id,
        )
        .await;
    assert_eq!(operations, "desactivation");
}

/// Réinitialisé, puis désactivé et réactivé, un compte n'a plus de mot de passe : rien ne l'ouvre, il ne garde aucun
/// dossier.
#[tokio::test]
async fn un_compte_que_rien_n_ouvre_n_est_pas_un_membre_actif() {
    let banc = Banc::nouveau().await;
    let (garant, absent) = (banc.collaborateur().await, banc.collaborateur().await);
    let jeton = ouvrir(&banc.app, &garant).await.acces;
    let dossier = banc.dossier_restreint(&jeton).await;
    let membre = format!("/dossiers/{dossier}/membres/{}", absent.id);
    let appeler = |methode: &'static str, uri: String| {
        let (app, jeton) = (banc.app.clone(), jeton.clone());
        async move { appel(&app, methode, &uri, &jeton, Value::Null).await }
    };
    assert_eq!(appeler("PUT", membre.clone()).await.0, StatusCode::OK);
    for (verbe, etat) in [
        ("reinitialiser", "reinitialisation"),
        ("desactiver", "desactive"),
        ("reactiver", "reinitialisation"),
    ] {
        let uri = format!("/utilisateurs/{}/{verbe}", absent.id);
        let (statut, r) = banc.par_admin("POST", &uri, Value::Null).await;
        assert_eq!(statut, StatusCode::OK, "{verbe} : {r}");
        let (_, comptes) = banc.par_admin("GET", "/utilisateurs", Value::Null).await;
        let vu = comptes
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == json!(absent.id))
            .expect("compte");
        assert_eq!(vu["etat"], etat, "{verbe}");
        let (_, r) = appeler("GET", format!("/dossiers/{dossier}/membres")).await;
        let vu = r["membres"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["utilisateur_id"] == json!(absent.id))
            .expect("membre");
        assert_eq!(vu["actif"], false, "{verbe}");
    }
    let soi = format!("/dossiers/{dossier}/membres/{}", garant.id);
    assert_eq!(
        appeler("DELETE", soi).await.0,
        StatusCode::CONFLICT,
        "dernier membre qui puisse se connecter"
    );
    let desactiver = format!("/utilisateurs/{}/desactiver", garant.id);
    let (statut, r) = banc.par_admin("POST", &desactiver, Value::Null).await;
    assert_eq!(
        (statut, &r["code"]),
        (StatusCode::CONFLICT, &json!("successeur_requis")),
        "{r}"
    );
    let (statut, r) = banc
        .par_admin("POST", &desactiver, json!({ "successeur_id": absent.id }))
        .await;
    assert_eq!(statut, StatusCode::BAD_REQUEST, "{r}");
    let autre = banc.dossier_restreint(&jeton).await;
    let uri = format!("/dossiers/{autre}/membres/{}", absent.id);
    assert_eq!(appeler("PUT", uri).await.0, StatusCode::BAD_REQUEST);
}

/// Un compte fermé avant cette règle a pu laisser des dossiers sans personne : le désactiver de nouveau les transmet.
#[tokio::test]
async fn les_dossiers_d_un_compte_deja_desactive_se_transmettent() {
    let banc = Banc::nouveau().await;
    let (parti, successeur) = (banc.collaborateur().await, banc.collaborateur().await);
    let dossier = banc
        .dossier_restreint(&ouvrir(&banc.app, &parti).await.acces)
        .await;
    banc.sql(
        "UPDATE utilisateurs SET actif = FALSE WHERE id = $1",
        parti.id,
    )
    .await;
    let uri = format!("/utilisateurs/{}/desactiver", parti.id);
    let (statut, r) = banc
        .par_admin("POST", &uri, json!({ "successeur_id": successeur.id }))
        .await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    assert!(banc.membres(dossier).await.contains(&successeur.id));
}

/// L'un des deux membres est retiré pendant que l'autre est désactivé : le dossier ne reste jamais sans membre actif.
#[tokio::test]
async fn un_retrait_pendant_une_desactivation_laisse_un_membre_actif() {
    let banc = Banc::nouveau().await;
    let autre = banc.collaborateur().await;
    let jeton_autre = ouvrir(&banc.app, &autre).await.acces;
    for _ in 0..8 {
        let partant = banc.collaborateur().await;
        let jeton = ouvrir(&banc.app, &partant).await.acces;
        let dossier = banc.dossier_restreint(&jeton).await;
        let uri = |qui: Uuid| format!("/dossiers/{dossier}/membres/{qui}");
        let (ajout, retrait) = (uri(autre.id), uri(autre.id));
        assert_eq!(
            appel(&banc.app, "PUT", &ajout, &jeton, Value::Null).await.0,
            StatusCode::OK
        );
        let desactiver = format!("/utilisateurs/{}/desactiver", partant.id);
        let (a, b) = tokio::join!(
            appel(&banc.app, "DELETE", &retrait, &jeton_autre, Value::Null),
            banc.par_admin("POST", &desactiver, Value::Null),
        );
        let actifs = banc
            .compter(
                "SELECT COUNT(*) FROM dossier_acces a JOIN utilisateurs u ON u.id = a.utilisateur_id \
                 WHERE a.dossier_id = $1 AND u.actif",
                dossier,
            )
            .await;
        assert_eq!(actifs, 1, "retrait {a:?}, désactivation {b:?}");
    }
}
