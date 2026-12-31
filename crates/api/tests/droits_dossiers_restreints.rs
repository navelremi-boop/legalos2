//! Dossiers restreints (BLOCAGES B30) : chaque route qui touche un dossier refuse un collaborateur écarté, première
//! demande et rejeu, par le même 404 que pour un identifiant inconnu, sans rien écrire. Le parcours du contrat OpenAPI
//! fait échouer l'essai sur toute route qui n'y est pas classée. Postgres réel, `DATABASE_URL` requis.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::cell::Cell;
use std::collections::BTreeSet;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use legalos_api::config::{Config, ParametresMessagerie, ParametresS3};
use legalos_api::openapi::ApiDoc;
use legalos_api::{build_app_state, build_router};
use serde_json::{json, Value};
use sqlx::PgPool;
use totp_rs::{Algorithm, Builder, Secret, Totp};
use tower::ServiceExt;
use tracing_subscriber::layer::SubscriberExt;
use utoipa::OpenApi;
use uuid::Uuid;

#[path = "support/mod.rs"]
mod support;

use support::demo_seed::{DEMO_PASSWORD, DEMO_TOTP_SECRET_BASE32};

const CLE_TOTP: &[u8; 32] = b"legalos_demo_chiffrement_32oct!!";
/// Clé que les collaborateurs écartés ont déjà employée dans leur propre dossier.
const CLE_CONNUE: &str = "cle-deja-connue";

/// Routes sans donnée d'un dossier. Ni leur requête ni leur réponse ne porte `dossier_id` : l'essai le vérifie.
const HORS_DOSSIER: &[(&str, &str)] = &[
    ("GET", "/health"),
    ("GET", "/annuaire/{siren}"),
    // Session et comptes.
    ("POST", "/auth/activation"),
    ("POST", "/auth/activation/confirmer"),
    ("POST", "/auth/codes-secours"),
    ("POST", "/auth/connexion"),
    ("GET", "/auth/jwks"),
    ("POST", "/auth/mot-de-passe"),
    ("POST", "/auth/rafraichir"),
    ("POST", "/auth/totp/secours"),
    ("POST", "/auth/totp/verifier"),
    ("GET", "/collaborateurs"),
    ("POST", "/collaborateurs"),
    ("GET", "/moi/profil"),
    ("PATCH", "/moi/profil"),
    ("GET", "/utilisateurs"),
    ("POST", "/utilisateurs/{utilisateur_id}/desactiver"),
    ("PATCH", "/utilisateurs/{utilisateur_id}/profil"),
    ("POST", "/utilisateurs/{utilisateur_id}/reactiver"),
    ("POST", "/utilisateurs/{utilisateur_id}/reinitialiser"),
    ("POST", "/utilisateurs/{utilisateur_id}/reinviter"),
    ("PATCH", "/utilisateurs/{utilisateur_id}/role"),
    // Réglages du cabinet.
    ("GET", "/cabinet/identite"),
    ("PATCH", "/cabinet/identite"),
    ("GET", "/cabinets/me"),
    ("PATCH", "/cabinets/{cabinet_id}"),
    ("GET", "/cabinets/{cabinet_id}/reference"),
    ("PUT", "/cabinets/{cabinet_id}/reference"),
    ("GET", "/cabinet/referentiel/prefs"),
    ("PATCH", "/cabinet/referentiel/prefs"),
    ("POST", "/cabinet/referentiel/synchroniser"),
    // Administrateur : reprise de toutes les juridictions du cabinet, la réponse ne porte que des nombres.
    ("POST", "/cabinet/referentiel/reprise-instances"),
    ("GET", "/modeles-arborescence"),
    ("PATCH", "/modeles-arborescence/{modele_id}"),
    ("GET", "/modeles-documents/{genre}"),
    ("PUT", "/modeles-documents/{genre}"),
    ("POST", "/modeles-documents/{genre}/sceller"),
    ("POST", "/qualites"),
    ("POST", "/qualites/{qualite_id}/retrait"),
    ("POST", "/types-diligence"),
    ("PATCH", "/types-diligence/{type_id}"),
    // Annuaire, commun à tout le cabinet.
    ("PATCH", "/contact-chambres/{chambre_id}"),
    ("PATCH", "/contact-liens/{lien_id}"),
    ("PATCH", "/contact-notes/{note_id}"),
    ("POST", "/contacts"),
    ("GET", "/contacts/recherche-siren/{siren}"),
    ("DELETE", "/contacts/{contact_id}"),
    ("PATCH", "/contacts/{contact_id}"),
    ("POST", "/contacts/{contact_id}/capital-etats"),
    ("POST", "/contacts/{contact_id}/chambres"),
    ("POST", "/contacts/{contact_id}/coordonnees"),
    ("POST", "/contacts/{contact_id}/designation"),
    ("GET", "/contacts/{contact_id}/doublons"),
    ("POST", "/contacts/{contact_id}/fusion"),
    ("POST", "/contacts/{contact_id}/import-siren"),
    ("POST", "/contacts/{contact_id}/liens"),
    ("POST", "/contacts/{contact_id}/notes"),
    ("POST", "/contacts/{contact_id}/participation-groupes"),
    ("POST", "/contacts/{contact_id}/participations"),
    ("POST", "/contacts/{contact_id}/services"),
    ("GET", "/referentiel/organismes"),
    ("POST", "/referentiel/organismes/{referentiel_id}/retenir"),
    // Boîtes, modèles et connexions de messagerie.
    ("POST", "/messagerie/boites-partagees"),
    ("GET", "/messagerie/boites-partagees/{compte_id}/membres"),
    ("PUT", "/messagerie/boites-partagees/{compte_id}/membres"),
    ("POST", "/messagerie/classement/relever"),
    ("GET", "/messagerie/comptes"),
    ("POST", "/messagerie/comptes"),
    ("PUT", "/messagerie/comptes/{compte_id}/connexion"),
    ("GET", "/messagerie/comptes/{compte_id}/dossiers"),
    ("GET", "/messagerie/comptes/{compte_id}/signature"),
    ("PUT", "/messagerie/comptes/{compte_id}/signature"),
    ("GET", "/messagerie/invitations"),
    ("POST", "/messagerie/invitations/{id}/reponse"),
    ("GET", "/messagerie/modeles"),
    ("POST", "/messagerie/modeles"),
    ("DELETE", "/messagerie/modeles/{modele_id}"),
    ("PATCH", "/messagerie/modeles/{modele_id}"),
    ("GET", "/messagerie/oauth/application"),
    ("PUT", "/messagerie/oauth/application"),
    ("POST", "/messagerie/oauth/debut"),
    ("POST", "/messagerie/oauth/echange"),
    ("GET", "/messagerie/oauth/fournisseurs"),
    ("POST", "/messagerie/oauth/renouveler"),
    ("GET", "/messagerie/sante"),
    // Actions demandées par l'utilisateur lui-même : ni objet ni texte du message.
    ("GET", "/messagerie/actions"),
    ("GET", "/messagerie/actions/{action_id}"),
];

/// Brouillons de message : rendus à leur seul auteur, comme par la synchronisation. Le droit sur le dossier est
/// contrôlé au rattachement et à l'envoi.
const A_L_AUTEUR: &[(&str, &str)] = &[
    ("GET", "/messagerie/brouillons"),
    ("GET", "/messagerie/brouillons/{id}"),
    ("DELETE", "/messagerie/brouillons/{id}"),
    ("POST", "/messagerie/brouillons/{id}/pieces"),
    ("DELETE", "/messagerie/brouillons/{id}/pieces/{piece_id}"),
];

/// Listes : un essai à part, `les_listes_taisent_un_dossier_restreint`.
const LISTES: &[(&str, &str)] = &[
    ("GET", "/cabinet/referentiel/a-rapprocher"),
    ("GET", "/contacts/{contact_id}/historique"),
    ("GET", "/messagerie/messages"),
    ("GET", "/messagerie/recherche"),
    ("GET", "/messagerie/destinataires"),
    ("GET", "/messagerie/file-envoi"),
];

thread_local! {
    /// Requêtes SQL émises par l'essai en cours : chacun a son fil.
    static REQUETES: Cell<usize> = const { Cell::new(0) };
}

/// Compte les événements de sqlx.
struct Compteur;

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Compteur {
    fn on_event(
        &self,
        evenement: &tracing::Event<'_>,
        _: tracing_subscriber::layer::Context<'_, S>,
    ) {
        if evenement.metadata().target() == "sqlx::query" {
            REQUETES.with(|nombre| nombre.set(nombre.get() + 1));
        }
    }
}

struct Acteur {
    nom: &'static str,
    id: Uuid,
    jeton: String,
    /// Dossier ouvert que l'acteur voit.
    dossier: Uuid,
}

struct Banc {
    app: Router,
    pool: PgPool,
    cabinet: Uuid,
    /// Seule dans le dossier restreint.
    membre: Acteur,
    /// Même cabinet, hors du dossier restreint.
    ecarte: Acteur,
    /// Autre cabinet.
    externe: Acteur,
    restreint: Uuid,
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
            tracing::subscriber::set_global_default(tracing_subscriber::registry().with(Compteur))
                .expect("compteur de requêtes");
        });
        let mut config = Config::from_env().expect("DATABASE_URL requis");
        config.run_migrations = false;
        // Messagerie injoignable : aucune de ces demandes ne doit aller jusqu'à elle.
        config.messagerie = Some(ParametresMessagerie {
            imap_hote: "127.0.0.1".to_owned(),
            imap_port: 1,
            smtp_hote: "127.0.0.1".to_owned(),
            smtp_port: 1,
            utilisateur: "demo".to_owned(),
            mot_de_passe: "MotDePasseFictif".to_owned(),
            adresse_from: "demo@cabinet.example".to_owned(),
            tls: false,
        });
        config.s3 = Some(stockage_vide().await);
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
        let autre_cabinet = nouveau_cabinet(&pool).await;
        let membre = acteur(&app, &pool, cabinet, "membre").await;
        let ecarte = acteur(&app, &pool, cabinet, "écarté").await;
        let externe = acteur(&app, &pool, autre_cabinet, "autre cabinet").await;
        let restreint = dossier(&app, &membre.jeton, true).await;
        Self {
            app,
            pool,
            cabinet,
            membre,
            ecarte,
            externe,
            restreint,
        }
    }

    async fn par_membre(&self, methode: &str, uri: &str, corps: Value) -> Value {
        let (statut, reponse) = appel(&self.app, methode, uri, &self.membre.jeton, corps).await;
        assert!(statut.is_success(), "{methode} {uri} : {statut} {reponse}");
        reponse
    }

    /// Création par la personne qui a le droit ; rend l'identifiant.
    async fn creer(&self, uri: &str, mut corps: Value) -> Uuid {
        let id = Uuid::now_v7();
        corps["id"] = json!(id);
        corps["idempotence_cle"] = json!(format!("creer-{id}"));
        self.par_membre("POST", uri, corps).await;
        id
    }

    async fn sql(&self, requete: &str, liens: &[Uuid]) {
        let mut demande = sqlx::query(requete);
        for lien in liens {
            demande = demande.bind(lien);
        }
        demande.execute(&self.pool).await.expect("préparation SQL");
    }

    async fn uuid(&self, requete: &str) -> Uuid {
        sqlx::query_scalar(requete)
            .bind(self.cabinet)
            .fetch_one(&self.pool)
            .await
            .expect("lecture SQL")
    }

    /// Tout ce que la base tient du dossier restreint, réduit à une empreinte par table.
    async fn empreinte(&self) -> Vec<(String, String)> {
        let tables = sqlx::query_scalar::<_, String>(
            r#"
            SELECT c.table_name::text FROM information_schema.columns c
            JOIN information_schema.tables t USING (table_schema, table_name)
            WHERE c.table_schema = 'public' AND c.column_name = 'dossier_id' AND t.table_type = 'BASE TABLE'
            ORDER BY 1
            "#,
        )
        .fetch_all(&self.pool)
        .await
        .expect("tables d'un dossier");
        assert!(tables.len() > 15, "tables d'un dossier : {tables:?}");
        let parties: Vec<String> = tables
            .iter()
            .map(|table| (table.as_str(), "dossier_id"))
            .chain([("dossiers", "id"), ("dossier_acces", "dossier_id")])
            .map(|(table, colonne)| {
                format!(
                    "SELECT '{table}', md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM {table} x WHERE x.{colonne} = $1"
                )
            })
            .collect();
        sqlx::query_as(&parties.join(" UNION ALL "))
            .bind(self.restreint)
            .fetch_all(&self.pool)
            .await
            .expect("empreinte")
    }
}

/// Stockage S3 où aucun objet n'existe : les liens présignés se calculent sans lui.
async fn stockage_vide() -> ParametresS3 {
    let ecoute = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("port");
    let adresse = format!("http://{}", ecoute.local_addr().expect("adresse"));
    let absent = Router::new().fallback(|| async { StatusCode::NOT_FOUND });
    tokio::spawn(async move { axum::serve(ecoute, absent).await });
    ParametresS3 {
        endpoint_interne: adresse.clone(),
        endpoint_public: adresse,
        region: "essai".to_owned(),
        bucket: "essai".to_owned(),
        access_key_id: "essai".to_owned(),
        secret_access_key: "essai".to_owned(),
    }
}

async fn nouveau_cabinet(pool: &PgPool) -> Uuid {
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1, $2, 'Cabinet fictif', TRUE)")
        .bind(id)
        .bind(format!("restreints-{id}"))
        .execute(pool)
        .await
        .expect("cabinet");
    sqlx::query("UPDATE identite_cabinet SET taux_tva_bp = 2000 WHERE cabinet_id = $1")
        .bind(id)
        .execute(pool)
        .await
        .expect("taux de TVA d'essai");
    id
}

/// Nouveau membre du cabinet, connecté, avec son dossier ouvert ; il a déjà employé `CLE_CONNUE`.
async fn acteur(app: &Router, pool: &PgPool, cabinet: Uuid, nom: &'static str) -> Acteur {
    let id = Uuid::now_v7();
    let email = format!("{id}@cabinet-fictif.example");
    let hash = legalos_api::auth::password::hash_password(DEMO_PASSWORD).expect("hash");
    let secret =
        legalos_api::auth::totp::chiffrer_secret_totp(DEMO_TOTP_SECRET_BASE32.as_bytes(), CLE_TOTP)
            .expect("totp");
    sqlx::query("INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif) VALUES ($1, $2, $3, $4, $5, TRUE)")
        .bind(id).bind(cabinet).bind(&email).bind(hash).bind(secret)
        .execute(pool).await.expect("utilisateur");
    let (statut, session) = appel(
        app,
        "POST",
        "/auth/connexion",
        "",
        json!({ "email": email, "password": DEMO_PASSWORD, "nom_appareil": "essai-restreints" }),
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
    let jeton = acces["access_token"].as_str().expect("jeton").to_owned();
    let dossier = dossier(app, &jeton, false).await;
    let (statut, reponse) = appel(
        app,
        "POST",
        "/repertoires",
        &jeton,
        json!({ "id": Uuid::now_v7(), "dossier_id": dossier, "nom": "Sous-chemise à lui", "idempotence_cle": CLE_CONNUE }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    // De quoi préparer une facture chez lui.
    let mut diligence = diligence_fictive(
        dossier,
        sqlx::query_scalar(
            "SELECT id FROM types_diligence WHERE cabinet_id = $1 AND code = 'forfait'",
        )
        .bind(cabinet)
        .fetch_one(pool)
        .await
        .expect("type de diligence"),
    );
    diligence["id"] = json!(Uuid::now_v7());
    diligence["idempotence_cle"] = json!("diligence");
    let (statut, reponse) = appel(app, "POST", "/diligences", &jeton, diligence).await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    Acteur {
        nom,
        id,
        jeton,
        dossier,
    }
}

async fn dossier(app: &Router, jeton: &str, restreint: bool) -> Uuid {
    let id = Uuid::now_v7();
    let (statut, reponse) = appel(
        app,
        "POST",
        "/dossiers",
        jeton,
        json!({
            "id": id, "idempotence_cle": format!("dossier-{id}"), "nom": "Dossier fictif", "chemise": "kraft",
            "juridiction": "TJ fictif", "numero_rg": "26/00001", "restreint": restreint
        }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    id
}

async fn appel(
    app: &Router,
    methode: &str,
    uri: &str,
    jeton: &str,
    corps: Value,
) -> (StatusCode, Value) {
    let corps = if corps.is_null() {
        Body::empty()
    } else {
        Body::from(corps.to_string())
    };
    let reponse = app
        .clone()
        .oneshot(
            Request::builder()
                .method(methode)
                .uri(uri)
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {jeton}"))
                .body(corps)
                .unwrap(),
        )
        .await
        .unwrap();
    let statut = reponse.status();
    assert_eq!(
        reponse.headers()["cache-control"],
        "no-store",
        "{methode} {uri} : la WebView en garderait une copie"
    );
    let octets = reponse.into_body().collect().await.unwrap().to_bytes();
    (
        statut,
        serde_json::from_slice(&octets).unwrap_or(Value::Null),
    )
}

/// Une demande qui touche le dossier restreint par `cible` : la ligne du chemin, ou celle que nomme le corps.
struct Cas {
    methode: &'static str,
    route: &'static str,
    quoi: &'static str,
    cible: Uuid,
    /// Premier paramètre du chemin quand ce n'est pas la cible.
    chemin: Option<Uuid>,
    /// `{utilisateur_id}` du chemin.
    personne: Uuid,
    corps: Box<dyn Fn(Uuid) -> Value>,
}

impl Cas {
    fn uri(&self, cible: Uuid) -> String {
        let premier = self.chemin.unwrap_or(cible).to_string();
        let mut uri = String::new();
        let mut reste = self.route;
        let mut rang = 0;
        while let Some((avant, apres)) = reste.split_once('{') {
            let (nom, suite) = apres.split_once('}').expect("chemin");
            uri.push_str(avant);
            uri.push_str(&match (rang, nom) {
                (0, _) => premier.clone(),
                (_, "utilisateur_id") => self.personne.to_string(),
                _ => "1".to_owned(),
            });
            rang += 1;
            reste = suite;
        }
        uri + reste
    }

    fn corps(&self, cible: Uuid, cle: &str) -> Value {
        let mut corps = (self.corps)(cible);
        for champ in ["idempotence_cle", "cle_idempotence"] {
            if let Some(valeur) = corps.get_mut(champ) {
                *valeur = json!(cle);
            }
        }
        corps
    }
}

/// La cible est dans le chemin.
fn sur(
    methode: &'static str,
    route: &'static str,
    cible: Uuid,
    corps: impl Fn(Uuid) -> Value + 'static,
) -> Cas {
    Cas {
        methode,
        route,
        quoi: "",
        cible,
        chemin: None,
        personne: Uuid::nil(),
        corps: Box::new(corps),
    }
}

/// La cible est dans le corps ; `chemin` remplit la route si elle a un paramètre.
fn vers(
    methode: &'static str,
    route: &'static str,
    quoi: &'static str,
    chemin: Option<Uuid>,
    cible: Uuid,
    corps: impl Fn(Uuid) -> Value + 'static,
) -> Cas {
    Cas {
        methode,
        route,
        quoi,
        cible,
        chemin: chemin.or(Some(Uuid::nil())),
        personne: Uuid::nil(),
        corps: Box::new(corps),
    }
}

fn cle_seule(_: Uuid) -> Value {
    json!({ "idempotence_cle": "" })
}

fn sans_corps(_: Uuid) -> Value {
    Value::Null
}

/// Lignes du dossier restreint, créées par la personne qui y a droit.
struct Lignes {
    contact: Uuid,
    qualite: Uuid,
    type_diligence: Uuid,
    partie: Uuid,
    intervenant: Uuid,
    instance: Uuid,
    agenda: Uuid,
    intercalaire: Uuid,
    lien_intercalaire: Uuid,
    repertoire: Uuid,
    document: Uuid,
    document_scelle: Uuid,
    temps: Uuid,
    brouillon_temps: Uuid,
    taux: Uuid,
    diligence: Uuid,
    diligence_reservee: Uuid,
    convention: Uuid,
    brouillon: Uuid,
    facture: Uuid,
    compte: Uuid,
    message: Uuid,
    message_a_classer: Uuid,
    message_suggere: Uuid,
    envoi: Uuid,
    /// Dans le dossier ouvert de la même personne.
    diligence_ouverte: Uuid,
    repertoire_ouvert: Uuid,
}

const EXPEDITEUR: &str = "correspondant.confidentiel@example.test";

impl Lignes {
    async fn creer(banc: &Banc) -> Self {
        let dossier = banc.restreint;
        let dans = |suite: &str| format!("/dossiers/{dossier}/{suite}");
        let contact = banc
            .creer(
                "/contacts",
                json!({ "nature": "physique", "nom": "Client fictif", "type_client": "particulier" }),
            )
            .await;
        let qualite = banc
            .uuid("SELECT id FROM qualites WHERE cabinet_id = $1 AND code = 'adversaire'")
            .await;
        let type_diligence = banc
            .uuid("SELECT id FROM types_diligence WHERE cabinet_id = $1 AND code = 'forfait'")
            .await;
        let partie = banc
            .creer(
                &dans("parties"),
                json!({ "role": "client", "nom": "Partie fictive", "contact_id": contact }),
            )
            .await;
        let intervenant = banc
            .creer(
                &dans("intervenants"),
                json!({ "contact_id": contact, "qualite_id": qualite }),
            )
            .await;
        let instance = banc
            .creer(
                &dans("instances"),
                json!({ "ordre": 1, "degre": "premiere_instance", "numero_rg": "26/70001" }),
            )
            .await;
        banc.sql("UPDATE dossier_instances SET a_rapprocher = TRUE, texte_origine_juridiction = 'TJ confidentiel' WHERE id = $1", &[instance]).await;
        let agenda = banc
            .creer(
                &dans("agenda"),
                json!({ "type_element": "tache", "titre": "Tâche fictive", "debut": "2026-12-30T13:00:00Z" }),
            )
            .await;
        let intercalaire = banc
            .creer(&dans("intercalaires"), json!({ "nom": "Pièces fictives" }))
            .await;
        let repertoire = banc
            .creer(
                "/repertoires",
                json!({ "dossier_id": dossier, "nom": "Sous-chemise fictive" }),
            )
            .await;
        let document = banc
            .creer(
                "/documents",
                json!({ "dossier_id": dossier, "nom": "Piece fictive.txt" }),
            )
            .await;
        let document_scelle = banc
            .creer(
                "/documents",
                json!({ "dossier_id": dossier, "nom": "Piece scellee.txt" }),
            )
            .await;
        banc.sql(
            r#"
            INSERT INTO document_versions (id, document_id, numero, empreinte, taille, auteur_id, cle_objet,
                                           cabinet_id, dossier_id, visibilite, dossier_texte, texte)
            SELECT gen_random_uuid(), id, 1, 'ab', 1, $2, 'documents/' || id || '/v1',
                   cabinet_id, dossier_id, visibilite, dossier_texte, ''
            FROM documents WHERE id = $1
            "#,
            &[document_scelle, banc.membre.id],
        )
        .await;
        let lien_intercalaire = banc
            .creer(
                &format!("/intercalaires/{intercalaire}/elements"),
                json!({ "type_element": "piece", "element_id": document }),
            )
            .await;
        let temps = banc
            .creer(
                "/temps",
                json!({ "dossier_id": dossier, "minutes": 30, "libelle": "Temps fictif", "taux_centimes_heure": 20_000 }),
            )
            .await;
        let brouillon_temps = banc
            .creer(
                "/brouillons-facture",
                json!({
                    "dossier_id": dossier, "temps_id": temps, "libelle": "Temps fictif", "ht_centimes": 10_000,
                    "taux_centimes_heure": 20_000
                }),
            )
            .await;
        let taux = banc
            .creer(
                "/taux-horaires",
                json!({ "dossier_id": dossier, "centimes_par_heure": 20_000 }),
            )
            .await;
        let diligence = banc
            .creer("/diligences", diligence_fictive(dossier, type_diligence))
            .await;
        let diligence_reservee = banc
            .creer("/diligences", diligence_fictive(dossier, type_diligence))
            .await;
        let brouillon = banc
            .creer(
                "/diligences/preparer-facture",
                json!({ "dossier_id": dossier, "diligence_ids": [diligence_reservee] }),
            )
            .await;
        let convention = banc
            .creer(
                "/conventions",
                json!({ "dossier_id": dossier, "statut": "brouillon", "mode": "forfait" }),
            )
            .await;
        // Facture validée en base, avec ses copies : la validation demande une identité complète et Typst.
        let facture = Uuid::now_v7();
        banc.par_membre("POST", "/factures", facture_fictive(facture, dossier))
            .await;
        banc.sql("UPDATE factures SET statut = 'validee', numero = 1, date_emission = CURRENT_DATE, date_echeance = CURRENT_DATE WHERE id = $1", &[facture]).await;
        banc.sql("INSERT INTO facture_artefacts (facture_id, cii_xml, pdf_octets) VALUES ($1, '<cii/>', '\\x25504446')", &[facture]).await;

        let compte = Uuid::now_v7();
        banc.sql("INSERT INTO comptes_mail (id, cabinet_id, type_compte, adresse, secret_ref) VALUES ($1, $2, 'classement', $1::text || '@example.test', 'essai')", &[compte, banc.cabinet]).await;
        let [message, message_a_classer, message_suggere, envoi] =
            std::array::from_fn(|_| Uuid::now_v7());
        for (rang, id, etat, expediteur) in [
            (1, message, "classe", EXPEDITEUR),
            (2, message_a_classer, "a_classer", "greffe@example.test"),
            (3, message_suggere, "suggestion", "greffe@example.test"),
        ] {
            banc.sql(&format!("INSERT INTO messages (id, cabinet_id, compte_id, dossier_id, suggestion_dossier_id, message_id, uid_validity, uid, objet, expediteur, etat_classement) VALUES ($1, $2, $3, CASE WHEN '{etat}' = 'classe' THEN $4::uuid END, CASE WHEN '{etat}' = 'suggestion' THEN $4::uuid END, '<' || $1::text || '@example.test>', 1, {rang}, 'Courrier confidentiel', '{expediteur}', '{etat}')"), &[id, banc.cabinet, compte, dossier]).await;
        }
        banc.sql("INSERT INTO contenus_messages (message_id_ref, cabinet_id, html_nettoye, texte_brut) VALUES ($1, $2, '', 'Texte confidentiel')", &[message, banc.cabinet]).await;
        // Envoi d'avant la migration 038, sans auteur : visible de tout le cabinet.
        banc.sql("INSERT INTO file_envoi (id, cabinet_id, compte_id, dossier_id, message_id, destinataire, objet, etat) VALUES ($1, $2, $3, $4, '<' || $1::text || '@example.test>', 'client@example.test', 'Envoi confidentiel', 'brouillon')", &[envoi, banc.cabinet, compte, dossier]).await;
        let diligence_ouverte = banc
            .creer(
                "/diligences",
                diligence_fictive(banc.membre.dossier, type_diligence),
            )
            .await;
        let repertoire_ouvert = banc
            .creer(
                "/repertoires",
                json!({ "dossier_id": banc.membre.dossier, "nom": "Sous-chemise ouverte" }),
            )
            .await;
        Self {
            diligence_ouverte,
            repertoire_ouvert,
            contact,
            qualite,
            type_diligence,
            partie,
            intervenant,
            instance,
            agenda,
            intercalaire,
            lien_intercalaire,
            repertoire,
            document,
            document_scelle,
            temps,
            brouillon_temps,
            taux,
            diligence,
            diligence_reservee,
            convention,
            brouillon,
            facture,
            compte,
            message,
            message_a_classer,
            message_suggere,
            envoi,
        }
    }

    /// Lecture, création, modification et suppression, dans un ordre où la personne qui a le droit les réussit toutes.
    fn cas(&self, banc: &Banc) -> Vec<Cas> {
        let dossier = banc.restreint;
        let ouvert = banc.membre.dossier;
        let (contact, qualite, type_diligence) = (self.contact, self.qualite, self.type_diligence);
        let (document, diligence_visee) = (self.document, self.diligence);
        let revision = |champ: &'static str, valeur: Value| {
            move |_: Uuid| {
                let mut corps = json!({ "base_revision": 1, "idempotence_cle": "" });
                corps[champ] = valeur.clone();
                corps
            }
        };
        vec![
            // Dossier.
            sur(
                "PATCH",
                "/dossiers/{dossier_id}",
                dossier,
                revision("nom", json!("Autre nom")),
            ),
            sur(
                "POST",
                "/dossiers/{dossier_id}/appliquer-modele-arborescence",
                dossier,
                cle_seule,
            ),
            sur("GET", "/dossiers/{dossier_id}/membres", dossier, sans_corps),
            sur(
                "POST",
                "/dossiers/{dossier_id}/restreindre",
                dossier,
                |_| json!({}),
            ),
            Cas {
                personne: banc.ecarte.id,
                ..sur(
                    "PUT",
                    "/dossiers/{dossier_id}/membres/{utilisateur_id}",
                    dossier,
                    sans_corps,
                )
            },
            Cas {
                personne: banc.ecarte.id,
                ..sur(
                    "DELETE",
                    "/dossiers/{dossier_id}/membres/{utilisateur_id}",
                    dossier,
                    sans_corps,
                )
            },
            sur(
                "GET",
                "/dossiers/{dossier_id}/chrono-mails",
                dossier,
                sans_corps,
            ),
            sur(
                "POST",
                "/dossiers/{dossier_id}/parties",
                dossier,
                partie_fictive,
            ),
            sur("POST", "/dossiers/{dossier_id}/liens", dossier, move |_| {
                lien_fictif(Uuid::now_v7(), ouvert)
            }),
            vers(
                "POST",
                "/dossiers/{dossier_id}/liens",
                "dossier lié",
                Some(ouvert),
                dossier,
                |lie| lien_fictif(Uuid::now_v7(), lie),
            ),
            sur(
                "PATCH",
                "/parties/{partie_id}",
                self.partie,
                revision("nom", json!("Autre nom")),
            ),
            sur(
                "POST",
                "/dossiers/{dossier_id}/intervenants",
                dossier,
                move |_| intervenant_fictif(Uuid::now_v7(), contact, qualite),
            ),
            sur("POST", "/dossiers/{dossier_id}/instances", dossier, |_| {
                instance_fictive(Uuid::now_v7(), 2)
            }),
            sur(
                "PATCH",
                "/dossier-instances/{instance_id}",
                self.instance,
                |_| json!({ "base_revision": 1, "numero_rg": "26/70002" }),
            ),
            sur("POST", "/dossiers/{dossier_id}/agenda", dossier, |_| {
                tache_fictive(Uuid::now_v7())
            }),
            sur(
                "PATCH",
                "/agenda/{element_id}",
                self.agenda,
                revision("titre", json!("Autre titre")),
            ),
            sur(
                "POST",
                "/dossiers/{dossier_id}/intercalaires",
                dossier,
                |_| json!({ "id": Uuid::now_v7(), "idempotence_cle": "", "nom": "Autre intercalaire" }),
            ),
            sur(
                "PATCH",
                "/intercalaires/{intercalaire_id}",
                self.intercalaire,
                revision("nom", json!("Autre nom")),
            ),
            sur(
                "POST",
                "/intercalaires/{intercalaire_id}/elements",
                self.intercalaire,
                {
                    let facture = self.facture;
                    move |_| json!({ "id": Uuid::now_v7(), "idempotence_cle": "", "type_element": "facture", "element_id": facture })
                },
            ),
            // Documents.
            vers(
                "POST",
                "/repertoires",
                "",
                None,
                dossier,
                |d| json!({ "id": Uuid::now_v7(), "dossier_id": d, "nom": Uuid::now_v7(), "idempotence_cle": "" }),
            ),
            sur(
                "PATCH",
                "/repertoires/{repertoire_id}",
                self.repertoire,
                revision("nom", json!("Autre nom")),
            ),
            sur(
                "POST",
                "/repertoires/{repertoire_id}/corbeille",
                self.repertoire,
                cle_seule,
            ),
            sur(
                "POST",
                "/repertoires/{repertoire_id}/restaurer",
                self.repertoire,
                cle_seule,
            ),
            vers("POST", "/documents", "", None, dossier, |d| {
                document_fictif(Uuid::now_v7(), d)
            }),
            sur(
                "PATCH",
                "/documents/{document_id}",
                document,
                revision("nom", json!("Autre.txt")),
            ),
            sur(
                "POST",
                "/documents/{document_id}/corbeille",
                document,
                cle_seule,
            ),
            sur(
                "POST",
                "/documents/{document_id}/restaurer",
                document,
                cle_seule,
            ),
            sur(
                "POST",
                "/documents/{document_id}/versions",
                document,
                |_| json!({}),
            ),
            sur(
                "POST",
                "/documents/{document_id}/versions/{numero}/sceller",
                document,
                |_| json!({ "empreinte": "ab", "idempotence_cle": "" }),
            ),
            sur(
                "GET",
                "/documents/{document_id}/versions/{numero}",
                self.document_scelle,
                sans_corps,
            ),
            // Temps, taux, diligences, conventions.
            vers("POST", "/temps", "", None, dossier, |d| {
                temps_fictif(Uuid::now_v7(), d)
            }),
            sur(
                "PATCH",
                "/temps/{temps_id}",
                self.temps,
                revision("minutes", json!(45)),
            ),
            vers("POST", "/brouillons-facture", "", None, dossier, {
                let temps = self.temps;
                move |d| brouillon_temps_fictif(Uuid::now_v7(), d, temps)
            }),
            vers(
                "POST",
                "/brouillons-facture",
                "temps repris",
                None,
                self.temps,
                move |t| brouillon_temps_fictif(Uuid::now_v7(), ouvert, t),
            ),
            sur(
                "PATCH",
                "/brouillons-facture/{brouillon_id}",
                self.brouillon_temps,
                revision("libelle", json!("Autre")),
            ),
            vers("POST", "/taux-horaires", "", None, dossier, |d| {
                taux_fictif(Uuid::now_v7(), Some(d), None)
            }),
            vers(
                "POST",
                "/taux-horaires",
                "partie visée",
                None,
                self.partie,
                |p| taux_fictif(Uuid::now_v7(), None, Some(p)),
            ),
            sur(
                "PATCH",
                "/taux-horaires/{taux_id}",
                self.taux,
                revision("centimes_par_heure", json!(21_000)),
            ),
            vers("POST", "/diligences", "", None, dossier, move |d| {
                let mut corps = diligence_fictive(d, type_diligence);
                corps["id"] = json!(Uuid::now_v7());
                corps["idempotence_cle"] = json!("");
                corps
            }),
            sur(
                "PATCH",
                "/diligences/{diligence_id}",
                self.diligence,
                revision("description", json!("Autre")),
            ),
            vers(
                "POST",
                "/diligences/preparer-facture",
                "",
                None,
                dossier,
                move |d| json!({ "id": Uuid::now_v7(), "dossier_id": d, "idempotence_cle": "", "diligence_ids": [diligence_visee] }),
            ),
            vers("POST", "/conventions", "", None, dossier, |d| {
                convention_fictive(Uuid::now_v7(), d)
            }),
            sur(
                "PATCH",
                "/conventions/{convention_id}",
                self.convention,
                revision("statut", json!("envoyee")),
            ),
            // Factures.
            vers("POST", "/factures", "", None, dossier, |d| {
                facture_fictive(Uuid::now_v7(), d)
            }),
            sur("POST", "/factures/{id}/valider", self.facture, sans_corps),
            sur("GET", "/factures/{id}/cii", self.facture, sans_corps),
            sur("GET", "/factures/{id}/pdf", self.facture, sans_corps),
            sur(
                "POST",
                "/factures/{id}/emettre",
                self.facture,
                |_| json!({ "cle_idempotence": "" }),
            ),
            sur(
                "POST",
                "/factures/{id}/encaissements",
                self.facture,
                |_| json!({ "cle_idempotence": "", "montant_centimes": 100, "date_reglement": "2026-12-01" }),
            ),
            sur(
                "POST",
                "/factures/{id}/avoir",
                self.facture,
                |_| json!({ "id": Uuid::now_v7() }),
            ),
            sur("GET", "/factures/{id}/relances", self.facture, sans_corps),
            sur(
                "POST",
                "/factures/{id}/relances/apercu",
                self.facture,
                sans_corps,
            ),
            sur("POST", "/factures/{id}/relances", self.facture, {
                let envoi = self.envoi;
                move |_| json!({ "idempotence_cle": "", "envoi_id": envoi })
            }),
            sur(
                "POST",
                "/factures/{id}/irrecouvrable",
                self.facture,
                |_| json!({ "motif": "Essai" }),
            ),
            sur(
                "POST",
                "/factures/{id}/irrecouvrable/lever",
                self.facture,
                sans_corps,
            ),
            // Messagerie.
            sur(
                "POST",
                "/messagerie/messages/{message_id}/corps",
                self.message,
                sans_corps,
            ),
            sur(
                "POST",
                "/messagerie/messages/{message_id}/actions",
                self.message,
                |_| json!({ "genre": "lu", "idempotence_cle": "" }),
            ),
            sur(
                "POST",
                "/messagerie/messages/{message_id}/classer",
                self.message,
                move |_| json!({ "dossier_id": ouvert }),
            ),
            vers(
                "POST",
                "/messagerie/messages/{message_id}/classer",
                "dossier visé",
                Some(self.message_a_classer),
                dossier,
                |d| json!({ "dossier_id": d }),
            ),
            sur(
                "POST",
                "/messagerie/messages/{message_id}/accepter-suggestion",
                self.message_suggere,
                sans_corps,
            ),
            vers(
                "POST",
                "/messagerie/composition",
                "message d'origine",
                None,
                self.message,
                |m| json!({ "genre": "reponse", "message_id": m }),
            ),
            vers(
                "PUT",
                "/messagerie/brouillons/{id}",
                "dossier visé",
                Some(Uuid::now_v7()),
                dossier,
                |d| json!({ "dossier_id": d, "objet": "Essai" }),
            ),
            vers(
                "POST",
                "/messagerie/file-envoi",
                "dossier visé",
                None,
                dossier,
                |d| {
                    json!({
                        "id": Uuid::now_v7(), "idempotence_cle": "", "dossier_id": d, "destinataire": "client@example.test", "objet": "Essai",
                        "corps": "Essai"
                    })
                },
            ),
            sur(
                "POST",
                "/messagerie/file-envoi/{id}/mettre-en-attente",
                self.envoi,
                sans_corps,
            ),
            sur(
                "POST",
                "/messagerie/file-envoi/{id}/traiter",
                self.envoi,
                sans_corps,
            ),
            sur(
                "POST",
                "/messagerie/file-envoi/{id}/annuler",
                self.envoi,
                sans_corps,
            ),
            vers(
                "POST",
                "/diligences/{diligence_id}/deplacer",
                "dossier visé",
                Some(self.diligence_ouverte),
                dossier,
                |d| json!({ "dossier_cible_id": d, "base_revision": 1, "idempotence_cle": "" }),
            ),
            vers(
                "PATCH",
                "/repertoires/{repertoire_id}",
                "parent visé",
                Some(self.repertoire_ouvert),
                self.repertoire,
                |p| json!({ "base_revision": 1, "idempotence_cle": "", "parent_id": p }),
            ),
            // Suppressions.
            sur(
                "POST",
                "/diligences/{diligence_id}/retirer-brouillon",
                self.diligence_reservee,
                sans_corps,
            ),
            sur("DELETE", "/factures/{id}", self.brouillon, sans_corps),
            sur(
                "POST",
                "/diligences/{diligence_id}/deplacer",
                self.diligence_reservee,
                move |_| json!({ "dossier_cible_id": ouvert, "base_revision": 1, "idempotence_cle": "" }),
            ),
            sur(
                "DELETE",
                "/diligences/{diligence_id}",
                self.diligence_reservee,
                sans_corps,
            ),
            sur(
                "DELETE",
                "/intercalaire-elements/{element_lien_id}",
                self.lien_intercalaire,
                cle_seule,
            ),
            sur(
                "DELETE",
                "/intercalaires/{intercalaire_id}",
                self.intercalaire,
                cle_seule,
            ),
            sur(
                "DELETE",
                "/agenda/{element_id}",
                self.agenda,
                |_| json!({ "confirmer": true, "idempotence_cle": "" }),
            ),
            sur(
                "POST",
                "/dossiers/{dossier_id}/rouvrir",
                dossier,
                sans_corps,
            ),
        ]
    }

    /// Création dans un dossier ouvert à l'acteur, sous l'identifiant d'une ligne du dossier restreint.
    fn identifiants_pris(&self, banc: &Banc, acteur: &Acteur) -> Vec<Cas> {
        let d = acteur.dossier;
        let (contact, qualite, temps) = (self.contact, self.qualite, self.temps);
        let type_diligence = self.type_diligence;
        let sous = |route, chemin, cible, corps: Box<dyn Fn(Uuid) -> Value>| Cas {
            methode: "POST",
            route,
            quoi: "identifiant pris",
            cible,
            chemin: Some(chemin),
            personne: Uuid::nil(),
            corps,
        };
        vec![
            sous(
                "/dossiers",
                d,
                banc.restreint,
                Box::new(|id| {
                    json!({
                        "id": id, "idempotence_cle": "", "nom": "Dossier fictif", "chemise": "kraft", "juridiction": "TJ fictif",
                        "numero_rg": "26/00001", "restreint": false
                    })
                }),
            ),
            sous(
                "/dossiers/{dossier_id}/parties",
                d,
                self.partie,
                Box::new(
                    |id| json!({ "id": id, "idempotence_cle": "", "role": "client", "nom": "Partie fictive" }),
                ),
            ),
            sous(
                "/dossiers/{dossier_id}/intervenants",
                d,
                self.intervenant,
                Box::new(move |id| intervenant_fictif(id, contact, qualite)),
            ),
            sous(
                "/dossiers/{dossier_id}/instances",
                d,
                self.instance,
                Box::new(|id| instance_fictive(id, 1)),
            ),
            sous(
                "/dossiers/{dossier_id}/agenda",
                d,
                self.agenda,
                Box::new(tache_fictive),
            ),
            sous(
                "/dossiers/{dossier_id}/intercalaires",
                d,
                self.intercalaire,
                Box::new(|id| json!({ "id": id, "idempotence_cle": "", "nom": "Intercalaire" })),
            ),
            sous(
                "/repertoires",
                d,
                self.repertoire,
                Box::new(
                    move |id| json!({ "id": id, "dossier_id": d, "nom": "Sous-chemise prise", "idempotence_cle": "" }),
                ),
            ),
            sous(
                "/documents",
                d,
                self.document,
                Box::new(move |id| document_fictif(id, d)),
            ),
            sous(
                "/temps",
                d,
                self.temps,
                Box::new(move |id| temps_fictif(id, d)),
            ),
            sous(
                "/brouillons-facture",
                d,
                self.brouillon_temps,
                Box::new(move |id| brouillon_temps_fictif(id, d, temps)),
            ),
            sous(
                "/taux-horaires",
                d,
                self.taux,
                Box::new(move |id| taux_fictif(id, Some(d), None)),
            ),
            sous(
                "/diligences",
                d,
                self.diligence,
                Box::new(move |id| {
                    let mut corps = diligence_fictive(d, type_diligence);
                    corps["id"] = json!(id);
                    corps["idempotence_cle"] = json!("");
                    corps
                }),
            ),
            sous(
                "/diligences/preparer-facture",
                d,
                self.brouillon,
                Box::new(move |id| json!({ "id": id, "dossier_id": d, "idempotence_cle": "" })),
            ),
            sous(
                "/conventions",
                d,
                self.convention,
                Box::new(move |id| convention_fictive(id, d)),
            ),
            sous(
                "/factures",
                d,
                self.brouillon,
                Box::new(move |id| facture_fictive(id, d)),
            ),
        ]
    }
}

fn partie_fictive(_: Uuid) -> Value {
    json!({ "id": Uuid::now_v7(), "idempotence_cle": "", "role": "client", "nom": "Partie fictive" })
}

fn lien_fictif(id: Uuid, lie: Uuid) -> Value {
    json!({ "id": id, "idempotence_cle": "", "lie_a_id": lie })
}

fn intervenant_fictif(id: Uuid, contact: Uuid, qualite: Uuid) -> Value {
    json!({ "id": id, "idempotence_cle": "", "contact_id": contact, "qualite_id": qualite })
}

fn instance_fictive(id: Uuid, ordre: i32) -> Value {
    json!({ "id": id, "idempotence_cle": "", "ordre": ordre, "degre": "appel" })
}

fn tache_fictive(id: Uuid) -> Value {
    json!({
        "id": id, "idempotence_cle": "", "type_element": "tache", "titre": "Tâche",
        "debut": "2026-12-30T13:00:00Z"
    })
}

fn document_fictif(id: Uuid, dossier: Uuid) -> Value {
    json!({ "id": id, "dossier_id": dossier, "nom": format!("{}.txt", Uuid::now_v7()), "idempotence_cle": "" })
}

fn temps_fictif(id: Uuid, dossier: Uuid) -> Value {
    json!({
        "id": id, "dossier_id": dossier, "minutes": 30, "libelle": "Temps fictif", "taux_centimes_heure": 20_000,
        "idempotence_cle": ""
    })
}

fn brouillon_temps_fictif(id: Uuid, dossier: Uuid, temps: Uuid) -> Value {
    json!({
        "id": id, "dossier_id": dossier, "temps_id": temps, "libelle": "Temps fictif", "ht_centimes": 10_000,
        "taux_centimes_heure": 20_000, "idempotence_cle": ""
    })
}

fn taux_fictif(id: Uuid, dossier: Option<Uuid>, partie: Option<Uuid>) -> Value {
    json!({
        "id": id, "dossier_id": dossier, "client_partie_id": partie, "centimes_par_heure": 20_000,
        "idempotence_cle": ""
    })
}

fn diligence_fictive(dossier: Uuid, type_id: Uuid) -> Value {
    json!({
        "dossier_id": dossier, "date_diligence": "2026-12-01", "type_id": type_id, "quantite_milli": 1_000,
        "prix_unitaire_centimes": 10_000, "description": "Diligence fictive"
    })
}

fn convention_fictive(id: Uuid, dossier: Uuid) -> Value {
    json!({ "id": id, "dossier_id": dossier, "statut": "brouillon", "mode": "forfait", "idempotence_cle": "" })
}

fn facture_fictive(id: Uuid, dossier: Uuid) -> Value {
    json!({
        "id": id, "dossier_id": dossier, "type_client": "particulier",
        "lignes": [{ "libelle": "Honoraires fictifs", "nature": "honoraires", "montant_ht_centimes": 12_300 }]
    })
}

fn refus_attendu(reponse: &(StatusCode, Value)) -> bool {
    reponse.0 == StatusCode::NOT_FOUND
        && reponse.1["code"] == "not_found"
        && reponse
            .1
            .as_object()
            .is_some_and(|corps| corps.keys().all(|cle| cle == "code" || cle == "message"))
}

#[tokio::test]
async fn un_collaborateur_ecarte_ne_lit_ni_n_ecrit_rien_d_un_dossier_restreint() {
    let banc = Banc::nouveau().await;
    let lignes = Lignes::creer(&banc).await;
    let cas = lignes.cas(&banc);
    let mut fautes = Vec::new();
    let mut avant = banc.empreinte().await;

    for acteur in [&banc.ecarte, &banc.externe] {
        for un in &cas {
            let essai = |cible: Uuid, cle: String| {
                let (uri, corps) = (un.uri(cible), un.corps(cible, &cle));
                let banc = &banc;
                async move {
                    let reponse = appel(&banc.app, un.methode, &uri, &acteur.jeton, corps).await;
                    let texte = reponse.1.to_string().replace(&cible.to_string(), "cible");
                    (refus_attendu(&reponse), format!("{} {texte}", reponse.0))
                }
            };
            let neuve = || format!("neuve-{}", Uuid::now_v7());
            let inconnu = essai(Uuid::now_v7(), neuve()).await;
            let demande = essai(un.cible, neuve()).await;
            let rejeu = essai(un.cible, CLE_CONNUE.to_owned()).await;
            // Un retrait rejoué ne sait pas si la ligne est partie : il répond alors pareil pour toute ligne invisible.
            let rejeu_inconnu = essai(Uuid::now_v7(), CLE_CONNUE.to_owned()).await;
            for (nom, reponse, admis) in [
                ("demande", &demande, demande == inconnu),
                (
                    "rejeu",
                    &rejeu,
                    rejeu == inconnu || (rejeu == rejeu_inconnu && rejeu.1.starts_with("200")),
                ),
            ] {
                if !inconnu.0 || !admis {
                    fautes.push(format!(
                        "{} {} {} [{}, {nom}] : {} (identifiant inconnu : {})",
                        un.methode, un.route, un.quoi, acteur.nom, reponse.1, inconnu.1
                    ));
                }
            }
            constater(&banc, &mut avant, &mut fautes, un, acteur).await;
        }
        for un in lignes.identifiants_pris(&banc, acteur) {
            for (essai, cle) in [
                ("demande", format!("neuve-{}", Uuid::now_v7())),
                ("rejeu", CLE_CONNUE.to_owned()),
            ] {
                let corps = un.corps(un.cible, &cle);
                let reponse = appel(
                    &banc.app,
                    un.methode,
                    &un.uri(un.cible),
                    &acteur.jeton,
                    corps,
                )
                .await;
                if !refus_attendu(&reponse) {
                    fautes.push(format!(
                        "{} {} {} [{}, {essai}] : {} {}",
                        un.methode, un.route, un.quoi, acteur.nom, reponse.0, reponse.1
                    ));
                }
            }
            constater(&banc, &mut avant, &mut fautes, &un, acteur).await;
        }
    }
    assert!(
        fautes.is_empty(),
        "{} fautes :\n{}",
        fautes.len(),
        fautes.join("\n")
    );

    // Témoin : les mêmes demandes, par la personne qui a le droit, trouvent la ligne.
    let muets: Vec<String> = {
        let mut muets = Vec::new();
        for un in &cas {
            let corps = un.corps(un.cible, &format!("membre-{}", Uuid::now_v7()));
            let (statut, reponse) = appel(
                &banc.app,
                un.methode,
                &un.uri(un.cible),
                &banc.membre.jeton,
                corps,
            )
            .await;
            println!("témoin {} {} {} : {statut}", un.methode, un.route, un.quoi);
            if statut == StatusCode::NOT_FOUND {
                muets.push(format!(
                    "{} {} {} : {reponse}",
                    un.methode, un.route, un.quoi
                ));
            }
        }
        muets
    };
    assert!(
        muets.is_empty(),
        "témoins sans effet :\n{}",
        muets.join("\n")
    );

    let mut contrat = serde_json::to_value(ApiDoc::openapi()).expect("contrat");
    let fautes = fautes_de_classement(&contrat, &cas);
    assert!(fautes.is_empty(), "{}", fautes.join("\n"));
    // Le contrôle voit une route oubliée et une route mal classée.
    contrat["paths"]["/dossiers/{dossier_id}/oubliee"] = json!({ "get": {} });
    contrat["paths"]["/qualites"]["post"]["responses"]["200"] =
        contrat["paths"]["/parties/{partie_id}"]["patch"]["responses"]["200"].clone();
    assert_eq!(fautes_de_classement(&contrat, &cas).len(), 2);
}

/// Relève une écriture dans le dossier restreint, puis repart de l'état constaté.
async fn constater(
    banc: &Banc,
    avant: &mut Vec<(String, String)>,
    fautes: &mut Vec<String>,
    un: &Cas,
    acteur: &Acteur,
) {
    let apres = banc.empreinte().await;
    let ecrites: Vec<&str> = avant
        .iter()
        .zip(&apres)
        .filter(|(a, b)| a != b)
        .map(|(a, _)| a.0.as_str())
        .collect();
    if !ecrites.is_empty() {
        fautes.push(format!(
            "{} {} {} [{}] : ÉCRITURE dans {}",
            un.methode,
            un.route,
            un.quoi,
            acteur.nom,
            ecrites.join(", ")
        ));
    }
    *avant = apres;
}

/// Toute route du contrat est essayée ici, ou classée hors dossier ; une route hors dossier ne parle d'aucun dossier.
fn fautes_de_classement(contrat: &Value, cas: &[Cas]) -> Vec<String> {
    let mut classees: BTreeSet<String> = cas
        .iter()
        .map(|un| format!("{} {}", un.methode, un.route))
        .collect();
    classees.insert("POST /dossiers".to_owned());
    classees.insert("POST /messagerie/brouillons/{id}/envoyer".to_owned());
    let mut fautes = Vec::new();
    for (methode, chemin) in HORS_DOSSIER.iter().chain(A_L_AUTEUR).chain(LISTES) {
        if !classees.insert(format!("{methode} {chemin}")) {
            fautes.push(format!("{methode} {chemin} : classée deux fois"));
        }
    }
    for (chemin, operations) in contrat["paths"].as_object().expect("chemins") {
        for (methode, operation) in operations.as_object().expect("opérations") {
            let route = format!("{} {chemin}", methode.to_uppercase());
            if !classees.remove(&route) {
                fautes.push(format!("{route} : sans essai, ni classée hors dossier"));
            }
            let hors_dossier = HORS_DOSSIER
                .iter()
                .any(|(m, c)| format!("{m} {c}") == route);
            if hors_dossier && parle_d_un_dossier(operation, contrat, &mut BTreeSet::new()) {
                fautes.push(format!(
                    "{route} : classée hors dossier, mais porte un dossier"
                ));
            }
        }
    }
    fautes.extend(
        classees
            .iter()
            .map(|route| format!("{route} : absente du contrat")),
    );
    fautes
}

/// `dossier_id` (ou `dossier_cible_id`, `lie_a_id`…) dans la requête ou la réponse, schémas référencés compris.
fn parle_d_un_dossier(noeud: &Value, contrat: &Value, vus: &mut BTreeSet<String>) -> bool {
    match noeud {
        Value::Object(champs) => champs.iter().any(|(cle, valeur)| {
            if cle == "$ref" {
                let nom = valeur.as_str().unwrap_or_default().to_owned();
                let pointeur = nom.trim_start_matches('#').to_owned();
                return vus.insert(nom)
                    && contrat
                        .pointer(&pointeur)
                        .is_some_and(|schema| parle_d_un_dossier(schema, contrat, vus));
            }
            (cle.contains("dossier") && cle.ends_with("_id"))
                || parle_d_un_dossier(valeur, contrat, vus)
        }),
        Value::Array(valeurs) => valeurs.iter().any(|v| parle_d_un_dossier(v, contrat, vus)),
        Value::String(texte) => texte == "dossier_id",
        _ => false,
    }
}

/// Une clé de relance est commune au cabinet : elle ne rend pas la relance d'une facture hors des droits.
#[tokio::test]
async fn la_cle_d_une_relance_ne_rend_pas_celle_d_un_dossier_restreint() {
    let banc = Banc::nouveau().await;
    let lignes = Lignes::creer(&banc).await;
    let cle = format!("relance-{}", Uuid::now_v7());
    sqlx::query("INSERT INTO facture_relances (id, cabinet_id, facture_id, niveau, envoi_id, destinataire, objet, auteur_id, idempotence_cle) VALUES ($1, $2, $3, 1, $4, 'client@example.test', 'Rappel confidentiel', $5, $6)")
        .bind(Uuid::now_v7()).bind(banc.cabinet).bind(lignes.facture).bind(lignes.envoi).bind(banc.membre.id).bind(&cle)
        .execute(&banc.pool).await.expect("relance");
    let corps = json!({ "idempotence_cle": cle, "envoi_id": lignes.envoi });
    for facture in [lignes.facture, Uuid::now_v7()] {
        let uri = format!("/factures/{facture}/relances");
        let reponse = appel(&banc.app, "POST", &uri, &banc.ecarte.jeton, corps.clone()).await;
        assert!(refus_attendu(&reponse), "{reponse:?}");
    }
    let uri = format!("/factures/{}/relances", lignes.facture);
    let rejeu = banc.par_membre("POST", &uri, corps).await;
    assert_eq!(rejeu["objet"], "Rappel confidentiel");
}

/// L'auteur retiré du dossier garde la lecture de son courrier, mais n'y fait plus rien partir.
#[tokio::test]
async fn un_auteur_retire_du_dossier_n_y_envoie_plus_rien() {
    let banc = Banc::nouveau().await;
    let lignes = Lignes::creer(&banc).await;
    let brouillon = Uuid::now_v7();
    let (statut, reponse) = appel(
        &banc.app,
        "PUT",
        &format!("/messagerie/brouillons/{brouillon}"),
        &banc.ecarte.jeton,
        json!({ "dossier_id": banc.ecarte.dossier, "a": ["client@example.test"], "objet": "Son courrier", "corps": "Essai" }),
    )
    .await;
    assert_eq!(statut, StatusCode::OK, "{reponse}");
    banc.sql(
        "UPDATE brouillons_message SET dossier_id = $2 WHERE id = $1",
        &[brouillon, banc.restreint],
    )
    .await;
    banc.sql(
        "UPDATE file_envoi SET auteur_id = $2 WHERE id = $1",
        &[lignes.envoi, banc.ecarte.id],
    )
    .await;
    let avant = banc.empreinte().await;
    for uri in [
        format!("/messagerie/brouillons/{brouillon}/envoyer"),
        format!("/messagerie/file-envoi/{}/mettre-en-attente", lignes.envoi),
        format!("/messagerie/file-envoi/{}/traiter", lignes.envoi),
    ] {
        let reponse = appel(&banc.app, "POST", &uri, &banc.ecarte.jeton, Value::Null).await;
        assert!(refus_attendu(&reponse), "{uri} : {reponse:?}");
    }
    assert_eq!(banc.empreinte().await, avant, "rien n'est écrit");
    let (_, envois) = appel(
        &banc.app,
        "GET",
        "/messagerie/file-envoi",
        &banc.ecarte.jeton,
        Value::Null,
    )
    .await;
    assert!(
        envois.to_string().contains("Envoi confidentiel"),
        "{envois}"
    );
}

#[tokio::test]
async fn les_listes_taisent_un_dossier_restreint_sans_requete_par_ligne() {
    let banc = Banc::nouveau().await;
    let lignes = Lignes::creer(&banc).await;
    // Le nom d'une partie du dossier restreint entre au journal de la fiche.
    banc.par_membre(
        "PATCH",
        &format!("/parties/{}", lignes.partie),
        json!({ "base_revision": 1, "idempotence_cle": "partie", "nom": "Nom confidentiel" }),
    )
    .await;
    let listes = [
        (
            "/cabinet/referentiel/a-rapprocher".to_owned(),
            "TJ confidentiel",
        ),
        (
            format!("/contacts/{}/historique", lignes.contact),
            "Nom confidentiel",
        ),
        ("/messagerie/messages".to_owned(), EXPEDITEUR),
        ("/messagerie/messages".to_owned(), "\"suggestion\""),
        (
            "/messagerie/recherche?q=correspondant".to_owned(),
            EXPEDITEUR,
        ),
        (
            "/messagerie/destinataires?q=correspondant".to_owned(),
            EXPEDITEUR,
        ),
        ("/messagerie/file-envoi".to_owned(), "Envoi confidentiel"),
    ];
    let dossier = banc.restreint.to_string();
    let mut fautes = Vec::new();
    for (uri, secret) in &listes {
        let (statut, vu) = appel(&banc.app, "GET", uri, &banc.membre.jeton, Value::Null).await;
        assert_eq!(statut, StatusCode::OK, "{uri} : {vu}");
        assert!(vu.to_string().contains(secret), "témoin {uri} : {vu}");
        let (statut, vu) = appel(&banc.app, "GET", uri, &banc.ecarte.jeton, Value::Null).await;
        assert_eq!(statut, StatusCode::OK, "{uri} : {vu}");
        let vu = vu.to_string();
        if vu.contains(secret) || vu.contains(&dossier) {
            fautes.push(format!("{uri} : {vu}"));
        }
    }
    assert!(
        fautes.is_empty(),
        "listes bavardes :\n{}",
        fautes.join("\n")
    );

    let mesurer = || async {
        let mut nombres = Vec::new();
        for (uri, _) in &listes {
            REQUETES.with(|nombre| nombre.set(0));
            let _ = appel(&banc.app, "GET", uri, &banc.membre.jeton, Value::Null).await;
            nombres.push(REQUETES.with(Cell::get));
        }
        nombres
    };
    let courtes = mesurer().await;
    let (cabinet, restreint) = (banc.cabinet, banc.restreint);
    for (requete, liens) in [
        (
            "INSERT INTO dossier_instances (id, cabinet_id, dossier_id, ordre, degre, a_rapprocher, texte_origine_juridiction, visibilite, restreint, revision) SELECT gen_random_uuid(), $1, $2, n + 10, 'autre', TRUE, 'TJ ' || n, 'restreint', TRUE, 1 FROM generate_series(1, 60) n",
            vec![cabinet, restreint],
        ),
        (
            "INSERT INTO journal_modifications (id, cabinet_id, dossier_id, table_cible, enregistrement_id, champ, valeur_appliquee, revision_base, revision_appliquee, poste_id, auteur_id, conflit) SELECT gen_random_uuid(), j.cabinet_id, j.dossier_id, j.table_cible, j.enregistrement_id, j.champ, j.valeur_appliquee, 1, 1, j.poste_id, j.auteur_id, FALSE FROM generate_series(1, 60), (SELECT * FROM journal_modifications WHERE enregistrement_id = $1 LIMIT 1) j",
            vec![lignes.partie],
        ),
        (
            "INSERT INTO messages (id, cabinet_id, compte_id, dossier_id, message_id, uid_validity, uid, objet, expediteur, etat_classement) SELECT gen_random_uuid(), $1, $3, $2, '<lot-' || n || '>', 1, n + 100, 'Lot', 'correspondant' || n || '@example.test', 'classe' FROM generate_series(1, 60) n",
            vec![cabinet, restreint, lignes.compte],
        ),
        (
            "INSERT INTO file_envoi (id, cabinet_id, compte_id, dossier_id, message_id, destinataire, objet, etat) SELECT gen_random_uuid(), $1, $3, $2, '<lot-' || n || '>', 'correspondant@example.test', 'Lot', 'brouillon' FROM generate_series(1, 60) n",
            vec![cabinet, restreint, lignes.compte],
        ),
    ] {
        banc.sql(requete, &liens).await;
    }
    let longues = mesurer().await;
    for ((uri, _), (courte, longue)) in listes.iter().zip(courtes.iter().zip(&longues)) {
        println!("{uri} : {courte} requêtes, {longue} avec 60 lignes de plus");
    }
    assert!(
        courtes.iter().all(|n| *n > 0),
        "compteur muet : {courtes:?}"
    );
    assert_eq!(courtes, longues, "requêtes par ligne");
}

// ---------------------------------------------------------------------------------------------
// Membres d'un dossier restreint (consigne du 27/12/2026, E)
// ---------------------------------------------------------------------------------------------

impl Banc {
    async fn demander(
        &self,
        acteur: &Acteur,
        methode: &str,
        uri: &str,
        corps: Value,
    ) -> (StatusCode, Value) {
        appel(&self.app, methode, uri, &acteur.jeton, corps).await
    }

    /// Réduit une réponse à ses membres, triés.
    async fn membres_vus(&self, acteur: &Acteur, dossier: Uuid) -> Option<Vec<Uuid>> {
        let uri = format!("/dossiers/{dossier}/membres");
        let (statut, vu) = self.demander(acteur, "GET", &uri, Value::Null).await;
        if statut == StatusCode::NOT_FOUND {
            return None;
        }
        assert_eq!(statut, StatusCode::OK, "{vu}");
        Some(identifiants(&vu))
    }

    async fn membres_actifs(&self, dossier: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM dossier_acces a JOIN utilisateurs u ON u.id = a.utilisateur_id \
             WHERE a.dossier_id = $1 AND u.actif",
        )
        .bind(dossier)
        .fetch_one(&self.pool)
        .await
        .expect("membres actifs")
    }

    /// Lignes que la synchronisation filtre : toutes portent la visibilité et le groupe du dossier. Une table vide ici ne
    /// prouverait rien : chaque table qui a un groupe doit avoir sa ligne dans `Lignes` ou dans `completer`.
    async fn ecarts_des_filles(&self, dossier: Uuid) -> Vec<String> {
        let tables = sqlx::query_as::<_, (String, bool, bool)>(
            r#"
            SELECT table_name::text, bool_or(column_name = 'facture_id') AND NOT bool_or(column_name = 'dossier_id'),
                   bool_or(column_name = 'restreint')
            FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name <> 'dossiers'
            GROUP BY 1 HAVING bool_or(column_name = 'groupe_acces') ORDER BY 1
            "#,
        )
        .fetch_all(&self.pool)
        .await
        .expect("tables filles");
        assert!(tables.len() > 18, "tables filles : {tables:?}");
        let mut ecarts = Vec::new();
        for (table, par_facture, a_restreint) in tables {
            let siennes = match table.as_str() {
                "dossier_liens" => "x.dossier_id = d.id OR x.lie_a_id = d.id",
                _ if par_facture => {
                    "x.facture_id IN (SELECT id FROM factures WHERE dossier_id = d.id)"
                }
                _ => "x.dossier_id = d.id",
            };
            let restreint = if a_restreint {
                "x.restreint = d.restreint"
            } else {
                "TRUE"
            };
            let (lignes, justes): (i64, i64) = sqlx::query_as(&format!(
                "SELECT COUNT(*), COUNT(*) FILTER (WHERE x.visibilite = d.visibilite \
                 AND x.groupe_acces IS NOT DISTINCT FROM d.groupe_acces AND {restreint}) \
                 FROM dossiers d JOIN {table} x ON {siennes} WHERE d.id = $1"
            ))
            .bind(dossier)
            .fetch_one(&self.pool)
            .await
            .expect("lignes filles");
            if lignes == 0 || lignes != justes {
                ecarts.push(format!("{table} : {justes} justes sur {lignes}"));
            }
        }
        ecarts
    }

    async fn membres_du_groupe(&self, dossier: Uuid) -> Vec<Uuid> {
        let mut membres: Vec<Uuid> = sqlx::query_scalar(
            "SELECT m.utilisateur_texte::uuid FROM groupe_acces_membres m JOIN dossiers d ON d.groupe_acces = m.groupe_id WHERE d.id = $1",
        )
        .bind(dossier)
        .fetch_all(&self.pool)
        .await
        .expect("groupe");
        membres.sort();
        membres
    }
}

fn identifiants(reponse: &Value) -> Vec<Uuid> {
    let mut membres: Vec<Uuid> = reponse["membres"]
        .as_array()
        .expect("membres")
        .iter()
        .map(|m| {
            m["utilisateur_id"]
                .as_str()
                .expect("membre")
                .parse()
                .unwrap()
        })
        .collect();
    membres.sort();
    membres
}

fn tries(mut membres: Vec<Uuid>) -> Vec<Uuid> {
    membres.sort();
    membres
}

/// Ce que `Lignes` ne crée pas : diligence facturée, encaissement, dépôt, journal et liens avec un dossier ouvert.
async fn completer(banc: &Banc, lignes: &Lignes) {
    banc.sql(
        "UPDATE diligences SET etat = 'facturee', facture_id = $2, brouillon_id = NULL WHERE id = $1",
        &[lignes.diligence_reservee, lignes.facture],
    )
    .await;
    banc.sql("INSERT INTO facture_encaissements (id, facture_id, montant_centimes, cle_idempotence) VALUES (gen_random_uuid(), $1, 100, $1::text)", &[lignes.facture]).await;
    banc.sql(
        "INSERT INTO envois_plateforme (cle_idempotence, facture_id, identifiant_pa) VALUES ($1::text, $1, 'PA-1')",
        &[lignes.facture],
    )
    .await;
    banc.par_membre(
        "PATCH",
        &format!("/parties/{}", lignes.partie),
        json!({ "base_revision": 1, "idempotence_cle": "journal", "nom": "Autre partie" }),
    )
    .await;
    banc.creer(
        &format!("/dossiers/{}/liens", banc.restreint),
        json!({ "lie_a_id": banc.membre.dossier }),
    )
    .await;
}

/// Le mécanisme de la base, sans la route : ajout d'un membre, réouverture, restriction.
#[tokio::test]
async fn toutes_les_lignes_d_un_dossier_suivent_ses_droits() {
    let banc = Banc::nouveau().await;
    let lignes = Lignes::creer(&banc).await;
    completer(&banc, &lignes).await;
    let restreint = banc.restreint;
    let ecarts = banc.ecarts_des_filles(restreint).await;
    assert!(ecarts.is_empty(), "à la création : {ecarts:#?}");

    banc.sql(
        "INSERT INTO dossier_acces (dossier_id, utilisateur_id, dossier_texte, utilisateur_texte) VALUES ($1, $2, $1::text, $2::text)",
        &[restreint, banc.ecarte.id],
    )
    .await;
    assert_eq!(
        banc.membres_du_groupe(restreint).await,
        tries(vec![banc.membre.id, banc.ecarte.id])
    );
    let ecarts = banc.ecarts_des_filles(restreint).await;
    assert!(ecarts.is_empty(), "membre ajouté : {ecarts:#?}");

    for (etat, requete) in [
        (
            "rouvert",
            "UPDATE dossiers SET restreint = FALSE, visibilite = 'public' WHERE id = $1",
        ),
        (
            "restreint",
            "UPDATE dossiers SET restreint = TRUE, visibilite = 'restreint' WHERE id = $1",
        ),
    ] {
        banc.sql(requete, &[restreint]).await;
        let ecarts = banc.ecarts_des_filles(restreint).await;
        assert!(ecarts.is_empty(), "{etat} : {ecarts:#?}");
    }
}

/// Une ligne écrite pendant que le dossier se ferme ne reste pas ouverte à tout le cabinet, dans les deux ordres.
#[tokio::test]
async fn une_ligne_ecrite_pendant_la_restriction_est_restreinte() {
    let banc = Banc::nouveau().await;
    let dossier = banc.membre.dossier;
    let facture = Uuid::now_v7();
    banc.par_membre("POST", "/factures", facture_fictive(facture, dossier))
        .await;
    let fermer =
        "UPDATE dossiers SET restreint = TRUE, visibilite = 'restreint' WHERE id = $1 AND $2::uuid IS NOT NULL";
    let mut ouvertes = Vec::new();
    for (table, inserer, parent) in [
        (
            "repertoires",
            "INSERT INTO repertoires (id, cabinet_id, dossier_id, nom, ordre) SELECT $2, cabinet_id, id, 'Concurrente', 9 FROM dossiers WHERE id = $1",
            dossier,
        ),
        (
            "facture_encaissements",
            "INSERT INTO facture_encaissements (id, facture_id, montant_centimes, cle_idempotence) VALUES ($2, $1, 1, $2::text)",
            facture,
        ),
        (
            "envois_plateforme",
            "INSERT INTO envois_plateforme (cle_idempotence, facture_id, identifiant_pa) VALUES ($2::text, $1, 'PA-1')",
            facture,
        ),
    ] {
        for ligne_d_abord in [true, false] {
            banc.sql(
                "UPDATE dossiers SET restreint = FALSE, visibilite = 'public' WHERE id = $1",
                &[dossier],
            )
            .await;
            let id = Uuid::now_v7();
            let demande = |ligne: bool| {
                let (requete, premier) = if ligne { (inserer, parent) } else { (fermer, dossier) };
                sqlx::query(requete).bind(premier).bind(id)
            };
            let mut premiere = banc.pool.begin().await.unwrap();
            demande(ligne_d_abord).execute(&mut *premiere).await.unwrap();
            let suite = demande(!ligne_d_abord).execute(&banc.pool);
            let (fait, ()) = tokio::join!(suite, async {
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                premiere.commit().await.unwrap();
            });
            fait.unwrap();
            let cle = if table == "envois_plateforme" { "cle_idempotence" } else { "id::text" };
            let juste: bool = sqlx::query_scalar(&format!(
                "SELECT x.visibilite = 'restreint' AND x.groupe_acces = d.groupe_acces FROM {table} x, dossiers d WHERE x.{cle} = $1::text AND d.id = $2"
            ))
            .bind(id.to_string())
            .bind(dossier)
            .fetch_one(&banc.pool)
            .await
            .unwrap();
            if !juste {
                ouvertes.push((table, ligne_d_abord));
            }
        }
    }
    assert!(
        ouvertes.is_empty(),
        "restées ouvertes (table, écrite d'abord) : {ouvertes:?}"
    );
}

/// Deux dossiers aux mêmes membres partagent leur groupe, même créés au même instant.
#[tokio::test]
async fn deux_dossiers_restreints_simultanement_partagent_leur_groupe() {
    let banc = Banc::nouveau().await;
    let ouvrir_dossier = || dossier(&banc.app, &banc.membre.jeton, true);
    let (un, deux) = (ouvrir_dossier().await, ouvrir_dossier().await);
    let ajouter = |dossier: Uuid| {
        sqlx::query("INSERT INTO dossier_acces (dossier_id, utilisateur_id, dossier_texte, utilisateur_texte) VALUES ($1, $2, $1::text, $2::text)")
            .bind(dossier).bind(banc.ecarte.id)
    };
    let mut premiere = banc.pool.begin().await.unwrap();
    ajouter(un).execute(&mut *premiere).await.unwrap();
    let (seconde, ()) = tokio::join!(ajouter(deux).execute(&banc.pool), async {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        premiere.commit().await.unwrap();
    });
    seconde.expect("second dossier");
    assert_eq!(
        banc.membres_du_groupe(un).await,
        banc.membres_du_groupe(deux).await
    );
    let groupes: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT groupe_acces) FROM dossiers WHERE id IN ($1, $2)",
    )
    .bind(un)
    .bind(deux)
    .fetch_one(&banc.pool)
    .await
    .unwrap();
    assert_eq!(groupes, 1);
}

/// La boîte à classer descend chez tout le cabinet : le dossier suggéré n'y figure que s'il est ouvert.
#[tokio::test]
async fn la_suggestion_vers_un_dossier_ferme_est_marquee() {
    let banc = Banc::nouveau().await;
    let lignes = Lignes::creer(&banc).await;
    let etat = || async {
        sqlx::query_as::<_, (bool, bool)>(
            "SELECT m.suggestion_restreinte, m.suggestion_groupe IS NOT DISTINCT FROM d.groupe_acces \
             FROM messages m JOIN dossiers d ON d.id = m.suggestion_dossier_id WHERE m.id = $1",
        )
        .bind(lignes.message_suggere)
        .fetch_one(&banc.pool)
        .await
        .expect("suggestion")
    };
    assert_eq!(etat().await, (true, true), "à la création");
    banc.sql(
        "INSERT INTO dossier_acces (dossier_id, utilisateur_id, dossier_texte, utilisateur_texte) VALUES ($1, $2, $1::text, $2::text)",
        &[banc.restreint, banc.ecarte.id],
    )
    .await;
    assert_eq!(etat().await, (true, true), "membre ajouté");
    banc.sql(
        "UPDATE dossiers SET restreint = FALSE, visibilite = 'public' WHERE id = $1",
        &[banc.restreint],
    )
    .await;
    assert_eq!(etat().await, (false, true), "dossier rouvert");
}

#[tokio::test]
async fn les_membres_d_un_dossier_se_gerent_par_l_api() {
    let banc = Banc::nouveau().await;
    let lignes = Lignes::creer(&banc).await;
    completer(&banc, &lignes).await;
    let (membre, ecarte) = (&banc.membre, &banc.ecarte);
    let restreint = banc.restreint;
    let sur_membre = |qui: Uuid| format!("/dossiers/{restreint}/membres/{qui}");
    let route = |suite: &str| format!("/dossiers/{restreint}/{suite}");

    assert_eq!(
        banc.membres_vus(membre, restreint).await,
        Some(vec![membre.id])
    );
    assert_eq!(banc.membres_vus(ecarte, restreint).await, None);

    // Ajout, puis rejeu.
    for _ in 0..2 {
        let (statut, r) = banc
            .demander(membre, "PUT", &sur_membre(ecarte.id), Value::Null)
            .await;
        assert_eq!(statut, StatusCode::OK, "{r}");
        assert_eq!(identifiants(&r), tries(vec![membre.id, ecarte.id]));
    }
    let (statut, r) = banc
        .demander(
            ecarte,
            "PATCH",
            &format!("/dossiers/{restreint}"),
            json!({ "base_revision": 1, "idempotence_cle": "membre", "nom": "Renommé par le nouveau membre" }),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    let ecarts = banc.ecarts_des_filles(restreint).await;
    assert!(ecarts.is_empty(), "{ecarts:#?}");

    // Seul un utilisateur actif du cabinet devient membre ; le refus ne dit pas pourquoi.
    let inactif = acteur(&banc.app, &banc.pool, banc.cabinet, "désactivé").await;
    banc.sql(
        "UPDATE utilisateurs SET actif = FALSE WHERE id = $1",
        &[inactif.id],
    )
    .await;
    let mut refus = Vec::new();
    for intrus in [inactif.id, banc.externe.id, Uuid::now_v7()] {
        let reponse = banc
            .demander(membre, "PUT", &sur_membre(intrus), Value::Null)
            .await;
        assert_eq!(reponse.0, StatusCode::BAD_REQUEST, "{reponse:?}");
        refus.push(reponse);
        let (statut, _) = banc
            .demander(
                membre,
                "POST",
                &format!("/dossiers/{}/restreindre", membre.dossier),
                json!({ "membres": [ecarte.id, intrus] }),
            )
            .await;
        assert_eq!(statut, StatusCode::BAD_REQUEST);
    }
    assert!(refus.iter().all(|r| *r == refus[0]), "{refus:?}");
    assert_eq!(
        banc.membres_vus(ecarte, membre.dossier).await,
        Some(vec![]),
        "un refus ne ferme pas le dossier"
    );

    // Retrait, puis rejeu ; le dernier membre actif reste.
    for _ in 0..2 {
        let (statut, r) = banc
            .demander(membre, "DELETE", &sur_membre(ecarte.id), Value::Null)
            .await;
        assert_eq!((statut, r), (StatusCode::NO_CONTENT, Value::Null));
    }
    assert_eq!(banc.membres_vus(ecarte, restreint).await, None);
    assert_eq!(banc.membres_du_groupe(restreint).await, vec![membre.id]);
    let ecarts = banc.ecarts_des_filles(restreint).await;
    assert!(ecarts.is_empty(), "{ecarts:#?}");
    banc.sql(
        "INSERT INTO dossier_acces (dossier_id, utilisateur_id, dossier_texte, utilisateur_texte) VALUES ($1, $2, $1::text, $2::text)",
        &[restreint, inactif.id],
    )
    .await;
    let (statut, r) = banc
        .demander(membre, "DELETE", &sur_membre(membre.id), Value::Null)
        .await;
    assert_eq!(
        statut,
        StatusCode::CONFLICT,
        "un membre désactivé ne garde pas le dossier : {r}"
    );
    let (statut, r) = banc
        .demander(membre, "DELETE", &sur_membre(inactif.id), Value::Null)
        .await;
    assert_eq!(statut, StatusCode::NO_CONTENT, "{r}");

    // Rouvrir, puis rejeu : la liste ne survit pas.
    for _ in 0..2 {
        let (statut, r) = banc
            .demander(membre, "POST", &route("rouvrir"), Value::Null)
            .await;
        assert_eq!(statut, StatusCode::OK, "{r}");
        assert_eq!(
            (r["restreint"].clone(), identifiants(&r)),
            (json!(false), vec![])
        );
    }
    assert_eq!(banc.membres_vus(ecarte, restreint).await, Some(vec![]));
    let ecarts = banc.ecarts_des_filles(restreint).await;
    assert!(ecarts.is_empty(), "{ecarts:#?}");
    for methode in ["PUT", "DELETE"] {
        let (statut, r) = banc
            .demander(membre, methode, &sur_membre(ecarte.id), Value::Null)
            .await;
        assert_eq!(statut, StatusCode::CONFLICT, "dossier ouvert : {r}");
    }

    // Restreindre : l'auteur et la liste. Le rejeu rend le même état ; une autre liste est refusée.
    let (statut, _) = banc
        .demander(&banc.externe, "POST", &route("restreindre"), json!({}))
        .await;
    assert_eq!(statut, StatusCode::NOT_FOUND);
    for _ in 0..2 {
        let (statut, r) = banc
            .demander(
                ecarte,
                "POST",
                &route("restreindre"),
                json!({ "membres": [membre.id] }),
            )
            .await;
        assert_eq!(statut, StatusCode::OK, "{r}");
        assert_eq!(
            (r["restreint"].clone(), identifiants(&r)),
            (json!(true), tries(vec![membre.id, ecarte.id]))
        );
    }
    let ecarts = banc.ecarts_des_filles(restreint).await;
    assert!(ecarts.is_empty(), "{ecarts:#?}");
    let troisieme = acteur(&banc.app, &banc.pool, banc.cabinet, "troisième").await;
    let (statut, r) = banc
        .demander(
            ecarte,
            "POST",
            &route("restreindre"),
            json!({ "membres": [troisieme.id] }),
        )
        .await;
    assert_eq!(statut, StatusCode::CONFLICT, "{r}");
    assert_eq!(banc.membres_vus(&troisieme, restreint).await, None);

    // Sans liste, l'auteur est seul.
    let (statut, _) = banc
        .demander(ecarte, "POST", &route("rouvrir"), Value::Null)
        .await;
    assert_eq!(statut, StatusCode::OK);
    let (statut, r) = banc
        .demander(ecarte, "POST", &route("restreindre"), json!({}))
        .await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    assert_eq!(identifiants(&r), vec![ecarte.id]);
    assert_eq!(banc.membres_vus(membre, restreint).await, None);

    let operations: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT operation, auteur_id FROM journal_acces_dossiers WHERE dossier_id = $1 ORDER BY cree_le",
    )
    .bind(restreint)
    .fetch_all(&banc.pool)
    .await
    .expect("journal");
    assert_eq!(
        operations,
        [
            ("ajout", membre.id),
            ("retrait", membre.id),
            ("retrait", membre.id),
            ("ouverture", membre.id),
            ("restriction", ecarte.id),
            ("ajout", ecarte.id),
            ("ouverture", ecarte.id),
            ("restriction", ecarte.id),
        ]
        .map(|(operation, auteur)| (operation.to_owned(), auteur)),
        "une ligne par changement, aucune au rejeu"
    );
    let inutiles: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM groupe_acces_membres m JOIN groupes_acces g ON g.id = m.groupe_id WHERE g.cabinet_id = $1 \
         AND NOT EXISTS (SELECT 1 FROM dossiers WHERE groupe_acces = g.id) \
         AND NOT EXISTS (SELECT 1 FROM dossier_liens WHERE groupe_acces = g.id)",
    )
    .bind(banc.cabinet)
    .fetch_one(&banc.pool)
    .await
    .unwrap();
    assert_eq!(
        inutiles, 0,
        "un groupe qui ne sert plus n'a plus de membres"
    );
}

/// Chacun retire l'autre, ou se retire, au même instant : le dossier garde toujours un membre actif.
#[tokio::test]
async fn deux_retraits_simultanes_laissent_un_membre_actif() {
    let banc = Banc::nouveau().await;
    let (membre, ecarte) = (&banc.membre, &banc.ecarte);
    for tour in 0..12 {
        let dossier = dossier(&banc.app, &membre.jeton, true).await;
        let uri = |qui: Uuid| format!("/dossiers/{dossier}/membres/{qui}");
        let (statut, r) = banc
            .demander(membre, "PUT", &uri(ecarte.id), Value::Null)
            .await;
        assert_eq!(statut, StatusCode::OK, "{r}");
        let croises = tour % 2 == 0;
        let (du_membre, de_l_ecarte) = if croises {
            (ecarte.id, membre.id)
        } else {
            (membre.id, ecarte.id)
        };
        let (uri_membre, uri_ecarte) = (uri(du_membre), uri(de_l_ecarte));
        let (a, b) = tokio::join!(
            banc.demander(membre, "DELETE", &uri_membre, Value::Null),
            banc.demander(ecarte, "DELETE", &uri_ecarte, Value::Null),
        );
        assert_eq!(banc.membres_actifs(dossier).await, 1, "{a:?} {b:?}");
        let refuse = if croises {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::CONFLICT
        };
        assert_eq!(
            tries_statuts([a.0, b.0]),
            tries_statuts([StatusCode::NO_CONTENT, refuse])
        );
    }
}

fn tries_statuts(mut statuts: [StatusCode; 2]) -> [StatusCode; 2] {
    statuts.sort();
    statuts
}

/// Un accès encore valide après la désactivation ne ferme aucun dossier sur un compte qui ne peut plus l'ouvrir.
#[tokio::test]
async fn un_compte_desactive_ne_restreint_aucun_dossier() {
    let banc = Banc::nouveau().await;
    let ecarte = &banc.ecarte;
    banc.sql(
        "UPDATE utilisateurs SET actif = FALSE WHERE id = $1",
        &[ecarte.id],
    )
    .await;
    let id = Uuid::now_v7();
    for (uri, corps) in [
        (
            format!("/dossiers/{}/restreindre", ecarte.dossier),
            json!({ "membres": [banc.membre.id] }),
        ),
        (
            "/dossiers".to_owned(),
            json!({
                "id": id, "idempotence_cle": "desactive", "nom": "Dossier fictif", "chemise": "kraft",
                "juridiction": "TJ fictif", "numero_rg": "26/00001", "restreint": true
            }),
        ),
    ] {
        let (statut, r) = banc.demander(ecarte, "POST", &uri, corps).await;
        assert_eq!(statut, StatusCode::UNAUTHORIZED, "{uri} : {r}");
    }
    let restes: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM dossiers WHERE (id = $1 AND restreint) OR id = $2",
    )
    .bind(ecarte.dossier)
    .bind(id)
    .fetch_one(&banc.pool)
    .await
    .unwrap();
    assert_eq!(restes, 0);
}

// ---------------------------------------------------------------------------------------------
// Relecture du 31/12/2026 : journal des liens, limite des groupes d'accès, suggestion
// ---------------------------------------------------------------------------------------------

impl Banc {
    /// Lignes du journal que tout le cabinet reçoit et qui nomment ce dossier.
    async fn journal_public_nommant(&self, dossier: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM journal_modifications WHERE cabinet_id = $1 AND visibilite = 'public' \
             AND (valeur_appliquee = $2::text OR valeur_remplacee = $2::text)",
        )
        .bind(self.cabinet)
        .bind(dossier)
        .fetch_one(&self.pool)
        .await
        .expect("journal")
    }

    /// Membres du groupe de la ligne du journal qui, depuis `source`, nomme `cible`. `None` : ligne publique.
    async fn lecteurs_du_journal(&self, source: Uuid, cible: Uuid) -> Option<Vec<Uuid>> {
        let (visibilite, membres): (String, Vec<Uuid>) = sqlx::query_as(
            "SELECT j.visibilite, ARRAY(SELECT m.utilisateur_texte::uuid FROM groupe_acces_membres m \
             WHERE m.groupe_id = j.groupe_acces ORDER BY 1) \
             FROM journal_modifications j WHERE j.dossier_id = $1 AND j.valeur_appliquee = $2::text",
        )
        .bind(source)
        .bind(cible)
        .fetch_one(&self.pool)
        .await
        .expect("ligne du journal");
        (visibilite == "restreint").then_some(membres)
    }

    async fn lier(&self, source: Uuid, cible: Uuid) {
        self.creer(
            &format!("/dossiers/{source}/liens"),
            json!({ "lie_a_id": cible }),
        )
        .await;
    }
}

/// Le journal d'un dossier ouvert descend chez tout le cabinet : il ne nomme jamais un dossier fermé.
#[tokio::test]
async fn le_journal_d_un_lien_suit_le_plus_ferme_des_deux_dossiers() {
    let banc = Banc::nouveau().await;
    let ouvrir = |restreint| dossier(&banc.app, &banc.membre.jeton, restreint);
    let seul = vec![banc.membre.id];
    let (vers_ferme, depuis_ferme) = (ouvrir(false).await, ouvrir(false).await);
    banc.lier(vers_ferme, banc.restreint).await;
    banc.lier(banc.restreint, depuis_ferme).await;
    assert_eq!(
        banc.lecteurs_du_journal(vers_ferme, banc.restreint).await,
        Some(seul.clone()),
        "dossier ouvert lié à un dossier fermé"
    );
    assert_eq!(
        banc.lecteurs_du_journal(banc.restreint, depuis_ferme).await,
        Some(seul.clone())
    );

    let (source, cible) = (ouvrir(false).await, ouvrir(false).await);
    banc.lier(source, cible).await;
    assert_eq!(banc.lecteurs_du_journal(source, cible).await, None);
    let membres = json!({ "membres": [banc.ecarte.id] });
    banc.par_membre(
        "POST",
        &format!("/dossiers/{cible}/restreindre"),
        membres.clone(),
    )
    .await;
    assert_eq!(
        banc.lecteurs_du_journal(source, cible).await,
        Some(tries(vec![banc.membre.id, banc.ecarte.id])),
        "cible fermée après coup"
    );
    banc.par_membre(
        "POST",
        &format!("/dossiers/{source}/restreindre"),
        json!({ "membres": [] }),
    )
    .await;
    assert_eq!(
        banc.lecteurs_du_journal(source, cible).await,
        Some(seul),
        "les deux fermés : leurs membres communs"
    );
    for dossier in [cible, source] {
        banc.par_membre("POST", &format!("/dossiers/{dossier}/rouvrir"), Value::Null)
            .await;
    }
    assert_eq!(banc.lecteurs_du_journal(source, cible).await, None);
    assert_eq!(banc.journal_public_nommant(banc.restreint).await, 0);
}

#[tokio::test]
async fn deplacer_une_diligence_ne_nomme_pas_le_dossier_ferme_a_tout_le_cabinet() {
    let banc = Banc::nouveau().await;
    let type_id = banc
        .uuid("SELECT id FROM types_diligence WHERE cabinet_id = $1 AND code = 'forfait'")
        .await;
    for (depart, arrivee) in [
        (banc.membre.dossier, banc.restreint),
        (banc.restreint, banc.membre.dossier),
    ] {
        let id = banc
            .creer("/diligences", diligence_fictive(depart, type_id))
            .await;
        banc.par_membre(
            "POST",
            &format!("/diligences/{id}/deplacer"),
            json!({ "dossier_cible_id": arrivee, "base_revision": 1, "idempotence_cle": format!("deplacer-{id}") }),
        )
        .await;
    }
    assert_eq!(banc.journal_public_nommant(banc.restreint).await, 0);
    assert_eq!(
        banc.lecteurs_du_journal(banc.membre.dossier, banc.restreint)
            .await,
        Some(vec![banc.membre.id])
    );

    // Entre deux dossiers fermés : leurs membres communs, un groupe qu'aucun dossier ni lien ne tient.
    let mut fermes = Vec::new();
    for nom in ["du départ", "de l'arrivée"] {
        let tiers = acteur(&banc.app, &banc.pool, banc.cabinet, nom).await.id;
        let id = dossier(&banc.app, &banc.membre.jeton, false).await;
        let membres = json!({ "membres": [banc.ecarte.id, tiers] });
        banc.par_membre("POST", &format!("/dossiers/{id}/restreindre"), membres)
            .await;
        fermes.push(id);
    }
    let id = banc
        .creer("/diligences", diligence_fictive(fermes[0], type_id))
        .await;
    banc.par_membre(
        "POST",
        &format!("/diligences/{id}/deplacer"),
        json!({ "dossier_cible_id": fermes[1], "base_revision": 1, "idempotence_cle": format!("deplacer-{id}") }),
    )
    .await;
    let communs = Some(tries(vec![banc.membre.id, banc.ecarte.id]));
    let lecteurs = || banc.lecteurs_du_journal(fermes[0], fermes[1]);
    assert_eq!(lecteurs().await, communs);
    let ailleurs = format!("/dossiers/{}/membres/{}", banc.restreint, banc.ecarte.id);
    for methode in ["PUT", "DELETE"] {
        banc.par_membre(methode, &ailleurs, Value::Null).await;
    }
    assert_eq!(
        lecteurs().await,
        communs,
        "les droits d'un autre dossier n'y changent rien"
    );
}

/// Au-delà, le service de synchronisation refuserait tout au poste de la personne, retraits compris.
#[tokio::test]
async fn personne_n_entre_dans_plus_de_groupes_que_son_poste_n_en_synchronise() {
    const LIMITE: i32 = 500;
    let banc = Banc::nouveau().await;
    let (membre, charge) = (&banc.membre, &banc.ecarte);
    let [tiers, autre] = [
        acteur(&banc.app, &banc.pool, banc.cabinet, "tiers").await,
        acteur(&banc.app, &banc.pool, banc.cabinet, "autre").await,
    ];
    let (partage, ouvert) = (
        dossier(&banc.app, &membre.jeton, true).await,
        dossier(&banc.app, &membre.jeton, false).await,
    );
    for id in [charge.id, tiers.id] {
        banc.par_membre(
            "PUT",
            &format!("/dossiers/{partage}/membres/{id}"),
            Value::Null,
        )
        .await;
    }
    // Autant de groupes que la limite moins un, celui de `partage`, chacun tenu par un dossier.
    sqlx::query(
        "WITH groupes AS (INSERT INTO groupes_acces (id, cabinet_id, empreinte) \
           SELECT gen_random_uuid(), $1, 'essai-' || n FROM generate_series(1, $3) AS n RETURNING id), \
         membres AS (INSERT INTO groupe_acces_membres (groupe_id, utilisateur_texte) SELECT id, $2::text FROM groupes) \
         INSERT INTO dossiers (id, cabinet_id, nom, chemise, juridiction, numero_rg, groupe_acces) \
         SELECT gen_random_uuid(), $1, 'Autre affaire', 'kraft', 'TJ fictif', '26/00002', id FROM groupes",
    )
    .bind(banc.cabinet)
    .bind(charge.id)
    .bind(LIMITE - 1)
    .execute(&banc.pool)
    .await
    .expect("groupes");

    let ajout = format!("/dossiers/{}/membres/{}", banc.restreint, charge.id);
    for (methode, uri, corps) in [
        ("PUT", ajout, Value::Null),
        (
            "POST",
            format!("/dossiers/{ouvert}/restreindre"),
            json!({ "membres": [charge.id] }),
        ),
    ] {
        let (statut, r) = banc.demander(membre, methode, &uri, corps).await;
        assert_eq!(statut, StatusCode::CONFLICT, "{uri} : {r}");
        assert!(
            !r["message"]
                .as_str()
                .expect("phrase")
                .contains(|c: char| c.is_ascii_digit()),
            "le refus ne chiffre pas les accès de la personne : {r}"
        );
    }
    assert_eq!(
        banc.membres_vus(membre, banc.restreint).await,
        Some(vec![membre.id])
    );
    assert_eq!(
        banc.membres_vus(charge, ouvert).await,
        Some(vec![]),
        "resté ouvert"
    );
    let (statut, r) = banc
        .demander(
            membre,
            "PUT",
            &format!("/dossiers/{}/membres/{}", banc.restreint, tiers.id),
            Value::Null,
        )
        .await;
    assert_eq!(
        statut,
        StatusCode::OK,
        "les autres membres ne sont pas gênés : {r}"
    );

    // Retirer quelqu'un reste possible, même s'il en résulte un groupe de plus pour ceux qui restent.
    let second = dossier(&banc.app, &membre.jeton, false).await;
    banc.par_membre(
        "POST",
        &format!("/dossiers/{second}/restreindre"),
        json!({ "membres": [charge.id, tiers.id] }),
    )
    .await;
    let retrait = format!("/dossiers/{second}/membres/{}", tiers.id);
    let (statut, r) = banc.demander(membre, "DELETE", &retrait, Value::Null).await;
    assert_eq!(statut, StatusCode::NO_CONTENT, "{r}");
    // Un ajout qui ne lui donne pas de groupe de plus passe encore.
    let echange = format!("/dossiers/{second}/membres/{}", autre.id);
    let (statut, r) = banc.demander(membre, "PUT", &echange, Value::Null).await;
    assert_eq!(statut, StatusCode::OK, "{r}");
    // Lier deux dossiers fermés ouvre un groupe à leurs membres communs.
    let (statut, r) = banc
        .demander(
            membre,
            "POST",
            &format!("/dossiers/{second}/liens"),
            json!({ "id": Uuid::now_v7(), "lie_a_id": partage, "idempotence_cle": "lien" }),
        )
        .await;
    assert_eq!(statut, StatusCode::CONFLICT, "{r}");
}

/// Hors du dossier suggéré, le message se lit comme s'il n'avait aucune suggestion.
#[tokio::test]
async fn un_message_suggere_dans_un_dossier_ferme_se_liste_a_classer() {
    let banc = Banc::nouveau().await;
    let lignes = Lignes::creer(&banc).await;
    let suggere = lignes.message_suggere.to_string();
    for (acteur, attendu) in [
        (&banc.membre, ("suggestion", json!(banc.restreint))),
        (&banc.ecarte, ("a_classer", Value::Null)),
    ] {
        let (_, vus) = banc
            .demander(acteur, "GET", "/messagerie/messages", Value::Null)
            .await;
        let message = vus
            .as_array()
            .expect("messages")
            .iter()
            .find(|m| m["id"] == json!(suggere))
            .expect("message de la boîte à classer");
        assert_eq!(
            (
                &message["etat_classement"],
                &message["suggestion_dossier_id"]
            ),
            (&json!(attendu.0), &attendu.1),
            "{}",
            acteur.nom
        );
        let (_, trouves) = banc
            .demander(acteur, "GET", "/messagerie/recherche?q=greffe", Value::Null)
            .await;
        let trouve = trouves["resultats"]
            .as_array()
            .expect("résultats")
            .iter()
            .find(|m| m["id"] == json!(suggere))
            .expect("message trouvé");
        assert_eq!(
            trouve["etat_classement"],
            json!(attendu.0),
            "recherche, {}",
            acteur.nom
        );
    }
}
