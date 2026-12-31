//! Types de diligence : création, modification et archivage réservés aux administrateurs ; un type utilisé garde son unité
//! et sa catégorie ; un prix ou un archivage ne touche à aucune diligence, à aucun brouillon.
//! Postgres réel, `DATABASE_URL` requis.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use axum::http::StatusCode;
use serde_json::{json, Value};
use uuid::Uuid;

#[path = "support/plateforme.rs"]
mod plateforme;
#[path = "support/mod.rs"]
mod support;

use plateforme::{appel, banc_sans_plateforme, decor, jour_paris, Banc, Decor};

struct Essai {
    banc: Banc,
    d: Decor,
}

impl Essai {
    async fn nouveau(prefixe: u32) -> Self {
        let banc = banc_sans_plateforme().await;
        let d = decor(&banc, prefixe).await;
        Self { banc, d }
    }

    async fn demander(&self, methode: &str, uri: &str, corps: Value) -> (StatusCode, Value) {
        appel(&self.banc.app, methode, uri, &self.d.cabinet.jeton, corps).await
    }

    async fn creer(&self, id: Uuid, champs: Value) -> (StatusCode, Value) {
        let mut corps = json!({
            "id": id, "idempotence_cle": format!("type-{id}"), "libelle": "Consultation du registre",
            "categorie": "frais", "unite": "acte", "prix_defaut_centimes": 1_500
        });
        fusionner(&mut corps, champs);
        self.demander("POST", "/types-diligence", corps).await
    }

    /// Un type du cabinet, créé pour l'essai.
    async fn type_neuf(&self, champs: Value) -> Uuid {
        let id = Uuid::now_v7();
        let (statut, corps) = self.creer(id, champs).await;
        assert_eq!(statut, StatusCode::OK, "{corps}");
        id
    }

    async fn modifier(&self, id: Uuid, champs: Value) -> (StatusCode, Value) {
        let mut corps = json!({
            "base_revision": self.ligne(id).await["revision"], "idempotence_cle": Uuid::now_v7()
        });
        fusionner(&mut corps, champs);
        self.demander("PATCH", &format!("/types-diligence/{id}"), corps)
            .await
    }

    async fn livre(&self, code: &str) -> Uuid {
        sqlx::query_scalar("SELECT id FROM types_diligence WHERE cabinet_id = $1 AND code = $2")
            .bind(self.d.cabinet.id)
            .bind(code)
            .fetch_one(&self.banc.pool)
            .await
            .expect("type livré")
    }

    async fn ligne(&self, id: Uuid) -> Value {
        self.lire(
            "SELECT to_jsonb(t) FROM types_diligence AS t WHERE id = $1",
            id,
        )
        .await
    }

    async fn diligence(&self, id: Uuid) -> Value {
        self.lire("SELECT to_jsonb(d) FROM diligences AS d WHERE id = $1", id)
            .await
    }

    async fn lire(&self, sql: &'static str, id: Uuid) -> Value {
        sqlx::query_scalar(sql)
            .bind(id)
            .fetch_optional(&self.banc.pool)
            .await
            .expect("ligne")
            .unwrap_or(Value::Null)
    }

    async fn inscrire(&self, id: Uuid, type_id: Uuid, date: &str) -> (StatusCode, Value) {
        let corps = json!({
            "id": id, "dossier_id": self.d.dossier, "date_diligence": date, "type_id": type_id,
            "quantite_milli": 2_000, "prix_unitaire_centimes": 1_500, "idempotence_cle": format!("dil-{id}")
        });
        self.demander("POST", "/diligences", corps).await
    }

    async fn inscrite(&self, type_id: Uuid) -> Uuid {
        let id = Uuid::now_v7();
        let jour = jour_paris(&self.banc, 0).await;
        let (statut, corps) = self.inscrire(id, type_id, &jour).await;
        assert_eq!(statut, StatusCode::OK, "{corps}");
        id
    }

    /// Le compte du cabinet perd son rôle, sans que ses sessions tombent.
    async fn role(&self, role: &str) {
        sqlx::query("UPDATE utilisateurs SET role = $2 WHERE cabinet_id = $1")
            .bind(self.d.cabinet.id)
            .bind(role)
            .execute(&self.banc.pool)
            .await
            .expect("rôle");
    }
}

fn fusionner(corps: &mut Value, champs: Value) {
    let champs = champs.as_object().expect("objet").clone();
    corps.as_object_mut().expect("objet").extend(champs);
}

#[tokio::test]
async fn un_administrateur_cree_un_type_et_un_rejeu_n_en_cree_pas_deux() {
    let essai = Essai::nouveau(73_000_001).await;
    let id = Uuid::now_v7();
    for _ in 0..2 {
        let (statut, corps) = essai
            .creer(id, json!({ "libelle": " Consultation du registre " }))
            .await;
        assert_eq!(statut, StatusCode::OK, "{corps}");
        for (champ, attendu) in [
            ("libelle", json!("Consultation du registre")),
            ("categorie", json!("frais")),
            ("unite", json!("acte")),
            ("prix_defaut_centimes", json!(1_500)),
            ("actif", json!(true)),
            ("utilise", json!(false)),
            ("archive_le", Value::Null),
            ("revision", json!(1)),
        ] {
            assert_eq!(corps[champ], attendu, "{champ}");
        }
    }
    let ligne = essai.ligne(id).await;
    assert_eq!(ligne["cabinet_id"], json!(essai.d.cabinet.id));
    assert_eq!(ligne["systeme"], json!(false));

    // Même identifiant, autre contenu : refusé, le type enregistré reste.
    let (statut, corps) = essai
        .creer(id, json!({ "idempotence_cle": "autre", "unite": "page" }))
        .await;
    assert_eq!(statut, StatusCode::CONFLICT, "{corps}");
    assert_eq!(essai.ligne(id).await, ligne);

    for champs in [
        json!({ "libelle": " " }),
        json!({ "libelle": "a\nb" }),
        json!({ "libelle": "a".repeat(121) }),
        json!({ "categorie": "divers" }),
        json!({ "unite": "litre" }),
        json!({ "prix_defaut_centimes": -1 }),
        json!({ "prix_defaut_centimes": i64::MAX }),
        json!({ "idempotence_cle": " " }),
    ] {
        let id = Uuid::now_v7();
        let (statut, corps) = essai.creer(id, champs.clone()).await;
        assert_eq!(statut, StatusCode::BAD_REQUEST, "{champs} : {corps}");
        assert_eq!(essai.ligne(id).await, Value::Null, "{champs}");
    }
}

#[tokio::test]
async fn un_collaborateur_ne_cree_ne_modifie_ni_n_archive_un_type() {
    let essai = Essai::nouveau(73_000_002).await;
    let id = essai.type_neuf(json!({})).await;
    let avant = essai.ligne(id).await;
    essai.role("collaborateur").await;
    let (statut, corps) = essai.creer(Uuid::now_v7(), json!({})).await;
    assert_eq!(statut, StatusCode::FORBIDDEN, "{corps}");
    for champs in [
        json!({ "prix_defaut_centimes": 1 }),
        json!({ "actif": false }),
        json!({ "actif": true }),
    ] {
        let (statut, corps) = essai.modifier(id, champs.clone()).await;
        assert_eq!(statut, StatusCode::FORBIDDEN, "{champs} : {corps}");
    }
    assert_eq!(essai.ligne(id).await, avant);
}

#[tokio::test]
async fn le_type_d_un_autre_cabinet_est_introuvable() {
    let essai = Essai::nouveau(73_000_003).await;
    let voisin = Essai::nouveau(73_000_004).await;
    let id = voisin.type_neuf(json!({})).await;
    let avant = voisin.ligne(id).await;
    let (statut, corps) = essai.modifier(id, json!({ "libelle": "Pris" })).await;
    assert_eq!(statut, StatusCode::NOT_FOUND, "{corps}");
    let (statut, corps) = essai.creer(id, json!({})).await;
    assert_eq!(statut, StatusCode::CONFLICT, "{corps}");
    assert!(corps.get("libelle").is_none(), "{corps}");
    assert_eq!(voisin.ligne(id).await, avant);
}

#[tokio::test]
async fn changer_un_prix_ne_modifie_ni_diligence_ni_brouillon() {
    let essai = Essai::nouveau(73_000_005).await;
    let type_id = essai.type_neuf(json!({})).await;
    let libre = essai.inscrite(type_id).await;
    let reservee = essai.inscrite(type_id).await;
    let facture = Uuid::now_v7();
    let preparation = json!({
        "id": facture, "dossier_id": essai.d.dossier, "idempotence_cle": format!("prep-{facture}"),
        "diligence_ids": [reservee]
    });
    let (statut, corps) = essai
        .demander("POST", "/diligences/preparer-facture", preparation)
        .await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    let etat = || async {
        (
            essai.diligence(libre).await,
            essai.diligence(reservee).await,
            essai
                .lire("SELECT to_jsonb(f) FROM factures AS f WHERE id = $1", facture)
                .await,
            essai
                .lire("SELECT jsonb_agg(l ORDER BY l.rang) FROM facture_lignes AS l WHERE facture_id = $1", facture)
                .await,
        )
    };
    let avant = etat().await;
    let (statut, corps) = essai
        .modifier(
            type_id,
            json!({ "prix_defaut_centimes": 9_900, "libelle": "Registre du commerce" }),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    assert_eq!(corps["prix_defaut_centimes"], 9_900);
    assert_eq!(corps["libelle"], "Registre du commerce");
    assert_eq!(corps["utilise"], true);
    assert_eq!(corps["revision"], 3);
    assert_eq!(etat().await, avant);
}

#[tokio::test]
async fn un_type_utilise_garde_son_unite_et_sa_categorie_meme_si_sa_diligence_est_supprimee() {
    let essai = Essai::nouveau(73_000_006).await;
    let type_id = essai.type_neuf(json!({})).await;
    let (statut, corps) = essai
        .modifier(type_id, json!({ "unite": "page", "categorie": "debours" }))
        .await;
    assert_eq!(statut, StatusCode::OK, "type jamais utilisé : {corps}");

    let diligence = essai.inscrite(type_id).await;
    let refuser = |champs: Value| {
        let essai = &essai;
        async move {
            let avant = essai.ligne(type_id).await;
            let (statut, corps) = essai.modifier(type_id, champs.clone()).await;
            assert_eq!(statut, StatusCode::CONFLICT, "{champs} : {corps}");
            assert_eq!(essai.ligne(type_id).await, avant, "{champs}");
        }
    };
    refuser(json!({ "unite": "acte" })).await;
    refuser(json!({ "categorie": "honoraires", "libelle": "Autre" })).await;

    let (statut, corps) = essai
        .demander("DELETE", &format!("/diligences/{diligence}"), json!({}))
        .await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    refuser(json!({ "unite": "acte" })).await;

    // Redire la même unité n'est pas un changement.
    let (statut, corps) = essai
        .modifier(
            type_id,
            json!({ "unite": "page", "prix_defaut_centimes": 200 }),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{corps}");

    // Une diligence qui change de type use le type d'arrivée.
    let autre = essai.type_neuf(json!({ "libelle": "Autre type" })).await;
    let id = essai.inscrite(type_id).await;
    let corps = json!({ "base_revision": 1, "idempotence_cle": Uuid::now_v7(), "type_id": autre });
    let (statut, corps) = essai
        .demander("PATCH", &format!("/diligences/{id}"), corps)
        .await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    assert_eq!(essai.ligne(autre).await["utilise"], true);

    // La base elle-même refuse, hors de l'API.
    for sql in [
        "UPDATE types_diligence SET unite = 'acte' WHERE id = $1",
        "UPDATE types_diligence SET categorie = 'frais' WHERE id = $1",
        "UPDATE types_diligence SET utilise = FALSE WHERE id = $1",
        "DELETE FROM types_diligence WHERE id = $1",
    ] {
        let fait = sqlx::query(sql)
            .bind(type_id)
            .execute(&essai.banc.pool)
            .await;
        assert!(fait.is_err(), "{sql}");
    }
}

#[tokio::test]
async fn le_temps_passe_et_les_types_a_regle_propre_gardent_leur_nature() {
    let essai = Essai::nouveau(73_000_007).await;
    let temps = essai.livre("temps_passe").await;
    for champs in [
        json!({ "actif": false }),
        json!({ "unite": "forfait" }),
        json!({ "categorie": "frais" }),
    ] {
        let (statut, corps) = essai.modifier(temps, champs.clone()).await;
        assert_eq!(statut, StatusCode::CONFLICT, "{champs} : {corps}");
    }
    let (statut, corps) = essai
        .modifier(
            temps,
            json!({ "code": "autre", "libelle": "Temps de travail" }),
        )
        .await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    let ligne = essai.ligne(temps).await;
    assert_eq!(ligne["code"], "temps_passe");
    assert_eq!(ligne["actif"], true);
    for sql in [
        "UPDATE types_diligence SET actif = FALSE WHERE id = $1",
        "UPDATE types_diligence SET code = 'autre' WHERE id = $1",
        "DELETE FROM types_diligence WHERE id = $1",
    ] {
        let fait = sqlx::query(sql).bind(temps).execute(&essai.banc.pool).await;
        assert!(fait.is_err(), "{sql}");
    }

    // Montant négatif, honoraire principal ou de résultat : le calcul suit leur code, pas leur catégorie.
    for code in ["forfait", "resultat", "remise"] {
        let id = essai.livre(code).await;
        let (statut, corps) = essai.modifier(id, json!({ "categorie": "debours" })).await;
        assert_eq!(statut, StatusCode::CONFLICT, "{code} : {corps}");
        let (statut, corps) = essai.modifier(id, json!({ "actif": false })).await;
        assert_eq!(statut, StatusCode::OK, "{code} : {corps}");
    }
}

#[tokio::test]
async fn un_type_archive_garde_ses_diligences_et_ne_perd_aucune_saisie_en_retard() {
    let essai = Essai::nouveau(73_000_008).await;
    let type_id = essai.type_neuf(json!({})).await;
    let ancienne = essai.inscrite(type_id).await;
    let (statut, corps) = essai.modifier(type_id, json!({ "actif": false })).await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    assert_eq!(corps["actif"], false);
    assert!(corps["archive_le"].is_string(), "{corps}");

    let jour = |n| jour_paris(&essai.banc, n);
    // Archivé depuis une semaine. Un poste hors ligne l'ignorait encore ce matin : refuser perdrait la saisie.
    sqlx::query("UPDATE types_diligence SET archive_le = NOW() - INTERVAL '7 days' WHERE id = $1")
        .bind(type_id)
        .execute(&essai.banc.pool)
        .await
        .unwrap();
    let (statut, corps) = essai.inscrire(ancienne, type_id, &jour(0).await).await;
    assert_eq!(statut, StatusCode::OK, "rejeu : {corps}");
    for date in [jour(-9).await, jour(-7).await, jour(0).await] {
        let tardive = Uuid::now_v7();
        let (statut, corps) = essai.inscrire(tardive, type_id, &date).await;
        assert_eq!(statut, StatusCode::OK, "{date} : {corps}");
        assert_eq!(essai.diligence(tardive).await["type_id"], json!(type_id));
    }
    let changement = json!({ "base_revision": 1, "idempotence_cle": Uuid::now_v7(), "description": "Extrait Kbis", "type_id": type_id });
    let (statut, corps) = essai
        .demander("PATCH", &format!("/diligences/{ancienne}"), changement)
        .await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    let actif = essai
        .type_neuf(json!({ "libelle": "Encore proposé" }))
        .await;
    let recente = essai.inscrite(actif).await;
    let changement =
        json!({ "base_revision": 1, "idempotence_cle": Uuid::now_v7(), "type_id": type_id });
    let (statut, corps) = essai
        .demander("PATCH", &format!("/diligences/{recente}"), changement)
        .await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    let facture = Uuid::now_v7();
    let preparation = json!({
        "id": facture, "dossier_id": essai.d.dossier, "idempotence_cle": format!("prep-{facture}"),
        "diligence_ids": [ancienne]
    });
    let (statut, corps) = essai
        .demander("POST", "/diligences/preparer-facture", preparation)
        .await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    assert_eq!(corps["montant_ht_centimes"], 3_000);

    let (statut, corps) = essai.modifier(type_id, json!({ "actif": true })).await;
    assert_eq!(statut, StatusCode::OK, "{corps}");
    assert_eq!(corps["archive_le"], Value::Null);
    let (statut, corps) = essai
        .inscrire(Uuid::now_v7(), type_id, &jour(0).await)
        .await;
    assert_eq!(statut, StatusCode::OK, "désarchivé : {corps}");
}

/// La facture dit l'unité du type, accordée : « 2 pages », jamais « 2 unités » pour un type en pages.
#[tokio::test]
async fn chaque_ligne_de_facture_porte_l_unite_de_son_type() {
    let essai = Essai::nouveau(73_000_013).await;
    for (unite, attendu) in [
        ("page", "2 pages"),
        ("envoi", "2 envois"),
        ("acte", "2 actes"),
        ("heure", "2 heures"),
        ("km", "2 km"),
        ("unite", "2 unités"),
        ("forfait", "2 unités"),
    ] {
        let type_id = essai
            .type_neuf(json!({ "unite": unite, "libelle": format!("Essai {unite}") }))
            .await;
        let diligence = essai.inscrite(type_id).await;
        let facture = Uuid::now_v7();
        let preparation = json!({
            "id": facture, "dossier_id": essai.d.dossier, "idempotence_cle": format!("prep-{facture}"),
            "diligence_ids": [diligence]
        });
        let (statut, corps) = essai
            .demander("POST", "/diligences/preparer-facture", preparation)
            .await;
        assert_eq!(statut, StatusCode::OK, "{unite} : {corps}");
        let lignes = essai
            .lire(
                "SELECT jsonb_agg(l.libelle) FROM facture_lignes AS l WHERE facture_id = $1",
                facture,
            )
            .await;
        assert_eq!(
            lignes,
            json!([format!("Essai {unite}, {attendu} à 15,00\u{a0}€")])
        );
    }
}

#[tokio::test]
async fn une_modification_rejouee_ne_s_applique_qu_une_fois_et_se_journalise() {
    let essai = Essai::nouveau(73_000_009).await;
    let id = essai.type_neuf(json!({})).await;
    let corps =
        json!({ "base_revision": 1, "idempotence_cle": "prix", "prix_defaut_centimes": 2_000 });
    let uri = format!("/types-diligence/{id}");
    for _ in 0..2 {
        let (statut, reponse) = essai.demander("PATCH", &uri, corps.clone()).await;
        assert_eq!(statut, StatusCode::OK, "{reponse}");
        assert_eq!(reponse["revision"], 2);
    }
    let journal: Vec<(String, Option<String>, String, Option<Uuid>)> = sqlx::query_as(
        "SELECT champ, valeur_remplacee, valeur_appliquee, dossier_id FROM journal_modifications WHERE enregistrement_id = $1",
    )
    .bind(id)
    .fetch_all(&essai.banc.pool)
    .await
    .unwrap();
    assert_eq!(
        journal,
        [(
            "prix_defaut_centimes".to_owned(),
            Some("1500".to_owned()),
            "2000".to_owned(),
            None
        )]
    );
    for (corps, attendu) in [
        (
            json!({ "base_revision": 9, "idempotence_cle": "tard", "libelle": "x" }),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({ "base_revision": 1, "idempotence_cle": "rien" }),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({ "base_revision": 1, "idempotence_cle": " ", "libelle": "x" }),
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let (statut, reponse) = essai.demander("PATCH", &uri, corps.clone()).await;
        assert_eq!(statut, attendu, "{corps} : {reponse}");
    }
    assert_eq!(essai.ligne(id).await["revision"], 2);
}

/// La première diligence et le changement d'unité se disputent le type : jamais les deux.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn premiere_diligence_et_changement_d_unite_simultanes_un_seul_l_emporte() {
    let essai = Essai::nouveau(73_000_010).await;
    let jour = jour_paris(&essai.banc, 0).await;
    let mut vus = [0, 0];
    for _ in 0..12 {
        let type_id = essai.type_neuf(json!({})).await;
        let diligence = Uuid::now_v7();
        let (inscription, changement) = tokio::join!(
            essai.inscrire(diligence, type_id, &jour),
            essai.modifier(type_id, json!({ "unite": "page" }))
        );
        assert_eq!(inscription.0, StatusCode::OK, "{}", inscription.1);
        let ligne = essai.ligne(type_id).await;
        assert_eq!(ligne["utilise"], true);
        if changement.0 == StatusCode::OK {
            assert_eq!(ligne["unite"], "page");
            vus[0] += 1;
        } else {
            assert_eq!(changement.0, StatusCode::CONFLICT, "{}", changement.1);
            assert_eq!(ligne["unite"], "acte");
            vus[1] += 1;
        }
    }
    println!("changement passé {}, refusé {}", vus[0], vus[1]);
}
