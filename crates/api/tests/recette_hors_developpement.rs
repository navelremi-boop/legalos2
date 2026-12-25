//! Les routes de recette n'existent pas hors développement (consigne de l'architecte du 22/12/2026).
#![allow(clippy::expect_used)]

use axum::body::Body;
use axum::http::{Request, StatusCode};
use legalos_api::routes::routes_recette;
use tower::ServiceExt;

const ROUTES: [(&str, &str); 3] = [
    ("GET", "/recette/ecritures/cle"),
    ("GET", "/recette/ecritures-prefixe/prefixe"),
    ("DELETE", "/recette/ecritures"),
];

async fn statut(developpement: bool, methode: &str, chemin: &str) -> StatusCode {
    routes_recette::<()>(developpement)
        .oneshot(
            Request::builder()
                .method(methode)
                .uri(chemin)
                .body(Body::empty())
                .expect("requête"),
        )
        .await
        .expect("oneshot")
        .status()
}

#[tokio::test]
async fn les_routes_de_recette_rendent_404_hors_developpement() {
    for (methode, chemin) in ROUTES {
        assert_eq!(
            statut(false, methode, chemin).await,
            StatusCode::NOT_FOUND,
            "{methode} {chemin}"
        );
    }
}

#[tokio::test]
async fn les_routes_de_recette_sont_montees_en_developpement() {
    // Essai négatif : une méthode non servie rend 405 quand le chemin existe.
    for (_, chemin) in ROUTES {
        assert_eq!(
            statut(true, "PUT", chemin).await,
            StatusCode::METHOD_NOT_ALLOWED,
            "{chemin}"
        );
    }
}
