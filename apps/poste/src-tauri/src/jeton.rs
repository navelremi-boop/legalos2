//! Renouvellement du jeton d'accès : le Rust lit lui-même le jeton de rafraîchissement dans le trousseau.

use serde::Deserialize;
use serde_json::Value;

use crate::trousseau;

const MARGE_EXP_SECS: u64 = 15;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EchecJeton {
    Absent,
    Revoque,
    Transitoire,
}

impl EchecJeton {
    pub fn message(self) -> &'static str {
        match self {
            Self::Absent => "jeton de rafraîchissement absent",
            Self::Revoque => "jeton de rafraîchissement révoqué",
            Self::Transitoire => "renouvellement du jeton impossible",
        }
    }
}

#[derive(Deserialize)]
struct RafraichirReponse {
    access_token: String,
}

fn decoder_b64url(partie: &str) -> Option<Vec<u8>> {
    let mut s = partie.replace('-', "+").replace('_', "/");
    while !s.len().is_multiple_of(4) {
        s.push('=');
    }
    fn val(c: u8) -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            b'=' => Some(0),
            _ => None,
        }
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for chunk in bytes.chunks(4) {
        if chunk.len() != 4 {
            return None;
        }
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        let c = val(chunk[2])?;
        let d = val(chunk[3])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            out.push((b << 4) | (c >> 2));
        }
        if chunk[3] != b'=' {
            out.push((c << 6) | d);
        }
    }
    Some(out)
}

pub fn jeton_expire_bientot(jeton: &str, maintenant_secs: u64) -> bool {
    let Some(partie) = jeton.split('.').nth(1) else {
        return true;
    };
    let Some(octets) = decoder_b64url(partie) else {
        return true;
    };
    let Ok(valeur) = serde_json::from_slice::<Value>(&octets) else {
        return true;
    };
    let Some(exp) = valeur.get("exp").and_then(Value::as_u64) else {
        return true;
    };
    exp <= maintenant_secs.saturating_add(MARGE_EXP_SECS)
}

/// Lit le trousseau et demande un nouvel accès. Ne renvoie jamais le jeton de rafraîchissement.
pub async fn rafraichir_depuis_trousseau(instance_url: &str) -> Result<String, EchecJeton> {
    let refresh = trousseau::lire_refresh().map_err(|_| EchecJeton::Absent)?;
    if refresh.is_empty() {
        return Err(EchecJeton::Absent);
    }
    let url = format!("{}/api/auth/rafraichir", instance_url.trim_end_matches('/'));
    let client = reqwest::Client::new();
    let reponse = client
        .post(&url)
        .json(&serde_json::json!({ "refresh_token": refresh }))
        .send()
        .await
        .map_err(|_| EchecJeton::Transitoire)?;
    let status = reponse.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(EchecJeton::Revoque);
    }
    if !status.is_success() {
        return Err(EchecJeton::Transitoire);
    }
    let corps: RafraichirReponse = reponse.json().await.map_err(|_| EchecJeton::Transitoire)?;
    if corps.access_token.is_empty() {
        return Err(EchecJeton::Transitoire);
    }
    Ok(corps.access_token)
}

#[tauri::command]
pub async fn rafraichir_acces(instance_url: String) -> Result<String, String> {
    rafraichir_depuis_trousseau(&instance_url)
        .await
        .map_err(|e| e.message().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jeton_avec_exp(exp: u64) -> String {
        let payload = format!(r#"{{"exp":{exp}}}"#);
        let b64 = base64url(payload.as_bytes());
        format!("e30.{b64}.sig")
    }

    fn base64url(octets: &[u8]) -> String {
        const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut out = String::new();
        for chunk in octets.chunks(3) {
            let a = chunk[0];
            let b = chunk.get(1).copied().unwrap_or(0);
            let c = chunk.get(2).copied().unwrap_or(0);
            out.push(T[(a >> 2) as usize] as char);
            out.push(T[(((a & 3) << 4) | (b >> 4)) as usize] as char);
            if chunk.len() > 1 {
                out.push(T[(((b & 15) << 2) | (c >> 6)) as usize] as char);
            }
            if chunk.len() > 2 {
                out.push(T[(c & 63) as usize] as char);
            }
        }
        out
    }

    #[test]
    fn jeton_sans_exp_est_a_renouveler() {
        assert!(jeton_expire_bientot("pas-un-jeton", 0));
    }

    #[test]
    fn jeton_encore_valide_n_est_pas_renouvele() {
        let jeton = jeton_avec_exp(1_000);
        assert!(!jeton_expire_bientot(&jeton, 900));
    }

    #[test]
    fn jeton_dans_la_marge_est_renouvele() {
        let jeton = jeton_avec_exp(1_000);
        assert!(jeton_expire_bientot(&jeton, 990));
    }
}
