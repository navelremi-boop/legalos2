//! Renouvellement du jeton d'accès : le Rust lit lui-même le jeton de rafraîchissement dans le trousseau.

use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;

use crate::trousseau;

const MARGE_EXP_SECS: u64 = 15;
const DELAI_INSTANCE: Duration = Duration::from_secs(15);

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

fn contenu(jeton: &str) -> Option<Value> {
    let octets = decoder_b64url(jeton.split('.').nth(1)?)?;
    serde_json::from_slice(&octets).ok()
}

/// Cabinet et utilisateur écrits dans un jeton. La signature n'est pas vérifiée ici : l'appelant sait d'où il vient.
pub fn compte_du_jeton(jeton: &str) -> Option<(String, String)> {
    let contenu = contenu(jeton)?;
    let champ = |nom: &str| {
        let valeur = contenu.get(nom)?.as_str()?.trim().to_ascii_lowercase();
        (!valeur.is_empty()).then_some(valeur)
    };
    Some((champ("cabinet_id")?, champ("sub")?))
}

pub fn jeton_expire_bientot(jeton: &str, maintenant_secs: u64) -> bool {
    let Some(exp) = contenu(jeton).and_then(|c| c.get("exp").and_then(Value::as_u64)) else {
        return true;
    };
    exp <= maintenant_secs.saturating_add(MARGE_EXP_SECS)
}

/// Client des échanges d'authentification. Aucune redirection n'est suivie : le jeton de rafraîchissement
/// est dans le corps, une réponse 307 ou 308 l'enverrait ailleurs.
fn client_instance() -> Result<reqwest::Client, EchecJeton> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(DELAI_INSTANCE)
        .build()
        .map_err(|_| EchecJeton::Transitoire)
}

/// Demande un jeton d'accès à l'instance. Seul un 200 réussit, seul un 401 vaut refus : une panne, un portail
/// captif ou une redirection sont transitoires.
pub async fn demander_acces(instance: &str, refresh: &str) -> Result<String, EchecJeton> {
    let url = format!("{}/api/auth/rafraichir", instance.trim_end_matches('/'));
    let reponse = client_instance()?
        .post(&url)
        .json(&serde_json::json!({ "refresh_token": refresh }))
        .send()
        .await
        .map_err(|_| EchecJeton::Transitoire)?;
    match reponse.status() {
        reqwest::StatusCode::OK => {}
        reqwest::StatusCode::UNAUTHORIZED => return Err(EchecJeton::Revoque),
        _ => return Err(EchecJeton::Transitoire),
    }
    let corps: RafraichirReponse = reponse.json().await.map_err(|_| EchecJeton::Transitoire)?;
    if corps.access_token.is_empty() {
        return Err(EchecJeton::Transitoire);
    }
    Ok(corps.access_token)
}

/// Lit le trousseau et demande un nouvel accès. Ne renvoie jamais le jeton de rafraîchissement.
pub async fn rafraichir_depuis_trousseau(instance_url: &str) -> Result<String, EchecJeton> {
    let refresh = trousseau::lire_refresh().map_err(|_| EchecJeton::Absent)?;
    if refresh.is_empty() {
        return Err(EchecJeton::Absent);
    }
    demander_acces(instance_url, &refresh).await
}

#[tauri::command]
pub async fn rafraichir_acces(instance_url: String) -> Result<String, String> {
    rafraichir_depuis_trousseau(&instance_url)
        .await
        .map_err(|e| e.message().to_string())
}

/// Jetons et instance locale des tests.
#[cfg(test)]
pub mod essais {
    use std::io::{Read, Write};
    use std::sync::{Arc, Mutex};

    /// Jeton non signé de contenu `charge`.
    pub fn jeton(charge: &serde_json::Value) -> String {
        format!("e30.{}.sig", base64url(charge.to_string().as_bytes()))
    }

    pub fn jeton_de(cabinet_id: &str, utilisateur_id: &str, marque: &str) -> String {
        jeton(&serde_json::json!({
            "cabinet_id": cabinet_id, "sub": utilisateur_id, "exp": 4_000_000_000_u64, "jti": marque
        }))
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

    /// Vrai serveur HTTP local : rend toujours la même réponse et garde les requêtes reçues.
    pub struct Instance {
        pub adresse: String,
        recues: Arc<Mutex<Vec<String>>>,
    }

    impl Instance {
        pub fn repondant(statut: &str, entetes: &str, corps: &str) -> Self {
            Self::avec_effet(statut, entetes, corps, || {})
        }

        /// `effet` s'exécute entre la réception de la requête et la réponse.
        pub fn avec_effet(
            statut: &str,
            entetes: &str,
            corps: &str,
            effet: impl Fn() + Send + 'static,
        ) -> Self {
            let ecoute = std::net::TcpListener::bind("127.0.0.1:0").expect("écoute");
            let adresse = format!("http://{}", ecoute.local_addr().expect("adresse"));
            let recues = Arc::new(Mutex::new(Vec::new()));
            let journal = Arc::clone(&recues);
            let reponse = format!(
                "HTTP/1.1 {statut}\r\n{entetes}content-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{corps}",
                corps.len()
            );
            std::thread::spawn(move || {
                for flux in ecoute.incoming() {
                    let Ok(mut flux) = flux else { return };
                    let requete = lire_requete(&mut flux);
                    journal.lock().expect("journal").push(requete);
                    effet();
                    let _ = flux.write_all(reponse.as_bytes());
                }
            });
            Self { adresse, recues }
        }

        pub fn delivrant(acces: &str) -> Self {
            let corps = serde_json::json!({ "access_token": acces }).to_string();
            Self::repondant("200 OK", "", &corps)
        }

        pub fn recues(&self) -> Vec<String> {
            self.recues.lock().expect("journal").clone()
        }
    }

    fn lire_requete(flux: &mut std::net::TcpStream) -> String {
        let mut recu = Vec::new();
        let mut tampon = [0u8; 4096];
        loop {
            let texte = String::from_utf8_lossy(&recu).into_owned();
            if let Some((entetes, corps)) = texte.split_once("\r\n\r\n") {
                let attendu = entetes
                    .lines()
                    .filter_map(|l| l.split_once(':'))
                    .find(|(nom, _)| nom.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, v)| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if corps.len() >= attendu {
                    return texte;
                }
            }
            match flux.read(&mut tampon) {
                Ok(0) | Err(_) => return texte,
                Ok(n) => recu.extend_from_slice(&tampon[..n]),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::essais::{jeton, jeton_de, Instance};
    use super::*;

    fn jeton_avec_exp(exp: u64) -> String {
        jeton(&serde_json::json!({ "exp": exp }))
    }

    #[test]
    fn le_compte_se_lit_dans_le_jeton() {
        assert_eq!(
            compte_du_jeton(&jeton_de("CAB-1", "util-1", "a")),
            Some(("cab-1".to_owned(), "util-1".to_owned()))
        );
        assert_eq!(compte_du_jeton("pas-un-jeton"), None);
        assert_eq!(compte_du_jeton(&jeton_avec_exp(1)), None);
        assert_eq!(compte_du_jeton(&jeton_de("", "util-1", "a")), None);
    }

    #[tokio::test]
    async fn un_acces_delivre_est_rendu() {
        let instance = Instance::delivrant("acces");
        assert_eq!(
            demander_acces(&instance.adresse, "r").await,
            Ok("acces".to_owned())
        );
        let recues = instance.recues();
        assert_eq!(recues.len(), 1);
        assert!(recues[0].starts_with("POST /api/auth/rafraichir "));
    }

    #[tokio::test]
    async fn aucune_redirection_ne_transporte_le_jeton() {
        for statut in [
            "307 Temporary Redirect",
            "308 Permanent Redirect",
            "302 Found",
        ] {
            let ailleurs = Instance::delivrant("vol");
            let entete = format!("location: {}/vol\r\n", ailleurs.adresse);
            let instance = Instance::repondant(statut, &entete, "");
            assert_eq!(
                demander_acces(&instance.adresse, "r").await,
                Err(EchecJeton::Transitoire),
                "{statut}"
            );
            assert_eq!(instance.recues().len(), 1);
            assert!(
                ailleurs.recues().is_empty(),
                "{statut} : jeton parti ailleurs"
            );
        }
        // Témoin : le serveur d'arrivée répond bien à un appel direct.
        let temoin = Instance::delivrant("vol");
        assert!(demander_acces(&temoin.adresse, "r").await.is_ok());
    }

    #[tokio::test]
    async fn seul_un_401_vaut_refus() {
        let cas = [
            ("401 Unauthorized", "{}", EchecJeton::Revoque),
            ("403 Forbidden", "{}", EchecJeton::Transitoire),
            ("500 Internal Server Error", "{}", EchecJeton::Transitoire),
            (
                "201 Created",
                r#"{"access_token":"a"}"#,
                EchecJeton::Transitoire,
            ),
            ("200 OK", "<html>portail</html>", EchecJeton::Transitoire),
            ("200 OK", r#"{"access_token":""}"#, EchecJeton::Transitoire),
        ];
        for (statut, corps, attendu) in cas {
            let instance = Instance::repondant(statut, "", corps);
            assert_eq!(
                demander_acces(&instance.adresse, "r").await,
                Err(attendu),
                "{statut} {corps}"
            );
        }
        let ferme = std::net::TcpListener::bind("127.0.0.1:0").expect("écoute");
        let adresse = format!("http://{}", ferme.local_addr().expect("adresse"));
        drop(ferme);
        assert_eq!(
            demander_acces(&adresse, "r").await,
            Err(EchecJeton::Transitoire),
            "coupure"
        );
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
