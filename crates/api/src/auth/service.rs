use std::sync::Arc;

use sqlx::{PgConnection, PgPool};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::auth::jwt::{AccessClaims, JwtKeys, Porteur};
use crate::auth::password;
use crate::auth::secours;
use crate::auth::totp;
use crate::error::ApiError;
use crate::state::AppState;

pub struct ConnexionResult {
    pub totp_requis: bool,
    pub access_token: Option<String>,
    pub refresh_token: Option<String>,
    pub session_token: Option<String>,
}

pub struct TotpResult {
    pub access_token: String,
    pub refresh_token: String,
}

#[derive(sqlx::FromRow)]
pub(super) struct UtilisateurRow {
    pub id: Uuid,
    pub cabinet_id: Uuid,
    pub email: String,
    pub password_hash: String,
    pub totp_secret_chiffre: Option<String>,
    pub totp_obligatoire: bool,
}

/// Même réponse que l'adresse soit inconnue, le compte fermé ou le mot de passe faux.
fn refus_connexion() -> ApiError {
    ApiError::unauthorized("Identifiants invalides")
}

pub(super) fn normaliser_email(saisie: &str) -> String {
    saisie.trim().to_lowercase()
}

#[derive(sqlx::FromRow)]
struct PosteRow {
    id: Uuid,
    revoque_le: Option<time::OffsetDateTime>,
}

const UTILISATEUR_SELECT: &str = r#"
    SELECT
        u.id,
        u.cabinet_id,
        u.email,
        u.password_hash,
        u.totp_secret_chiffre,
        c.totp_obligatoire
    FROM utilisateurs u
    INNER JOIN cabinets c ON c.id = u.cabinet_id
"#;

pub async fn connexion(
    state: &AppState,
    email: &str,
    password_plain: &str,
    nom_appareil: &str,
) -> Result<ConnexionResult, ApiError> {
    let email = normaliser_email(email);
    if email.is_empty() || password_plain.is_empty() || nom_appareil.trim().is_empty() {
        return Err(ApiError::bad_request("Champs de connexion incomplets"));
    }

    let lu = charger_utilisateur_par_email(&state.pool, &email).await?;
    let hash = lu
        .as_ref()
        .map_or(password::INUTILISABLE, |u| u.password_hash.as_str());
    let accepte = password::verify_password(password_plain, hash);
    let lu = lu.filter(|_| accepte).ok_or_else(refus_connexion)?;

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Base de données"))?;
    let user = session_ouverte(&mut tx, lu.id, None)
        .await?
        .filter(|u| {
            u.password_hash == lu.password_hash
                || password::verify_password(password_plain, &u.password_hash)
        })
        .ok_or_else(refus_connexion)?;
    let poste_id =
        enregistrer_poste(&mut tx, user.cabinet_id, user.id, nom_appareil.trim()).await?;
    let porteur = Porteur {
        utilisateur_id: user.id,
        cabinet_id: user.cabinet_id,
        poste_id,
        emis_le: horloge(&mut tx).await?,
    };

    let totp_requis = user.totp_obligatoire
        && user
            .totp_secret_chiffre
            .as_ref()
            .is_some_and(|s| !s.is_empty());

    if totp_requis {
        let session_token = state
            .jwt
            .sign_session(&state.jwt_issuer, &porteur, state.session_token_ttl_secs)
            .map_err(|_| ApiError::internal("Émission du jeton de session"))?;
        valider(tx).await?;
        return Ok(ConnexionResult {
            totp_requis: true,
            access_token: None,
            refresh_token: None,
            session_token: Some(session_token),
        });
    }

    // Cabinet sans second facteur : mêmes jetons qu'après la vérification du code. S'il l'exige et que le compte n'a
    // pas de secret, sa politique n'est pas satisfaite : accès court seul, aucun jeton durable.
    let jetons = emettre_jetons(state, &mut tx, &porteur).await?;
    valider(tx).await?;
    let refresh_token = (!user.totp_obligatoire).then_some(jetons.refresh_token);

    Ok(ConnexionResult {
        totp_requis: false,
        access_token: Some(jetons.access_token),
        refresh_token,
        session_token: None,
    })
}

pub async fn verifier_totp(
    state: &AppState,
    session_token: &str,
    code_totp: &str,
) -> Result<TotpResult, ApiError> {
    if session_token.trim().is_empty() || code_totp.trim().is_empty() {
        return Err(ApiError::bad_request("Session ou code TOTP manquant"));
    }

    let claims = state
        .jwt
        .decode_session(&state.jwt_issuer, session_token.trim())
        .map_err(|_| ApiError::unauthorized("Session expirée ou invalide"))?;

    if poste_revoque(&state.pool, claims.poste_id).await? {
        return Err(ApiError::unauthorized("Poste révoqué"));
    }

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Base de données"))?;
    let user = session_ouverte(&mut tx, claims.sub, Some(claims.emission()))
        .await?
        .ok_or_else(refus_connexion)?;
    if !code_totp_juste(state, &user, code_totp)? {
        return Err(ApiError::unauthorized("Code TOTP invalide"));
    }
    conclure(state, tx, &user, claims.poste_id).await
}

pub(super) fn code_totp_juste(
    state: &AppState,
    user: &UtilisateurRow,
    code_totp: &str,
) -> Result<bool, ApiError> {
    let secret_enc = user
        .totp_secret_chiffre
        .as_deref()
        .ok_or_else(|| ApiError::bad_request("Double authentification non configurée"))?;
    verifier_code(state, secret_enc, &user.email, code_totp)
}

pub(super) fn verifier_code(
    state: &AppState,
    secret_chiffre: &str,
    email: &str,
    code_totp: &str,
) -> Result<bool, ApiError> {
    let secret_bytes = totp::dechiffrer_secret_totp(secret_chiffre, &state.totp_cipher_key)
        .map_err(|_| ApiError::internal("Secret TOTP"))?;
    let secret_base32 =
        String::from_utf8(secret_bytes).map_err(|_| ApiError::internal("Secret TOTP"))?;
    totp::verifier_code_totp(&secret_base32, email, code_totp.trim())
        .map_err(|_| ApiError::internal("Vérification TOTP"))
}

/// Un code de secours tient lieu du code TOTP. Inconnu ou déjà utilisé : le même refus.
pub async fn verifier_code_secours(
    state: &AppState,
    session_token: &str,
    code: &str,
) -> Result<TotpResult, ApiError> {
    if session_token.trim().is_empty() || code.trim().is_empty() {
        return Err(ApiError::bad_request("Session ou code manquant"));
    }
    let claims = state
        .jwt
        .decode_session(&state.jwt_issuer, session_token.trim())
        .map_err(|_| ApiError::unauthorized("Session expirée ou invalide"))?;
    if poste_revoque(&state.pool, claims.poste_id).await? {
        return Err(ApiError::unauthorized("Poste révoqué"));
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Base de données"))?;
    let user = session_ouverte(&mut tx, claims.sub, Some(claims.emission()))
        .await?
        .ok_or_else(refus_connexion)?;
    if !secours::consommer(&mut tx, user.id, code, &state.totp_cipher_key).await? {
        return Err(ApiError::unauthorized("Code incorrect"));
    }
    conclure(state, tx, &user, claims.poste_id).await
}

pub async fn regenerer_codes_secours(
    state: &AppState,
    claims: &AccessClaims,
) -> Result<Vec<String>, ApiError> {
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Base de données"))?;
    let user = session_ouverte(&mut tx, claims.sub, Some(claims.emission()))
        .await?
        .ok_or_else(|| ApiError::unauthorized("Session expirée ou invalide"))?;
    let codes = secours::remplacer(&mut tx, user.id, &state.totp_cipher_key).await?;
    valider(tx).await?;
    Ok(codes)
}

async fn conclure(
    state: &AppState,
    mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
    user: &UtilisateurRow,
    poste_id: Uuid,
) -> Result<TotpResult, ApiError> {
    let porteur = Porteur {
        utilisateur_id: user.id,
        cabinet_id: user.cabinet_id,
        poste_id,
        emis_le: horloge(&mut tx).await?,
    };
    let jetons = emettre_jetons(state, &mut tx, &porteur).await?;
    valider(tx).await?;
    Ok(jetons)
}

pub(super) async fn emettre_jetons(
    state: &AppState,
    tx: &mut PgConnection,
    porteur: &Porteur,
) -> Result<TotpResult, ApiError> {
    mettre_a_jour_derniere_connexion(tx, porteur.poste_id).await?;
    let access_token = signer_acces(state, porteur)?;
    let refresh_token = state
        .jwt
        .sign_refresh(&state.jwt_issuer, porteur, state.refresh_token_ttl_secs)
        .map_err(|_| ApiError::internal("Émission du jeton de rafraîchissement"))?;
    Ok(TotpResult {
        access_token,
        refresh_token,
    })
}

fn signer_acces(state: &AppState, porteur: &Porteur) -> Result<String, ApiError> {
    state
        .jwt
        .sign_access(
            &state.jwt_issuer,
            &state.jwt_audience,
            porteur,
            state.access_token_ttl_secs,
        )
        .map_err(|_| ApiError::internal("Émission du jeton d'accès"))
}

pub fn jwks(state: &AppState) -> serde_json::Value {
    state.jwt.jwks_json()
}

/// Nouveau jeton d'accès à partir du jeton de rafraîchissement. Le registre des postes et le compte sont relus : poste
/// révoqué ou inconnu, compte désactivé, session fermée depuis l'émission, même refus. Le jeton de rafraîchissement
/// n'est pas tourné.
pub async fn rafraichir_acces(state: &AppState, refresh_token: &str) -> Result<String, ApiError> {
    let refus = || ApiError::unauthorized("Jeton de rafraîchissement refusé");
    let claims = state
        .jwt
        .decode_refresh(&state.jwt_issuer, refresh_token)
        .map_err(|_| refus())?;
    if !poste_utilisable(&state.pool, claims.poste_id, claims.sub).await? {
        return Err(refus());
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Base de données"))?;
    let user = session_ouverte(&mut tx, claims.sub, Some(claims.emission()))
        .await?
        .filter(|u| u.cabinet_id == claims.cabinet_id)
        .ok_or_else(refus)?;
    let porteur = Porteur {
        utilisateur_id: user.id,
        cabinet_id: user.cabinet_id,
        poste_id: claims.poste_id,
        emis_le: horloge(&mut tx).await?,
    };
    mettre_a_jour_derniere_connexion(&mut tx, claims.poste_id).await?;
    let acces = signer_acces(state, &porteur)?;
    valider(tx).await?;
    Ok(acces)
}

/// Compte actif dont la session, émise à `emission`, vaut encore. Il reste verrouillé jusqu'à la fin de la transaction :
/// un jeton émis ici l'est tout entier avant ou tout entier après un changement de mot de passe, une réinitialisation
/// ou une désactivation.
pub(super) async fn session_ouverte(
    tx: &mut PgConnection,
    utilisateur_id: Uuid,
    emission: Option<OffsetDateTime>,
) -> Result<Option<UtilisateurRow>, ApiError> {
    let sql = format!(
        "{UTILISATEUR_SELECT} WHERE u.id = $1 AND u.actif \
         AND ($2::timestamptz IS NULL OR u.sessions_valides_depuis IS NULL OR u.sessions_valides_depuis <= $2) \
         FOR NO KEY UPDATE OF u"
    );
    sqlx::query_as::<_, UtilisateurRow>(&sql)
        .bind(utilisateur_id)
        .bind(emission)
        .fetch_optional(tx)
        .await
        .map_err(|_| ApiError::internal("Base de données"))
}

/// À lire après le verrou de `session_ouverte` : l'émission des jetons et la fin des sessions suivent la même horloge.
async fn horloge(tx: &mut PgConnection) -> Result<OffsetDateTime, ApiError> {
    sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(tx)
        .await
        .map_err(|_| ApiError::internal("Base de données"))
}

pub(super) async fn valider(tx: sqlx::Transaction<'_, sqlx::Postgres>) -> Result<(), ApiError> {
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Base de données"))
}

async fn charger_utilisateur_par_email(
    pool: &PgPool,
    email: &str,
) -> Result<Option<UtilisateurRow>, ApiError> {
    let sql = format!(
        "{UTILISATEUR_SELECT} WHERE lower(btrim(u.email)) = $1 ORDER BY u.email_en_double, u.cree_le LIMIT 1"
    );
    sqlx::query_as::<_, UtilisateurRow>(&sql)
        .bind(email)
        .fetch_optional(pool)
        .await
        .map_err(|_| ApiError::internal("Base de données"))
}

async fn enregistrer_poste(
    tx: &mut PgConnection,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    nom_appareil: &str,
) -> Result<Uuid, ApiError> {
    let existing = sqlx::query_as::<_, PosteRow>(
        r#"
        SELECT id, revoque_le
        FROM postes
        WHERE cabinet_id = $1 AND utilisateur_id = $2 AND nom_appareil = $3
        "#,
    )
    .bind(cabinet_id)
    .bind(utilisateur_id)
    .bind(nom_appareil)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("Base de données"))?;

    if let Some(row) = existing {
        if row.revoque_le.is_some() {
            return Err(ApiError::unauthorized("Poste révoqué"));
        }
        sqlx::query("UPDATE postes SET derniere_connexion_le = NOW() WHERE id = $1")
            .bind(row.id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal("Base de données"))?;
        return Ok(row.id);
    }

    let poste_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO postes (
            id, cabinet_id, utilisateur_id, nom_appareil, derniere_connexion_le, chiffrement_disque
        )
        VALUES ($1, $2, $3, $4, NOW(), 'non_confirme')
        "#,
    )
    .bind(poste_id)
    .bind(cabinet_id)
    .bind(utilisateur_id)
    .bind(nom_appareil)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("Base de données"))?;

    Ok(poste_id)
}

pub(super) async fn poste_utilisable(
    pool: &PgPool,
    poste_id: Uuid,
    utilisateur_id: Uuid,
) -> Result<bool, ApiError> {
    let row: Option<(Uuid, Option<time::OffsetDateTime>)> =
        sqlx::query_as("SELECT utilisateur_id, revoque_le FROM postes WHERE id = $1")
            .bind(poste_id)
            .fetch_optional(pool)
            .await
            .map_err(|_| ApiError::internal("Base de données"))?;
    Ok(match row {
        Some((titulaire, None)) => titulaire == utilisateur_id,
        _ => false,
    })
}

async fn poste_revoque(pool: &PgPool, poste_id: Uuid) -> Result<bool, ApiError> {
    let row: Option<(Option<time::OffsetDateTime>,)> =
        sqlx::query_as("SELECT revoque_le FROM postes WHERE id = $1")
            .bind(poste_id)
            .fetch_optional(pool)
            .await
            .map_err(|_| ApiError::internal("Base de données"))?;

    Ok(row.and_then(|r| r.0).is_some())
}

async fn mettre_a_jour_derniere_connexion(
    tx: &mut PgConnection,
    poste_id: Uuid,
) -> Result<(), ApiError> {
    sqlx::query("UPDATE postes SET derniere_connexion_le = NOW() WHERE id = $1")
        .bind(poste_id)
        .execute(tx)
        .await
        .map_err(|_| ApiError::internal("Base de données"))?;
    Ok(())
}

pub async fn build_jwt_keys(config: &crate::config::Config) -> anyhow::Result<Arc<JwtKeys>> {
    Ok(Arc::new(charger_cle(
        config.jwt_rsa_private_key_pem.as_deref(),
        config.jwt_key_file.as_deref(),
        crate::config::mode_developpement(),
    )?))
}

/// Clé de signature des jetons : la variable d'environnement, sinon le fichier du volume. Le fichier absent est
/// créé en développement seulement ; hors développement, sans clé fournie, le démarrage est refusé (une clé qui
/// change à chaque démarrage invaliderait les jetons de tous les postes et le cache JWKS de PowerSync).
pub(crate) fn charger_cle(
    pem: Option<&str>,
    fichier: Option<&std::path::Path>,
    developpement: bool,
) -> anyhow::Result<JwtKeys> {
    if let Some(pem) = pem {
        return JwtKeys::from_rsa_pem(pem);
    }
    if let Some(chemin) = fichier {
        return match std::fs::read_to_string(chemin) {
            Ok(texte) => JwtKeys::from_rsa_pem(&texte)
                .map_err(|e| anyhow::anyhow!("{} : {e}", chemin.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && developpement => {
                let (cle, pem) = JwtKeys::generer()?;
                ecrire_cle_nouvelle(chemin, &pem)?;
                tracing::warn!(
                    fichier = %chemin.display(),
                    "clé de signature créée au premier démarrage (développement) ; elle survit aux redémarrages"
                );
                Ok(cle)
            }
            Err(e) => Err(anyhow::anyhow!(
                "lecture de la clé de signature ({}) : {e}",
                chemin.display()
            )),
        };
    }
    if developpement {
        tracing::warn!(
            "ni JWT_RSA_PRIVATE_KEY_PEM ni JWT_KEY_FILE — clé éphémère (développement seulement ; les jetons ne survivent pas au redémarrage)"
        );
        return Ok(JwtKeys::generer()?.0);
    }
    anyhow::bail!(
        "JWT_RSA_PRIVATE_KEY_PEM (ou JWT_KEY_FILE vers une clé existante) est requis hors LEGALOS_MODE=development"
    )
}

fn ecrire_cle_nouvelle(chemin: &std::path::Path, pem: &str) -> anyhow::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut fichier = options.open(chemin).map_err(|e| {
        anyhow::anyhow!(
            "création de la clé de signature ({}) : {e}",
            chemin.display()
        )
    })?;
    fichier
        .write_all(pem.as_bytes())
        .map_err(|e| anyhow::anyhow!("écriture de la clé de signature : {e}"))
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests_cle {
    use super::charger_cle;
    use crate::auth::jwt::JwtKeys;

    fn dossier_neuf(nom: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("legalos-cle-{nom}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("dossier");
        dir
    }

    #[test]
    fn hors_developpement_sans_cle_le_demarrage_est_refuse() {
        assert!(charger_cle(None, None, false).is_err());
        let absent = dossier_neuf("absent").join("jwt.pem");
        assert!(charger_cle(None, Some(&absent), false).is_err());
        assert!(!absent.exists(), "hors développement, rien n'est créé");
    }

    #[test]
    fn en_developpement_la_cle_du_volume_est_creee_puis_reprise() {
        let chemin = dossier_neuf("volume").join("jwt.pem");
        let premiere = charger_cle(None, Some(&chemin), true).expect("création");
        assert!(chemin.exists());
        let seconde = charger_cle(None, Some(&chemin), true).expect("reprise");
        assert_eq!(premiere.kid, seconde.kid, "même clé, donc même kid");
    }

    #[test]
    fn la_cle_fournie_est_reprise_et_un_fichier_illisible_est_refuse() {
        let (cle, pem) = JwtKeys::generer().expect("clé");
        let fournie = charger_cle(Some(&pem), None, false).expect("fournie");
        assert_eq!(fournie.kid, cle.kid);
        let chemin = dossier_neuf("illisible").join("jwt.pem");
        std::fs::write(&chemin, "pas une clé").expect("écriture");
        assert!(charger_cle(None, Some(&chemin), true).is_err());
        assert!(charger_cle(None, Some(&chemin), false).is_err());
    }

    #[test]
    fn en_developpement_sans_rien_une_cle_ephemere_est_permise() {
        let a = charger_cle(None, None, true).expect("éphémère");
        let b = charger_cle(None, None, true).expect("éphémère");
        assert_ne!(a.kid, b.kid);
    }
}
