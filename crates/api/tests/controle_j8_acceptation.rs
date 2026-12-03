//! Recette d'acceptation du contrôleur pour « J8, lot correctif Factur-X », écrite à partir des critères de PLAN.md
//! et de `docs/hypotheses-facturation.md` (F14, F15), avant lecture de l'implémentation. Boîte noire : appels HTTP,
//! lectures et écritures SQL de contrôle, comparaison du CII aux données saisies (valeurs attendues recalculées ici).
//! Postgres réel et binaire Typst (`TYPST`). Nécessite `DATABASE_URL`.
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::too_many_arguments)]

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use legalos_api::config::Config;
use legalos_api::{build_app_state, build_router};
use serde_json::{json, Value};
use totp_rs::{Algorithm, Builder, Secret, Totp};
use tower::ServiceExt;
use uuid::Uuid;

#[path = "support/mod.rs"]
mod support;

use support::demo_seed::{DEMO_PASSWORD, DEMO_TOTP_SECRET_BASE32};

struct Banc {
    app: axum::Router,
    pool: sqlx::PgPool,
}

async fn banc() -> Banc {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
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
        .expect("pool");
    legalos_api::db::appliquer_migrations(&pool)
        .await
        .expect("migrations");
    let state = build_app_state(&config, pool.clone()).await.expect("état");
    Banc {
        app: build_router(state),
        pool,
    }
}

async fn octets_et_statut(
    app: &axum::Router,
    methode: &str,
    uri: &str,
    jeton: &str,
    corps: Value,
) -> (StatusCode, Vec<u8>) {
    let r = app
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
    let s = r.status();
    (
        s,
        r.into_body().collect().await.unwrap().to_bytes().to_vec(),
    )
}

async fn appel(
    app: &axum::Router,
    methode: &str,
    uri: &str,
    jeton: &str,
    corps: Value,
) -> (StatusCode, Value, String) {
    let (s, b) = octets_et_statut(app, methode, uri, jeton, corps).await;
    (
        s,
        serde_json::from_slice(&b).unwrap_or(Value::Null),
        String::from_utf8_lossy(&b).to_string(),
    )
}

async fn jeton(app: &axum::Router, email: &str) -> String {
    let (s, c, _) = appel(
        app,
        "POST",
        "/auth/connexion",
        "x",
        json!({"email": email, "password": DEMO_PASSWORD, "nom_appareil": "controle-j8"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    let secret = Secret::try_from_base32(DEMO_TOTP_SECRET_BASE32).unwrap();
    let totp: Totp = Builder::new()
        .with_secret(secret.as_bytes().to_vec())
        .with_algorithm(Algorithm::SHA1)
        .with_account_name("controle@j8.example")
        .with_issuer(Some("LEGAL OS"))
        .build()
        .unwrap();
    let (s, v, _) = appel(
        app,
        "POST",
        "/auth/totp/verifier",
        "x",
        json!({"session_token": c["session_token"], "code_totp": totp.generate_current().to_string()}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    v["access_token"].as_str().unwrap().to_string()
}

fn luhn(s: &str) -> bool {
    s.chars()
        .rev()
        .enumerate()
        .map(|(i, c)| {
            let n = c.to_digit(10).unwrap();
            if i % 2 == 1 {
                let d = n * 2;
                if d > 9 {
                    d - 9
                } else {
                    d
                }
            } else {
                n
            }
        })
        .sum::<u32>()
        % 10
        == 0
}
fn siren(p: u32) -> String {
    (0..10)
        .map(|d| format!("{p:08}{d}"))
        .find(|s| luhn(s))
        .unwrap()
}
fn tva(s: &str) -> String {
    let n: u64 = s.parse().unwrap();
    format!("FR{:02}{s}", (12 + 3 * (n % 97)) % 97)
}
/// IBAN FR (BBAN de 23 caractères) : clé = 98 - (BBAN + "FR00" en chiffres) mod 97.
fn iban(bban: &str) -> String {
    let mut reste = 0_u64;
    for c in format!("{bban}FR00").chars() {
        let v = c.to_digit(36).unwrap() as u64;
        reste = if v >= 10 {
            (reste * 100 + v) % 97
        } else {
            (reste * 10 + v) % 97
        };
    }
    format!("FR{:02}{bban}", 98 - reste)
}

struct Cab {
    id: Uuid,
    admin: String,
    membre: String,
}

async fn cabinet(b: &Banc, nom: &str) -> Cab {
    let hash = legalos_api::auth::password::hash_password(DEMO_PASSWORD).unwrap();
    let totp = legalos_api::auth::totp::chiffrer_secret_totp(
        DEMO_TOTP_SECRET_BASE32.as_bytes(),
        b"legalos_demo_chiffrement_32oct!!",
    )
    .unwrap();
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO cabinets (id, slug, nom, totp_obligatoire) VALUES ($1,$2,$3,TRUE)")
        .bind(id)
        .bind(format!("ctrl-j8-{id}"))
        .bind(nom)
        .execute(&b.pool)
        .await
        .unwrap();
    let mut jetons = vec![];
    for (l, role) in [("admin", "administrateur"), ("membre", "collaborateur")] {
        let email = format!("{l}-{id}@ctrl-j8.example");
        sqlx::query("INSERT INTO utilisateurs (id, cabinet_id, email, password_hash, totp_secret_chiffre, actif, role) VALUES ($1,$2,$3,$4,$5,TRUE,$6)")
            .bind(Uuid::now_v7()).bind(id).bind(&email).bind(&hash).bind(&totp).bind(role)
            .execute(&b.pool).await.unwrap();
        jetons.push(jeton(&b.app, &email).await);
    }
    Cab {
        id,
        membre: jetons.pop().unwrap(),
        admin: jetons.pop().unwrap(),
    }
}

async fn patch_identite(b: &Banc, c: &Cab, token: &str, mut champs: Value) -> (StatusCode, String) {
    let rev: i64 = sqlx::query_scalar("SELECT revision FROM identite_cabinet WHERE cabinet_id=$1")
        .bind(c.id)
        .fetch_one(&b.pool)
        .await
        .unwrap();
    let o = champs.as_object_mut().unwrap();
    o.insert("base_revision".into(), json!(rev));
    o.insert("idempotence_cle".into(), json!(Uuid::now_v7().to_string()));
    let (s, _, t) = appel(&b.app, "PATCH", "/cabinet/identite", token, champs).await;
    (s, t)
}

fn identite(nom: &str, p: u32, delai: i32) -> Value {
    let s = siren(p);
    json!({
        "denomination": format!("Cabinet {nom}"), "forme_juridique": "SELARL", "siren": s, "numero_tva": tva(&s),
        "adresse_ligne": format!("{p} rue du Palais de Justice"), "code_postal": "75001", "ville": "Paris", "pays": "FR",
        "iban": iban(&format!("{p:023}")), "bic": "AGRIFRPP", "delai_paiement_jours": delai,
        "taux_tva_bp": 2_000,
        "mentions_paiement": "Pénalités de retard : 3 fois le taux légal."
    })
}

async fn dossier(b: &Banc, c: &Cab) -> Uuid {
    let id = Uuid::now_v7();
    let (s, _, t) = appel(&b.app, "POST", "/dossiers", &c.admin, json!({"id": id, "idempotence_cle": id.to_string(), "nom": "Dossier d'essai", "chemise": "kraft", "juridiction": "TJ de Lyon", "numero_rg": format!("RG{id}"), "restreint": false})).await;
    assert_eq!(s, StatusCode::OK, "{t}");
    id
}

async fn contact(
    b: &Banc,
    c: &Cab,
    nature: &str,
    nom: &str,
    prenoms: Option<&str>,
    s: Option<String>,
    t: Option<String>,
    type_client: &str,
    adresses: &[(&str, &str)],
) -> Uuid {
    let id = Uuid::now_v7();
    let (st, _, tx) = appel(&b.app, "POST", "/contacts", &c.admin, json!({"id": id, "idempotence_cle": id.to_string(), "nature": nature, "nom": nom, "prenoms": prenoms, "siren": s, "numero_tva": t, "type_client": type_client})).await;
    assert_eq!(st, StatusCode::OK, "{tx}");
    for (usage, valeur) in adresses {
        let k = Uuid::now_v7();
        let (st, _, tx) = appel(&b.app, "POST", &format!("/contacts/{id}/coordonnees"), &c.admin, json!({"id": k, "idempotence_cle": k.to_string(), "genre": "adresse", "usage": usage, "valeur": valeur, "principale": true})).await;
        assert_eq!(st, StatusCode::OK, "{tx}");
    }
    id
}

async fn brouillon(
    b: &Banc,
    c: &Cab,
    dossier: Uuid,
    contact: Option<Uuid>,
    type_client: &str,
    lignes: Value,
    objet: Option<&str>,
) -> Uuid {
    sqlx::query(
        "UPDATE identite_cabinet SET taux_tva_bp = 2000 WHERE cabinet_id = $1 AND taux_tva_bp IS NULL",
    )
    .bind(c.id)
    .execute(&b.pool)
    .await
    .unwrap();
    let id = Uuid::now_v7();
    let (s, _, t) = appel(&b.app, "POST", "/factures", &c.admin, json!({"id": id, "dossier_id": dossier, "contact_id": contact, "type_client": type_client, "lignes": lignes, "objet": objet})).await;
    assert_eq!(s, StatusCode::OK, "{t}");
    id
}

fn lignes(suffixe: &str) -> Value {
    json!([
        {"libelle": format!("Consultation et analyse {suffixe}"), "nature": "honoraires", "montant_ht_centimes": 25000},
        {"libelle": format!("Droit de plaidoirie {suffixe}"), "nature": "debours", "montant_ht_centimes": 1300},
        {"libelle": format!("Reprographie {suffixe}"), "nature": "frais", "montant_ht_centimes": 2050}
    ])
}

async fn valider(b: &Banc, c: &Cab, f: Uuid) -> (StatusCode, Value, String) {
    appel(
        &b.app,
        "POST",
        &format!("/factures/{f}/valider"),
        &c.admin,
        json!({}),
    )
    .await
}

async fn artefacts(b: &Banc, c: &Cab, f: Uuid) -> (Vec<u8>, Vec<u8>) {
    let (s1, cii) = octets_et_statut(
        &b.app,
        "GET",
        &format!("/factures/{f}/cii"),
        &c.admin,
        json!({}),
    )
    .await;
    let (s2, pdf) = octets_et_statut(
        &b.app,
        "GET",
        &format!("/factures/{f}/pdf"),
        &c.admin,
        json!({}),
    )
    .await;
    assert_eq!((s1, s2), (StatusCode::OK, StatusCode::OK));
    (cii, pdf)
}

fn contient(xml: &str, valeur: &str) {
    assert!(xml.contains(valeur), "CII sans « {valeur} »\n{xml}");
}

const ANCIENS: [&str; 7] = [
    "Cabinet fictif LEGAL OS",
    "FR32123456789",
    "Client fictif",
    "FR32876543210",
    "FR7630006000011234567890189",
    "Débours fictifs",
    "123456789",
];

#[tokio::test]
async fn j8_identite_vendeur_acheteur_date_regeneration_immutabilite() {
    let b = banc().await;
    let a = cabinet(&b, "Alpha").await;
    let z = cabinet(&b, "Zeta").await;

    // --- identité : lecture par un membre, écriture réservée à l'administrateur, validations ---
    let (s, v, _) = appel(&b.app, "GET", "/cabinet/identite", &a.membre, json!({})).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(v["complete"], json!(false));
    assert!(v["champs_manquants"].as_array().unwrap().len() >= 9, "{v}");
    let (s, _) = patch_identite(&b, &a, &a.membre, json!({"denomination": "X"})).await;
    assert_eq!(
        s,
        StatusCode::FORBIDDEN,
        "un membre ne modifie pas l'identité"
    );
    let (s, _) = patch_identite(&b, &a, &a.admin, json!({"siren": "123456788"})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "SIREN à clé de Luhn fausse");
    let (s, _) = patch_identite(
        &b,
        &a,
        &a.admin,
        json!({"iban": "FR0000000000000000000000000"}),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "IBAN à clé fausse");
    let (s, _) = patch_identite(&b, &a, &a.admin, json!({"numero_tva": "FR00123456788"})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "TVA à clé fausse");
    let (s, _) = patch_identite(&b, &a, &a.admin, json!({"bic": "ABC"})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "BIC de 3 caractères");
    let (s, _) = patch_identite(&b, &a, &a.admin, json!({"delai_paiement_jours": 400})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "délai hors 0..365");

    // identité partielle : seule la dénomination
    let (s, _) = patch_identite(&b, &a, &a.admin, json!({"denomination": "Cabinet Alpha"})).await;
    assert_eq!(s, StatusCode::OK);

    // clients et dossiers de deux cabinets
    let sa = siren(3100);
    let ca = contact(
        &b,
        &a,
        "morale",
        "Société Cliente Lyonnaise",
        None,
        Some(sa.clone()),
        Some(tva(&sa)),
        "professionnel",
        &[
            ("correspondance", "BP 99 33000 Bordeaux"),
            ("facturation", "12 rue des Lilas 69003 Lyon"),
        ],
    )
    .await;
    let da = dossier(&b, &a).await;
    let fa = brouillon(
        &b,
        &a,
        da,
        Some(ca),
        "professionnel",
        lignes("A"),
        Some("Honoraires de l'instance Alpha"),
    )
    .await;

    let n_avant: Option<i64> =
        sqlx::query_scalar("SELECT MAX(numero) FROM factures WHERE cabinet_id=$1")
            .bind(a.id)
            .fetch_one(&b.pool)
            .await
            .unwrap();
    let (s, _, texte) = valider(&b, &a, fa).await;
    assert_eq!(
        s,
        StatusCode::BAD_REQUEST,
        "identité incomplète : validation refusée ({texte})"
    );
    // message : nomme les champs manquants (au moins ceux de l'API identité), jamais le nom du client
    let (_, ident, _) = appel(&b.app, "GET", "/cabinet/identite", &a.admin, json!({})).await;
    for champ in ident["champs_manquants"].as_array().unwrap() {
        let libelle = champ["libelle"]
            .as_str()
            .or(champ.as_str())
            .unwrap_or_default();
        assert!(!libelle.is_empty(), "{champ}");
        assert!(
            texte.to_lowercase().contains(&libelle.to_lowercase()),
            "message sans « {libelle} » : {texte}"
        );
    }
    assert!(
        !texte.contains("Société Cliente"),
        "le message ne nomme pas le client"
    );
    let (statut, numero): (String, Option<i64>) =
        sqlx::query_as("SELECT statut, numero FROM factures WHERE id=$1")
            .bind(fa)
            .fetch_one(&b.pool)
            .await
            .unwrap();
    assert_eq!(
        (statut.as_str(), numero),
        ("brouillon", None),
        "aucun numéro consommé"
    );
    let n_apres: Option<i64> =
        sqlx::query_scalar("SELECT MAX(numero) FROM factures WHERE cabinet_id=$1")
            .bind(a.id)
            .fetch_one(&b.pool)
            .await
            .unwrap();
    assert_eq!(n_avant, n_apres);

    // identité complète A (délai 30 j) et Z (délai 45 j)
    let (s, t) = patch_identite(&b, &a, &a.admin, identite("Alpha", 4101, 30)).await;
    assert_eq!(s, StatusCode::OK, "{t}");
    let (s, t) = patch_identite(&b, &z, &z.admin, identite("Zeta", 4202, 45)).await;
    assert_eq!(s, StatusCode::OK, "{t}");
    let (_, ident, _) = appel(&b.app, "GET", "/cabinet/identite", &a.membre, json!({})).await;
    assert_eq!(ident["complete"], json!(true));

    // acheteur : professionnel sans SIREN → refus ; sans adresse → refus
    let sans_siren = contact(
        &b,
        &a,
        "morale",
        "Entreprise Sans Siren",
        None,
        None,
        None,
        "professionnel",
        &[("facturation", "1 rue A 69001 Lyon")],
    )
    .await;
    let f = brouillon(
        &b,
        &a,
        da,
        Some(sans_siren),
        "professionnel",
        lignes("S"),
        None,
    )
    .await;
    let (s, _, t) = valider(&b, &a, f).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "acheteur sans SIREN ({t})");
    let sx = siren(3300);
    let sans_adresse = contact(
        &b,
        &a,
        "morale",
        "Entreprise Sans Adresse",
        None,
        Some(sx.clone()),
        Some(tva(&sx)),
        "professionnel",
        &[],
    )
    .await;
    let f = brouillon(
        &b,
        &a,
        da,
        Some(sans_adresse),
        "professionnel",
        lignes("S"),
        None,
    )
    .await;
    let (s, _, t) = valider(&b, &a, f).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "acheteur sans adresse ({t})");
    let sy = siren(3301);
    let adresse_floue = contact(
        &b,
        &a,
        "morale",
        "Entreprise Adresse Floue",
        None,
        Some(sy.clone()),
        Some(tva(&sy)),
        "professionnel",
        &[("facturation", "quelque part près de la gare")],
    )
    .await;
    let f = brouillon(
        &b,
        &a,
        da,
        Some(adresse_floue),
        "professionnel",
        lignes("S"),
        None,
    )
    .await;
    let (s, _, t) = valider(&b, &a, f).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "adresse non décomposable ({t})");

    // --- validation de la facture A ---
    let paris_avant: String = sqlx::query_scalar(
        "SELECT to_char((now() AT TIME ZONE 'Europe/Paris')::date,'YYYY-MM-DD')",
    )
    .fetch_one(&b.pool)
    .await
    .unwrap();
    let (s, v, t) = valider(&b, &a, fa).await;
    assert_eq!(s, StatusCode::OK, "{t}");
    let paris_apres: String = sqlx::query_scalar(
        "SELECT to_char((now() AT TIME ZONE 'Europe/Paris')::date,'YYYY-MM-DD')",
    )
    .fetch_one(&b.pool)
    .await
    .unwrap();
    let emission = v["date_emission"].as_str().expect("date_emission");
    assert!(
        emission == paris_avant || emission == paris_apres,
        "{emission} vs Paris {paris_avant}"
    );
    let echeance_attendue: String =
        sqlx::query_scalar("SELECT to_char($1::date + 30,'YYYY-MM-DD')")
            .bind(emission)
            .fetch_one(&b.pool)
            .await
            .unwrap();
    assert_eq!(
        v["date_echeance"].as_str(),
        Some(echeance_attendue.as_str())
    );
    assert_eq!(v["objet"].as_str(), Some("Honoraires de l'instance Alpha"));
    let (cii1, pdf1) = artefacts(&b, &a, fa).await;
    let xml = String::from_utf8(cii1.clone()).unwrap();
    let identite_a = identite("Alpha", 4101, 30);
    for k in [
        "denomination",
        "siren",
        "numero_tva",
        "adresse_ligne",
        "code_postal",
        "ville",
    ] {
        contient(&xml, identite_a[k].as_str().unwrap());
    }
    contient(&xml, identite_a["iban"].as_str().unwrap());
    contient(&xml, "AGRIFRPP");
    contient(&xml, "Société Cliente Lyonnaise");
    contient(&xml, &sa);
    contient(&xml, &tva(&sa));
    contient(&xml, "12 rue des Lilas");
    contient(&xml, "69003");
    contient(&xml, "Lyon");
    assert!(
        !xml.contains("33000") && !xml.contains("Bordeaux"),
        "l'adresse de correspondance ne sert pas"
    );
    for l in [
        "Consultation et analyse A",
        "Droit de plaidoirie A",
        "Reprographie A",
    ] {
        contient(&xml, l);
    }
    contient(&xml, "283.50"); // HT 25000+1300+2050 = 28350 centimes
                              // Débours hors base de TVA (docs/hypotheses-facturation.md, F-débours : ligne 21 et 24, retenu par l'architecte) :
                              // TVA 20 % sur honoraires + frais = 25000 + 2050 = 27050 -> 5410 ; TTC = 28350 + 5410.
    contient(&xml, "54.10");
    assert_eq!(v["montant_ht_centimes"], json!(28350));
    assert_eq!(v["montant_tva_centimes"], json!(5410));
    assert_eq!(v["montant_ttc_centimes"], json!(33760));
    let ymd = emission.replace('-', "");
    contient(&xml, &ymd);
    contient(&xml, &echeance_attendue.replace('-', ""));
    for ancien in ANCIENS {
        assert!(
            !xml.contains(ancien),
            "valeur en dur « {ancien} » dans le CII"
        );
    }
    assert!(pdf1.starts_with(b"%PDF"));

    // facture de Z : autre cabinet, autre client, autre délai, aucune fuite de A
    let sb = siren(3200);
    let cz = contact(
        &b,
        &z,
        "morale",
        "Entreprise Zetaclient",
        None,
        Some(sb.clone()),
        Some(tva(&sb)),
        "professionnel",
        &[("siege", "8 avenue de la Gare 31000 Toulouse")],
    )
    .await;
    let dz = dossier(&b, &z).await;
    let fz = brouillon(&b, &z, dz, Some(cz), "professionnel", lignes("Z"), None).await;
    let (s, vz, t) = valider(&b, &z, fz).await;
    assert_eq!(s, StatusCode::OK, "{t}");
    let (ciiz, _) = artefacts(&b, &z, fz).await;
    let xmlz = String::from_utf8(ciiz).unwrap();
    let identite_z = identite("Zeta", 4202, 45);
    contient(&xmlz, identite_z["denomination"].as_str().unwrap());
    contient(&xmlz, identite_z["siren"].as_str().unwrap());
    contient(&xmlz, identite_z["iban"].as_str().unwrap());
    contient(&xmlz, "Entreprise Zetaclient");
    contient(&xmlz, "31000");
    contient(&xmlz, "Reprographie Z");
    for interdit in [
        identite_a["siren"].as_str().unwrap(),
        identite_a["iban"].as_str().unwrap(),
        "Société Cliente",
        "Alpha",
        "Reprographie A",
    ] {
        assert!(
            !xmlz.contains(interdit),
            "fuite « {interdit} » entre cabinets"
        );
    }
    let echeance_z: String = sqlx::query_scalar("SELECT to_char($1::date + 45,'YYYY-MM-DD')")
        .bind(vz["date_emission"].as_str().unwrap())
        .fetch_one(&b.pool)
        .await
        .unwrap();
    assert_eq!(vz["date_echeance"].as_str(), Some(echeance_z.as_str()));
    assert_eq!(vz["numero"], json!(1), "séquence propre à chaque cabinet");

    // particulier : ni SIREN ni TVA repris, quand bien même la fiche en porte
    let sp = siren(3400);
    let cp = contact(
        &b,
        &a,
        "physique",
        "Martin",
        Some("Jeanne Claire"),
        Some(sp.clone()),
        Some(tva(&sp)),
        "particulier",
        &[("domicile", "5 impasse des Roses 38000 Grenoble")],
    )
    .await;
    let fp = brouillon(&b, &a, da, Some(cp), "particulier", lignes("P"), None).await;
    let (s, _, t) = valider(&b, &a, fp).await;
    assert_eq!(s, StatusCode::OK, "{t}");
    let (ciip, _) = artefacts(&b, &a, fp).await;
    let xp = String::from_utf8(ciip).unwrap();
    contient(&xp, "Jeanne Claire Martin");
    contient(&xp, "38000");
    assert!(
        !xp.contains(&sp) && !xp.contains(&tva(&sp)),
        "particulier : pas de SIREN ni de TVA"
    );

    // --- régénération identique à l'octet, avant et après modification de l'identité et de la fiche ---
    sqlx::query("DELETE FROM facture_artefacts WHERE facture_id=$1")
        .bind(fa)
        .execute(&b.pool)
        .await
        .unwrap();
    let (s, v2, t) = valider(&b, &a, fa).await;
    assert_eq!(s, StatusCode::OK, "{t}");
    assert_eq!(v2["date_emission"], v["date_emission"]);
    assert_eq!(v2["numero"], v["numero"]);
    let (cii2, pdf2) = artefacts(&b, &a, fa).await;
    assert_eq!(cii1, cii2, "CII régénéré identique à l'octet");
    assert_eq!(pdf1, pdf2, "PDF régénéré identique à l'octet");
    let (s, t) = patch_identite(
        &b,
        &a,
        &a.admin,
        json!({"denomination": "Cabinet Alpha Renommé", "iban": iban(&format!("{:023}", 9999))}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{t}");
    sqlx::query("UPDATE contacts SET nom = 'Nom Modifié Après' WHERE id=$1")
        .bind(ca)
        .execute(&b.pool)
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
    sqlx::query("DELETE FROM facture_artefacts WHERE facture_id=$1")
        .bind(fa)
        .execute(&b.pool)
        .await
        .unwrap();
    let (s, _, t) = valider(&b, &a, fa).await;
    assert_eq!(s, StatusCode::OK, "{t}");
    let (cii3, pdf3) = artefacts(&b, &a, fa).await;
    assert_eq!(
        cii1, cii3,
        "facture émise inchangée malgré la modification de l'identité et de la fiche"
    );
    assert_eq!(pdf1, pdf3);

    // --- avoir : vendeur et acheteur de la facture corrigée ---
    let avoir = Uuid::now_v7();
    let (s, va, t) = appel(
        &b.app,
        "POST",
        &format!("/factures/{fa}/avoir"),
        &a.admin,
        json!({"id": avoir}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{t}");
    let (cia, _) = artefacts(&b, &a, avoir).await;
    let xa = String::from_utf8(cia).unwrap();
    contient(&xa, identite_a["denomination"].as_str().unwrap());
    contient(&xa, "Société Cliente Lyonnaise");
    assert!(
        !xa.contains("Renommé") && !xa.contains("Nom Modifié"),
        "l'avoir reprend les copies figées"
    );
    assert_eq!(
        va["date_echeance"], va["date_emission"],
        "échéance d'un avoir = émission"
    );

    // --- immutabilité côté base ---
    for requete in [
        "UPDATE factures SET montant_ht_centimes = montant_ht_centimes + 1 WHERE id = $1",
        "UPDATE factures SET date_emission = date_emission + 1 WHERE id = $1",
        "UPDATE factures SET objet = 'autre' WHERE id = $1",
        "UPDATE factures SET date_echeance = date_echeance + 1 WHERE id = $1",
        "UPDATE factures SET statut = 'brouillon' WHERE id = $1",
        "UPDATE facture_lignes SET libelle = 'autre' WHERE facture_id = $1",
        "UPDATE facture_lignes SET montant_ht_centimes = 1 WHERE facture_id = $1",
        "DELETE FROM facture_lignes WHERE facture_id = $1",
        "UPDATE facture_mentions SET vendeur = vendeur WHERE facture_id = $1",
        "DELETE FROM facture_mentions WHERE facture_id = $1",
    ] {
        let r = sqlx::query(requete).bind(fa).execute(&b.pool).await;
        assert!(r.is_err(), "devrait être refusé : {requete}");
    }

    // une facture ne passe pas à « validée » sans date d'émission
    let f = brouillon(&b, &a, da, Some(ca), "professionnel", lignes("X"), None).await;
    let r = sqlx::query("UPDATE factures SET statut='validee', numero=999 WHERE id=$1")
        .bind(f)
        .execute(&b.pool)
        .await;
    assert!(
        r.is_err(),
        "validée sans date d'émission : la base doit refuser"
    );
}
