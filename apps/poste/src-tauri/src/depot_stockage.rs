//! Échanges de fichiers avec le stockage de l'instance, hors webview (évite le CORS). Chaque échange est borné par le
//! silence, jamais par la durée totale : un gros fichier sur une ligne lente n'est pas coupé tant qu'il avance.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use futures_lite::stream;
use hyper_rustls::HttpsConnector;
use hyper_util::client::legacy::connect::{proxy::Tunnel, Connect, HttpConnector};
use hyper_util::client::legacy::Client;
use hyper_util::client::proxy::matcher::Matcher;
use hyper_util::rt::TokioExecutor;
use reqwest::Body;
use rustls_platform_verifier::BuilderVerifierExt;
use tauri::http::{header, uri::Scheme, Request, StatusCode};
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
/// Tampon d'envoi du système. Sans borne, Linux garde jusqu'à 4 Mo : le dernier morceau est pris bien avant d'être envoyé,
/// et la fin d'un dépôt lent passe pour un silence. Plus petit, il briderait le débit d'une ligne à latence : 12 Mo/s à
/// 128 Ko pour un aller-retour de 20 ms, 81 Mo/s à 1 Mo.
const TAMPON_ENVOI: usize = 1024 * 1024;
const MODIFIE_PENDANT_LE_DEPOT: &str = "document enregistré pendant le dépôt";

/// Client des téléchargements. Aucune redirection n'est suivie, sinon le stockage pourrait faire venir le fichier d'une
/// autre origine. `silence` borne l'attente de chaque lecture.
fn client_lecture(silence: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(DELAI_CONNEXION)
        .read_timeout(silence)
        .build()
        .map_err(|err| format!("client du stockage : {err}"))
}

/// Certificats vérifiés par le système, comme reqwest.
fn tls_du_systeme() -> Result<rustls::ClientConfig, rustls::Error> {
    let fournisseur = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(fournisseur)
        .with_safe_default_protocol_versions()?
        .with_platform_verifier()?
        .with_no_client_auth())
}

/// Envoie la requête d'un dépôt et rend le statut de la réponse. `reqwest` ne laisse pas régler le tampon d'envoi : la
/// connexion est montée ici, en HTTP/1.1, avec le mandataire du système pour HTTPS. L'origine est vérifiée avant l'appel ;
/// ce client ne suit aucune redirection, sinon le stockage pourrait envoyer le fichier à une autre origine.
async fn envoyer(mandataires: &Matcher, requete: Request<Body>) -> Result<StatusCode, String> {
    let mut tcp = HttpConnector::new();
    tcp.enforce_http(false);
    tcp.set_nodelay(true);
    tcp.set_connect_timeout(Some(DELAI_CONNEXION));
    tcp.set_send_buffer_size(Some(TAMPON_ENVOI));
    let tls = Arc::new(tls_du_systeme().map_err(|err| format!("client du stockage : {err}"))?);
    let direct = HttpsConnector::from((tcp, Arc::clone(&tls)));
    let mandataire = (requete.uri().scheme() == Some(&Scheme::HTTPS))
        .then(|| mandataires.intercept(requete.uri()))
        .flatten();
    let Some(mandataire) = mandataire else {
        return envoyer_par(direct, requete).await;
    };
    let mut tunnel = Tunnel::new(mandataire.uri().clone(), direct);
    if let Some(acces) = mandataire.basic_auth() {
        tunnel = tunnel.with_auth(acces.clone());
    }
    envoyer_par(HttpsConnector::from((tunnel, tls)), requete).await
}

async fn envoyer_par<C>(connexion: C, requete: Request<Body>) -> Result<StatusCode, String>
where
    C: Connect + Clone + Send + Sync + 'static,
{
    Client::builder(TokioExecutor::new())
        .build(connexion)
        .request(requete)
        .await
        .map(|reponse| reponse.status())
        .map_err(|err| {
            let cause = if err.is_connect() {
                "connexion au stockage impossible"
            } else {
                "envoi interrompu"
            };
            format!("dépôt : {cause}")
        })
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

/// Dépose `octets`. Le silence est compté depuis le dernier morceau pris par le système ; le premier n'est demandé qu'une
/// fois la connexion établie, d'où le délai de connexion jusque-là.
async fn deposer(
    url: &str,
    octets: Vec<u8>,
    entetes: HashMap<String, String>,
    silence: Duration,
) -> Result<(), String> {
    let taille = octets.len();
    let echeance = Arc::new(Mutex::new(Instant::now() + DELAI_CONNEXION.min(silence)));
    let vue = Arc::clone(&echeance);
    let morceaux = (0..taille.div_ceil(MORCEAU)).map(move |rang| {
        *vue.lock().unwrap_or_else(PoisonError::into_inner) = Instant::now() + silence;
        let debut = rang * MORCEAU;
        let fin = taille.min(debut + MORCEAU);
        Ok::<_, std::io::Error>(octets[debut..fin].to_vec())
    });
    let mut requete = Request::put(url).header(header::CONTENT_LENGTH, taille);
    for (cle, valeur) in entetes {
        requete = requete.header(cle, valeur);
    }
    let requete = requete
        .body(Body::wrap_stream(stream::iter(morceaux)))
        .map_err(|err| format!("dépôt : {err}"))?;
    let mandataires = Matcher::from_system();
    let mut envoi = std::pin::pin!(envoyer(&mandataires, requete));
    let statut = loop {
        let echeance = *echeance.lock().unwrap_or_else(PoisonError::into_inner);
        if echeance <= Instant::now() {
            return Err("dépôt : le stockage ne répond plus".to_owned());
        }
        tokio::select! {
            statut = &mut envoi => break statut?,
            () = tokio::time::sleep_until(echeance) => {}
        }
    };
    if !statut.is_success() {
        return Err(format!("dépôt HTTP {statut}"));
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

    /// Cabinet derrière un serveur mandataire : le dépôt HTTPS passe par lui, dans un tunnel, avec son accès.
    #[tokio::test]
    async fn un_depot_https_passe_par_le_mandataire_du_systeme() {
        let ecoute = TcpListener::bind("127.0.0.1:0").expect("écoute");
        let adresse = format!(
            "http://essai:essai@{}",
            ecoute.local_addr().expect("adresse")
        );
        let demande = std::thread::spawn(move || {
            let (mut flux, _) = ecoute.accept().expect("connexion");
            let mut recu = Vec::new();
            let mut tampon = [0u8; 1024];
            while !recu.ends_with(b"\r\n\r\n") {
                let lus = flux.read(&mut tampon).expect("demande");
                assert!(lus > 0, "demande coupée");
                recu.extend_from_slice(&tampon[..lus]);
            }
            let _ = flux.write_all(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
            String::from_utf8(recu).expect("texte").to_lowercase()
        });
        let requete = Request::put("https://stockage.exemple.test/objet")
            .body(Body::from("contenu fictif"))
            .expect("requête");
        let mandataires = Matcher::builder().https(adresse).build();
        assert_eq!(
            envoyer(&mandataires, requete).await,
            Err("dépôt : connexion au stockage impossible".to_owned())
        );
        let demande = demande.join().expect("mandataire");
        assert!(
            demande.starts_with("connect stockage.exemple.test:443 http/1.1\r\n"),
            "{demande}"
        );
        assert!(
            demande.contains("\r\nproxy-authorization: basic "),
            "{demande}"
        );
        assert!(!demande.contains("contenu fictif"), "{demande}");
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
