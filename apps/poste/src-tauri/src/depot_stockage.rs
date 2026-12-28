//! Échanges de fichiers avec le stockage de l'instance, hors webview (évite le CORS). Chaque échange est borné par le
//! silence, jamais par la durée totale : un gros fichier sur une ligne lente n'est pas coupé tant qu'il avance.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use futures_lite::stream;
use tauri::AppHandle;
use tokio::time::Instant;

use crate::document_cache::{
    fichier_existant_du_document, origine_stockage_connectee, url_origine_autorisee,
    verifier_entetes,
};
use crate::lieux::LieuxPoste;
use crate::references;

const DELAI_CONNEXION: Duration = Duration::from_secs(15);
/// Silence toléré : aucun octet accepté ni reçu pendant ce temps.
const SILENCE: Duration = Duration::from_secs(60);
const MORCEAU: usize = 64 * 1024;
const MODIFIE_PENDANT_LE_DEPOT: &str = "document enregistré pendant le dépôt";

fn preparer_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(DELAI_CONNEXION)
}

/// Client des dépôts. L'origine est vérifiée avant l'appel ; aucune redirection n'est suivie, sinon le stockage pourrait
/// envoyer le fichier, ou le faire venir, d'une autre origine. Le silence est surveillé par `deposer`.
fn client_depot() -> Result<reqwest::Client, String> {
    preparer_client()
        .build()
        .map_err(|err| format!("client du stockage : {err}"))
}

/// Client des téléchargements, avec les mêmes règles. `silence` borne l'attente de chaque lecture.
fn client_lecture(silence: Duration) -> Result<reqwest::Client, String> {
    preparer_client()
        .read_timeout(silence)
        .build()
        .map_err(|err| format!("client du stockage : {err}"))
}

/// Lit un objet du stockage. L'appelant a vérifié l'origine de `url`.
pub async fn telecharger(url: &str) -> Result<Vec<u8>, String> {
    telecharger_avec(url, SILENCE).await
}

async fn telecharger_avec(url: &str, silence: Duration) -> Result<Vec<u8>, String> {
    let reponse = client_lecture(silence)?
        .get(url)
        .send()
        .await
        .map_err(|err| format!("téléchargement : {err}"))?;
    if !reponse.status().is_success() {
        return Err(format!("téléchargement HTTP {}", reponse.status()));
    }
    let octets = reponse
        .bytes()
        .await
        .map_err(|err| format!("lecture corps : {err}"))?;
    Ok(octets.to_vec())
}

/// Le dépôt ne vise que l'origine du stockage de l'instance, avec la liste fermée d'en-têtes.
fn verifier_depot(
    url: &str,
    entetes: &HashMap<String, String>,
    origine: &str,
) -> Result<(), String> {
    verifier_entetes(entetes)?;
    url_origine_autorisee(url, origine)
}

/// Dépose `octets`. Le délai de lecture de reqwest court dès le début de l'envoi : il couperait un long dépôt qui avance.
/// Le silence est donc compté depuis le dernier morceau pris par le réseau.
async fn deposer(
    url: &str,
    octets: Vec<u8>,
    entetes: HashMap<String, String>,
    silence: Duration,
) -> Result<(), String> {
    let taille = octets.len();
    let avance = Arc::new(Mutex::new(Instant::now()));
    let vue = Arc::clone(&avance);
    let morceaux = (0..taille.div_ceil(MORCEAU)).map(move |rang| {
        *vue.lock().unwrap_or_else(PoisonError::into_inner) = Instant::now();
        let debut = rang * MORCEAU;
        let fin = taille.min(debut + MORCEAU);
        Ok::<_, std::io::Error>(octets[debut..fin].to_vec())
    });
    let mut requete = client_depot()?
        .put(url)
        .header(reqwest::header::CONTENT_LENGTH, taille)
        .body(reqwest::Body::wrap_stream(stream::iter(morceaux)));
    for (cle, valeur) in entetes {
        requete = requete.header(cle, valeur);
    }
    let mut envoi = std::pin::pin!(requete.send());
    let reponse = loop {
        let echeance = *avance.lock().unwrap_or_else(PoisonError::into_inner) + silence;
        if echeance <= Instant::now() {
            return Err("dépôt : le stockage ne répond plus".to_owned());
        }
        tokio::select! {
            reponse = &mut envoi => break reponse.map_err(|err| format!("dépôt : {err}"))?,
            () = tokio::time::sleep_until(echeance) => {}
        }
    };
    if !reponse.status().is_success() {
        return Err(format!("dépôt HTTP {}", reponse.status()));
    }
    Ok(())
}

/// Dépôt d'octets fournis par l'interface.
#[tauri::command]
pub async fn deposer_octets_url(
    app: AppHandle,
    url: String,
    octets: Vec<u8>,
    entetes: HashMap<String, String>,
) -> Result<(), String> {
    verifier_depot(&url, &entetes, &origine_stockage_connectee(&app).await?)?;
    deposer(&url, octets, entetes, SILENCE).await
}

/// Lit le fichier courant du document, s'il a toujours le contenu annoncé : l'instance ne scelle que cette empreinte.
fn lire_contenu(lieux: &LieuxPoste, document_id: &str, empreinte: &str) -> Result<Vec<u8>, String> {
    let chemin = fichier_existant_du_document(lieux, document_id)?;
    let octets = std::fs::read(&chemin).map_err(|err| err.to_string())?;
    if references::empreinte(&octets) == empreinte {
        Ok(octets)
    } else {
        Err(MODIFIE_PENDANT_LE_DEPOT.to_owned())
    }
}

async fn hors_tache<T: Send + 'static>(
    travail: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(travail)
        .await
        .map_err(|err| err.to_string())?
}

/// Empreinte du fichier courant d'un document du cache.
#[tauri::command]
pub async fn empreinte_document_cache(
    app: AppHandle,
    document_id: String,
) -> Result<String, String> {
    hors_tache(move || {
        let lieux = LieuxPoste::depuis_app(&app)?;
        references::empreinte_fichier(&fichier_existant_du_document(&lieux, &document_id)?)
    })
    .await
}

/// Dépose un document du cache sans faire passer ses octets par l'interface.
#[tauri::command]
pub async fn deposer_document_cache(
    app: AppHandle,
    document_id: String,
    empreinte: String,
    url: String,
    entetes: HashMap<String, String>,
) -> Result<(), String> {
    verifier_depot(&url, &entetes, &origine_stockage_connectee(&app).await?)?;
    let octets =
        hors_tache(move || lire_contenu(&LieuxPoste::depuis_app(&app)?, &document_id, &empreinte))
            .await?;
    deposer(&url, octets, entetes, SILENCE).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lieux::essais::{ecrire, Dossier};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    const DOCUMENT: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const OK: &str = "HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
    const COURT: Duration = Duration::from_millis(400);

    /// Serveur HTTP d'une seule requête : lit l'en-tête, puis `corps` octets avec une pause tous les 256 Kio, et répond.
    /// Le récepteur rend le corps reçu.
    fn serveur(
        reponse: String,
        corps: usize,
        pause: Duration,
    ) -> (String, std::sync::mpsc::Receiver<Vec<u8>>) {
        let ecoute = TcpListener::bind("127.0.0.1:0").expect("écoute");
        let origine = format!("http://{}", ecoute.local_addr().expect("adresse"));
        let (emetteur, recepteur) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let Ok((mut flux, _)) = ecoute.accept() else {
                return;
            };
            let mut recu = Vec::new();
            let mut tampon = vec![0u8; 256 * 1024];
            let debut = loop {
                let Ok(n @ 1..) = flux.read(&mut tampon) else {
                    return;
                };
                recu.extend_from_slice(&tampon[..n]);
                if let Some(fin) = recu.windows(4).position(|f| f == b"\r\n\r\n") {
                    break fin + 4;
                }
            };
            let mut depuis_pause = 0;
            while recu.len() < debut + corps {
                let Ok(n @ 1..) = flux.read(&mut tampon) else {
                    break;
                };
                recu.extend_from_slice(&tampon[..n]);
                depuis_pause += n;
                if depuis_pause >= tampon.len() {
                    depuis_pause = 0;
                    std::thread::sleep(pause);
                }
            }
            let _ = flux.write_all(reponse.as_bytes());
            let _ = emetteur.send(recu.split_off(debut));
        });
        (origine, recepteur)
    }

    /// Serveur qui accepte la connexion et ne répond jamais.
    fn serveur_muet() -> (String, TcpListener) {
        let ecoute = TcpListener::bind("127.0.0.1:0").expect("écoute");
        let origine = format!("http://{}", ecoute.local_addr().expect("adresse"));
        (origine, ecoute)
    }

    fn entete(nom: &str) -> HashMap<String, String> {
        HashMap::from([(nom.to_owned(), "x".to_owned())])
    }

    #[test]
    fn un_depot_vers_l_origine_du_stockage_est_accepte() {
        let url = "https://stockage.exemple.test/seau/objet?X-Amz-Signature=a";
        let origine = "https://stockage.exemple.test";
        assert_eq!(
            verifier_depot(url, &entete("x-amz-meta-a"), origine),
            Ok(())
        );
        assert_eq!(verifier_depot(url, &HashMap::new(), origine), Ok(()));
    }

    #[test]
    fn un_depot_vers_une_autre_origine_est_refuse() {
        for url in [
            "",
            "https://ailleurs.exemple.test/objet",
            "http://stockage.exemple.test/objet",
            "https://stockage.exemple.test@ailleurs.exemple.test/objet",
            "file:///C:/Windows/win.ini",
        ] {
            let refus = verifier_depot(url, &HashMap::new(), "https://stockage.exemple.test");
            assert!(refus.is_err(), "{url}");
        }
    }

    #[test]
    fn un_en_tete_hors_liste_est_refuse() {
        for nom in ["authorization", "cookie", "host"] {
            let url = "https://stockage.exemple.test/objet";
            let refus = verifier_depot(url, &entete(nom), "https://stockage.exemple.test");
            assert!(refus.is_err(), "{nom}");
        }
    }

    #[tokio::test]
    async fn aucun_echange_ne_suit_une_redirection() {
        for depot in [true, false] {
            let (ailleurs, recu_ailleurs) = serveur(OK.to_owned(), 0, Duration::ZERO);
            for statut in ["302 Found", "307 Temporary Redirect"] {
                let redirection = format!(
                    "HTTP/1.1 {statut}\r\nlocation: {ailleurs}/vol\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                );
                let corps = if depot { 14 } else { 0 };
                let (stockage, _recu) = serveur(redirection, corps, Duration::ZERO);
                let url = format!("{stockage}/objet");
                let echec = if depot {
                    deposer(&url, b"contenu fictif".to_vec(), HashMap::new(), SILENCE)
                        .await
                        .expect_err("redirection")
                } else {
                    telecharger(&url).await.expect_err("redirection")
                };
                assert!(echec.contains(&statut[..3]), "{echec}");
            }
            assert!(
                recu_ailleurs
                    .recv_timeout(Duration::from_millis(500))
                    .is_err(),
                "une autre origine a reçu la requête"
            );
        }
    }

    #[tokio::test]
    async fn un_stockage_muet_ne_retient_pas_l_envoi() {
        let (origine, _ecoute) = serveur_muet();
        let url = format!("{origine}/objet");
        let borne = Duration::from_secs(10);
        let depot = deposer(&url, vec![1; 14], HashMap::new(), COURT);
        let depot = tokio::time::timeout(borne, depot)
            .await
            .expect("dépôt figé");
        assert!(depot.expect_err("muet").contains("ne répond plus"));
        let lecture = tokio::time::timeout(borne, telecharger_avec(&url, COURT)).await;
        assert!(lecture.expect("lecture figée").is_err());
    }

    /// La durée totale dépasse largement le silence toléré, mais l'envoi avance.
    #[tokio::test]
    async fn un_depot_lent_qui_avance_n_est_pas_coupe() {
        let octets: Vec<u8> = (0..16 * 1024 * 1024_u32)
            .map(|i| i.to_le_bytes()[1])
            .collect();
        let (origine, recu) = serveur(OK.to_owned(), octets.len(), Duration::from_millis(30));
        let debut = Instant::now();
        deposer(
            &format!("{origine}/objet"),
            octets.clone(),
            HashMap::new(),
            COURT,
        )
        .await
        .expect("dépôt");
        assert!(debut.elapsed() > COURT * 2, "{:?}", debut.elapsed());
        assert!(recu.recv().expect("corps") == octets, "corps différent");
    }

    #[test]
    fn seul_le_contenu_annonce_est_depose() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        let chemin = lieux.cache_documents().join(DOCUMENT).join("note.docx");
        ecrire(&chemin, b"v1");
        let annoncee = references::empreinte(b"v1");
        assert_eq!(
            lire_contenu(&lieux, DOCUMENT, &annoncee),
            Ok(b"v1".to_vec())
        );
        ecrire(&chemin, b"v1 et ma modification");
        assert_eq!(
            lire_contenu(&lieux, DOCUMENT, &annoncee),
            Err(MODIFIE_PENDANT_LE_DEPOT.to_owned())
        );
    }
}
