//! Limites d'essais d'un secret, par compte et par adresse : cinq échecs, puis une attente qui double de 30 secondes à
//! 15 minutes. L'essai se compte avant la vérification et se retire s'il aboutit : une rafale simultanée n'en gagne
//! aucun. Une heure sans échec remet à zéro.

use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::{request::Parts, StatusCode};
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::secours::empreinte;
use crate::error::ApiError;
use crate::state::AppState;

/// Adresse du client. `X-Forwarded-For` ne se lit que si la connexion vient du réseau privé, où est le mandataire de
/// l'instance ; sa dernière valeur est la seule que celui-ci a écrite.
pub struct Adresse(Option<IpAddr>);

impl<S: Sync> FromRequestParts<S> for Adresse {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let Some(ConnectInfo(pair)) = parts.extensions.get::<ConnectInfo<SocketAddr>>() else {
            return Ok(Self(None));
        };
        let pair = pair.ip().to_canonical();
        let mandataire = match pair {
            IpAddr::V4(ip) => ip.is_private() || ip.is_loopback(),
            // `fc00::/7`, réseau privé.
            IpAddr::V6(ip) => ip.segments()[0] & 0xfe00 == 0xfc00 || ip.is_loopback(),
        };
        let transmise = parts
            .headers
            .get_all("x-forwarded-for")
            .iter()
            .next_back()
            .and_then(|valeur| {
                valeur
                    .to_str()
                    .ok()?
                    .rsplit(',')
                    .next()?
                    .trim()
                    .parse()
                    .ok()
            })
            .filter(|_| mandataire);
        Ok(Self(Some(
            transmise.map_or(pair, |ip: IpAddr| ip.to_canonical()),
        )))
    }
}

pub async fn compter_adresse(state: &AppState, adresse: &Adresse) -> Result<(), ApiError> {
    let Some(ip) = adresse.0 else { return Ok(()) };
    if compter(&state.pool, &cle_adresse(state, ip)).await? {
        return Ok(());
    }
    tracing::warn!("trop d'essais depuis une adresse");
    Err(trop_d_essais())
}

pub async fn compter_compte(state: &AppState, utilisateur_id: Uuid) -> Result<(), ApiError> {
    if compter(&state.pool, &cle_compte(state, utilisateur_id)).await? {
        return Ok(());
    }
    tracing::warn!(utilisateur = %utilisateur_id, "trop d'essais sur un compte");
    Err(trop_d_essais())
}

/// Le secret était bon : le compte repart de zéro.
pub async fn oublier_compte(state: &AppState, utilisateur_id: Uuid) -> Result<(), ApiError> {
    sqlx::query("DELETE FROM essais_secrets WHERE cle = $1")
        .bind(cle_compte(state, utilisateur_id))
        .execute(&state.pool)
        .await
        .map_err(|_| ApiError::internal("Essais"))?;
    Ok(())
}

/// Retire l'essai en cours seulement : les échecs des autres comptes à la même adresse restent.
pub async fn oublier_adresse(state: &AppState, adresse: &Adresse) -> Result<(), ApiError> {
    let Some(ip) = adresse.0 else { return Ok(()) };
    sqlx::query(
        "UPDATE essais_secrets SET echecs = GREATEST(echecs - 1, 0), bloque_jusqu_le = NULL WHERE cle = $1",
    )
    .bind(cle_adresse(state, ip))
    .execute(&state.pool)
    .await
    .map_err(|_| ApiError::internal("Essais"))?;
    Ok(())
}

fn trop_d_essais() -> ApiError {
    ApiError::with_code(
        StatusCode::TOO_MANY_REQUESTS,
        "trop_d_essais",
        "Trop d'essais. Réessayez plus tard.",
    )
}

fn cle_compte(state: &AppState, utilisateur_id: Uuid) -> String {
    empreinte(&state.totp_cipher_key, &format!("compte:{utilisateur_id}"))
}

fn cle_adresse(state: &AppState, ip: IpAddr) -> String {
    empreinte(&state.totp_cipher_key, &format!("adresse:{ip}"))
}

/// Faux : l'attente court encore, l'essai n'a pas lieu.
async fn compter(pool: &PgPool, cle: &str) -> Result<bool, ApiError> {
    sqlx::query("DELETE FROM essais_secrets WHERE dernier_le < NOW() - INTERVAL '1 hour'")
        .execute(pool)
        .await
        .map_err(|_| ApiError::internal("Essais"))?;
    let compte = sqlx::query_scalar::<_, i32>(
        r#"
        INSERT INTO essais_secrets AS e (cle, echecs, dernier_le) VALUES ($1, 1, NOW())
        ON CONFLICT (cle) DO UPDATE SET
            echecs = e.echecs + 1,
            dernier_le = NOW(),
            bloque_jusqu_le = CASE WHEN e.echecs + 1 >= 5
                THEN NOW() + make_interval(secs => LEAST(30 * power(2, LEAST(e.echecs - 4, 5)), 900)) END
        WHERE e.bloque_jusqu_le IS NULL OR e.bloque_jusqu_le <= NOW()
        RETURNING echecs
        "#,
    )
    .bind(cle)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("Essais"))?;
    Ok(compte.is_some())
}
