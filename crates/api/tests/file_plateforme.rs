//! File des envois à la plateforme agréée : reprise après une panne avec la même clé, relecture espacée des dépôts sans
//! avis, bail entre instances, règlements dans l'ordre et jamais avant leur facture.
//! Les échéances sont avancées en base : aucun essai n'attend un délai réel.
//! Postgres réel et binaire Typst (variable `TYPST` ou `LEGALOS_TYPST`, comme la CI). Nécessite `DATABASE_URL`.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::time::Duration;

use axum::http::StatusCode;
use legalos_api::file_plateforme::{FilePlateforme, BAIL_SECS};
use serde_json::json;
use tokio::sync::Mutex;
use uuid::Uuid;

#[path = "support/plateforme.rs"]
mod plateforme;
#[path = "support/mod.rs"]
mod support;

use plateforme::{
    banc, decor, emettre, encaisser, facture_honoraires, jour_paris, pa, statut_pa, Banc, Reponse,
};

/// Les essais partagent la base, donc la file : un par un, sinon l'un balaie les envois de l'autre.
static UN_PAR_UN: Mutex<()> = Mutex::const_new(());

async fn balayer(banc: &Banc) {
    FilePlateforme::new(banc.pool.clone())
        .balayer()
        .await
        .join_all()
        .await;
}

/// Rend dus, avant tous les autres, les envois et les relectures de cette facture.
async fn hater(banc: &Banc, facture: Uuid) {
    sqlx::query(
        "UPDATE file_plateforme SET prochaine_tentative_le = '2000-01-01', \
         prochaine_lecture_le = CASE WHEN prochaine_lecture_le IS NULL THEN NULL ELSE '2000-01-01'::timestamptz END \
         WHERE facture_id = $1",
    )
    .bind(facture)
    .execute(&banc.pool)
    .await
    .unwrap();
}

async fn jouer(banc: &Banc, facture: Uuid) {
    hater(banc, facture).await;
    balayer(banc).await;
}

/// Secondes avant la prochaine tentative ou relecture, code de la dernière erreur.
async fn suite(banc: &Banc, facture: Uuid) -> (i64, Option<String>) {
    sqlx::query_as(
        "SELECT ROUND(EXTRACT(EPOCH FROM COALESCE(prochaine_lecture_le, prochaine_tentative_le) - NOW()))::bigint, erreur \
         FROM file_plateforme WHERE facture_id = $1 AND genre <> 'reglement' ORDER BY rang DESC LIMIT 1",
    )
    .bind(facture)
    .fetch_one(&banc.pool)
    .await
    .unwrap()
}

async fn motif(banc: &Banc, facture: Uuid) -> Option<String> {
    sqlx::query_scalar("SELECT statut_pa_motif FROM factures WHERE id = $1")
        .bind(facture)
        .fetch_one(&banc.pool)
        .await
        .unwrap()
}

/// (transmission, motif) des règlements, du premier au dernier.
async fn transmissions(banc: &Banc, facture: Uuid) -> Vec<(String, Option<String>)> {
    sqlx::query_as(
        "SELECT e.transmission, e.transmission_motif FROM facture_encaissements e \
         JOIN file_plateforme f ON f.encaissement_id = e.id WHERE e.facture_id = $1 ORDER BY f.rang",
    )
    .bind(facture)
    .fetch_all(&banc.pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn apres_une_panne_le_depot_repart_avec_la_meme_cle_a_delai_croissant() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 61_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    let cle = format!("panne-{id}");
    pa().regler(id, Reponse::Echec(503, json!({})));
    emettre(&banc, &d, id, &cle).await;
    let mut delais = vec![suite(&banc, id).await.0];
    // Pas encore dû : le balayage le laisse.
    balayer(&banc).await;
    assert_eq!(pa().appels("depot", id).len(), 1);
    for _ in 0..2 {
        jouer(&banc, id).await;
        let (delai, erreur) = suite(&banc, id).await;
        assert_eq!(erreur.as_deref(), Some("indisponible"));
        delais.push(delai);
    }
    assert!(
        delais.windows(2).all(|d| d[1] > d[0]) && delais[0] > 0,
        "{delais:?}"
    );
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("a_deposer"));

    pa().retablir(id);
    jouer(&banc, id).await;
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("deposee"));
    let appels = pa().appels("depot", id);
    assert_eq!(appels.len(), 4);
    assert!(appels.iter().all(|a| a.cle == cle));
    assert_eq!(pa().gardes("depot", id).len(), 1);
    jouer(&banc, id).await;
    assert_eq!(pa().appels("depot", id).len(), 4, "transmis : plus d'envoi");
}

/// L'API disparaît après que la plateforme a gardé le dépôt, avant de l'avoir écrit.
#[tokio::test]
async fn coupee_entre_l_envoi_et_l_ecriture_l_api_reprend_sans_doublon() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 61_100_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    let cle = format!("coupure-{id}");
    pa().regler(id, Reponse::Echec(503, json!({})));
    emettre(&banc, &d, id, &cle).await;
    pa().regler(id, Reponse::Lente(Duration::from_secs(30)));
    hater(&banc, id).await;
    let mut taches = FilePlateforme::new(banc.pool.clone()).balayer().await;
    while pa().gardes("depot", id).is_empty() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    taches.abort_all();
    while taches.join_next().await.is_some() {}
    pa().retablir(id);

    hater(&banc, id).await;
    balayer(&banc).await;
    assert_eq!(
        statut_pa(&banc, id).await.as_deref(),
        Some("a_deposer"),
        "le bail tient encore"
    );
    sqlx::query(
        "UPDATE file_plateforme \
         SET reserve_jusqu_le = reserve_jusqu_le - make_interval(secs => $2::double precision) \
         WHERE facture_id = $1",
    )
    .bind(id)
    .bind(BAIL_SECS as f64)
    .execute(&banc.pool)
    .await
    .unwrap();
    jouer(&banc, id).await;
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("deposee"));
    let gardes = pa().gardes("depot", id);
    assert_eq!(gardes.len(), 1, "un seul dépôt chez la plateforme");
    assert_eq!(gardes[0].cle, cle);
    assert_eq!(pa().appels("depot", id).len(), 3);
    let envois: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM envois_plateforme WHERE facture_id = $1")
            .bind(id)
            .fetch_one(&banc.pool)
            .await
            .unwrap();
    assert_eq!(envois, 1);
}

#[tokio::test]
async fn seul_l_avis_de_la_plateforme_accepte_et_met_fin_aux_relectures() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 62_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    emettre(&banc, &d, id, &format!("avis-{id}")).await;
    balayer(&banc).await;
    assert!(pa().appels("statuts", id).is_empty(), "pas encore due");

    let mut delais = Vec::new();
    for _ in 0..3 {
        jouer(&banc, id).await;
        balayer(&banc).await;
        delais.push(suite(&banc, id).await.0);
    }
    assert_eq!(pa().appels("statuts", id).len(), 3, "une par échéance");
    assert!(delais.windows(2).all(|d| d[1] > d[0]), "{delais:?}");
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("deposee"));

    pa().evenement(id, json!({ "statut": "acceptee" }));
    jouer(&banc, id).await;
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("acceptee"));
    jouer(&banc, id).await;
    assert_eq!(
        pa().appels("statuts", id).len(),
        4,
        "définitif : plus de relecture"
    );
}

#[tokio::test]
async fn un_rejet_apres_coup_porte_son_motif_et_laisse_redeposer() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 63_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    emettre(&banc, &d, id, &format!("rejet-{id}")).await;
    pa().evenement(
        id,
        json!({ "statut": "rejetee", "motif": "Destinataire\ninconnu" }),
    );
    jouer(&banc, id).await;
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("rejetee"));
    assert_eq!(
        motif(&banc, id).await.as_deref(),
        Some("Destinataire inconnu")
    );
    jouer(&banc, id).await;
    assert_eq!(
        pa().appels("depot", id).len(),
        1,
        "aucun renvoi de soi-même"
    );

    let (statut, corps) = emettre(&banc, &d, id, &format!("second-{id}")).await;
    assert_eq!(statut, StatusCode::OK);
    assert_eq!(corps["statut_pa"], "deposee");
    assert_eq!(motif(&banc, id).await, None);
    assert_eq!(pa().appels("depot", id).len(), 2);

    // La plateforme rend tout l'historique : l'avis donné sur le premier dépôt ne vaut pas pour le second.
    jouer(&banc, id).await;
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("deposee"));
    pa().evenement(id, json!({ "statut": "acceptee" }));
    jouer(&banc, id).await;
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("acceptee"));
}

#[tokio::test]
async fn une_demande_deja_recue_n_est_pas_un_refus() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 63_500_001).await;
    // Référence inconnue de la plateforme : rien ne prouve le dépôt, l'envoi sera repris.
    let id = facture_honoraires(&banc, &d, 10_000).await;
    pa().regler(id, Reponse::DejaRecue);
    let (statut, corps) = emettre(&banc, &d, id, &format!("conflit-{id}")).await;
    assert_eq!(statut, StatusCode::OK);
    assert_eq!(corps["statut_pa"], "a_deposer");
    assert_eq!(suite(&banc, id).await.1.as_deref(), Some("conflit"));
    // Connue : la réponse au premier envoi s'était perdue.
    pa().evenement(id, json!({ "statut": "deposee" }));
    jouer(&banc, id).await;
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("deposee"));
}

#[tokio::test]
async fn une_reference_inconnue_ou_une_panne_laisse_la_facture_deposee() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 64_000_001).await;
    for (statut_http, code) in [(404, "introuvable"), (503, "indisponible")] {
        let id = facture_honoraires(&banc, &d, 10_000).await;
        emettre(&banc, &d, id, &format!("inconnue-{id}")).await;
        pa().regler(
            id,
            Reponse::Echec(statut_http, json!({ "message": "référence inconnue" })),
        );
        jouer(&banc, id).await;
        assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("deposee"));
        let (delai, erreur) = suite(&banc, id).await;
        assert!(delai > 30, "reprise espacée : {delai}");
        assert_eq!(erreur.as_deref(), Some(code));
    }
}

/// Deux instances de l'API, chacune avec ses connexions, balaient ensemble pendant que la plateforme tarde à répondre.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn deux_instances_n_envoient_ni_ne_relisent_deux_fois() {
    let _garde = UN_PAR_UN.lock().await;
    let premiere = banc().await;
    let seconde = banc().await;
    let d = decor(&premiere, 65_000_001).await;
    for tour in 0..5 {
        let id = facture_honoraires(&premiere, &d, 10_000).await;
        pa().regler(id, Reponse::Echec(503, json!({})));
        emettre(&premiere, &d, id, &format!("deux-{id}")).await;
        pa().regler(id, Reponse::Lente(Duration::from_millis(200)));
        hater(&premiere, id).await;
        tokio::join!(balayer(&premiere), balayer(&seconde));
        assert_eq!(pa().appels("depot", id).len(), 2, "envoi, tour {tour}");
        hater(&premiere, id).await;
        tokio::join!(balayer(&premiere), balayer(&seconde));
        assert_eq!(pa().appels("statuts", id).len(), 1, "lecture, tour {tour}");
    }
}

#[tokio::test]
async fn les_reglements_attendent_leur_facture_puis_partent_une_fois_dans_l_ordre() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 66_000_001).await;
    let date = jour_paris(&banc, -2).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    for (n, montant) in [3_000, 4_000, 5_000].into_iter().enumerate() {
        let (statut, corps) =
            encaisser(&banc, &d, id, montant, &date, &format!("avant-{n}-{id}")).await;
        assert_eq!(statut, StatusCode::OK, "{corps:?}");
    }
    jouer(&banc, id).await;
    assert!(pa().appels("encaissement", id).is_empty());
    assert_eq!(
        transmissions(&banc, id).await,
        vec![("a_transmettre".to_owned(), None); 3]
    );

    emettre(&banc, &d, id, &format!("apres-{id}")).await;
    for _ in 0..4 {
        jouer(&banc, id).await;
    }
    let montants: Vec<_> = pa()
        .appels("encaissement", id)
        .iter()
        .map(|a| a.corps["montant_centimes"].as_i64().unwrap())
        .collect();
    assert_eq!(montants, [3_000, 4_000, 5_000]);
    assert_eq!(
        transmissions(&banc, id).await,
        vec![("transmis".to_owned(), None); 3]
    );
}

#[tokio::test]
async fn les_reglements_en_attente_ne_bouchent_pas_la_file() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 67_000_001).await;
    let date = jour_paris(&banc, 0).await;
    let jamais_deposee = facture_honoraires(&banc, &d, 10_000).await;
    for n in 0..45 {
        let cle = format!("bouchon-{n}-{jamais_deposee}");
        let (statut, _) = encaisser(&banc, &d, jamais_deposee, 1, &date, &cle).await;
        assert_eq!(statut, StatusCode::OK);
    }
    let id = facture_honoraires(&banc, &d, 10_000).await;
    pa().regler(id, Reponse::Echec(503, json!({})));
    emettre(&banc, &d, id, &format!("derriere-{id}")).await;
    pa().retablir(id);
    hater(&banc, jamais_deposee).await;
    jouer(&banc, id).await;
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("deposee"));
}

#[tokio::test]
async fn un_reglement_refuse_garde_son_motif_et_ne_repart_pas() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 68_000_001).await;
    let date = jour_paris(&banc, 0).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    emettre(&banc, &d, id, &format!("depot-{id}")).await;
    pa().regler(
        id,
        Reponse::Echec(422, json!({ "message": "Montant   illisible" })),
    );
    let (statut, _) = encaisser(&banc, &d, id, 100, &date, &format!("refuse-{id}")).await;
    assert_eq!(statut, StatusCode::OK);
    pa().retablir(id);
    jouer(&banc, id).await;
    assert_eq!(pa().appels("encaissement", id).len(), 1);
    assert_eq!(
        transmissions(&banc, id).await,
        [("refuse".to_owned(), Some("Montant illisible".to_owned()))]
    );
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("deposee"));
}

/// Un seul dépôt en cours : la base le garantit, même si le code se trompait.
#[tokio::test]
async fn la_base_refuse_un_second_depot_en_cours() {
    let _garde = UN_PAR_UN.lock().await;
    let banc = banc().await;
    let d = decor(&banc, 69_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    emettre(&banc, &d, id, &format!("premier-{id}")).await;
    let second = sqlx::query(
        "INSERT INTO file_plateforme (id, cabinet_id, facture_id, genre, cle_idempotence) \
         VALUES ($1, $2, $3, 'depot', $4)",
    )
    .bind(Uuid::now_v7())
    .bind(d.cabinet.id)
    .bind(id)
    .bind(format!("second-{id}"))
    .execute(&banc.pool)
    .await;
    let erreur = second.unwrap_err().into_database_error().unwrap();
    assert_eq!(
        erreur.constraint(),
        Some("file_plateforme_un_depot_par_facture")
    );
}
