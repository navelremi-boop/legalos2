use argon2::{
    password_hash::{PasswordHasher, PasswordVerifier},
    Argon2,
};
use password_hash::phc::PasswordHash;

use crate::error::ApiError;

const LONGUEUR_MIN: usize = 12;

/// `password_hash` d'un compte qu'aucun mot de passe n'ouvre : invité, ou réinitialisé.
pub const INUTILISABLE: &str = "!";

/// Règle du mot de passe, la même partout où il se choisit.
pub fn exiger_mot_de_passe(mot_de_passe: &str) -> Result<(), ApiError> {
    if mot_de_passe.chars().count() < LONGUEUR_MIN {
        return Err(ApiError::bad_request("Mot de passe trop court"));
    }
    Ok(())
}

/// Un compte que rien n'ouvre coûte le même calcul : la durée de la réponse ne le trahit pas.
pub fn verify_password(password: &str, password_hash: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(password_hash) else {
        let _ = hash_password(password);
        return false;
    };
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

pub fn hash_password(password: &str) -> anyhow::Result<String> {
    let hash = Argon2::default()
        .hash_password(password.as_bytes())
        .map_err(|e| anyhow::anyhow!("hash mot de passe: {e}"))?;
    Ok(hash.to_string())
}
