//! Instance sans plateforme agréée : l'utilisateur dépose et encaisse sans erreur, l'envoi attend.
//! Seul dans son binaire, `PA_BASE_URL` valant pour tout le processus. Postgres réel et binaire Typst, comme la CI.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use axum::http::StatusCode;

#[path = "support/plateforme.rs"]
mod plateforme;
#[path = "support/mod.rs"]
mod support;

use plateforme::{
    banc_sans_plateforme, decor, emettre, encaisser, facture_honoraires, jour_paris, statut_pa,
};

#[tokio::test]
async fn sans_plateforme_reglee_rien_n_echoue_et_tout_attend() {
    std::env::remove_var("PA_BASE_URL");
    let banc = banc_sans_plateforme().await;
    let d = decor(&banc, 60_000_001).await;
    let id = facture_honoraires(&banc, &d, 10_000).await;
    let (statut, corps) = emettre(&banc, &d, id, &format!("absente-{id}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    assert_eq!(statut_pa(&banc, id).await.as_deref(), Some("a_deposer"));
    let date = jour_paris(&banc, 0).await;
    let (statut, corps) = encaisser(&banc, &d, id, 12_000, &date, &format!("regle-{id}")).await;
    assert_eq!(statut, StatusCode::OK, "{corps:?}");
    let file: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT genre, etat, erreur FROM file_plateforme WHERE facture_id = $1 ORDER BY rang",
    )
    .bind(id)
    .fetch_all(&banc.pool)
    .await
    .unwrap();
    let attendu = [("depot", Some("absente")), ("reglement", None)]
        .map(|(genre, erreur)| (genre.into(), "en_attente".into(), erreur.map(Into::into)));
    assert_eq!(file, attendu);
}
