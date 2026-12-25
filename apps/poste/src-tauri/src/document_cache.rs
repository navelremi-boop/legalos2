//! Cache local des documents + surveillance filesystem (`notify`).
//! Aucun éditeur codé en dur : l'ouverture passe par `tauri-plugin-opener`.
//! Les commandes prennent un UUID de document, jamais un chemin fourni par l'interface.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

pub struct SurveillanceDocuments {
    watchers: Mutex<HashMap<String, RecommendedWatcher>>,
    chemins: Mutex<HashMap<String, PathBuf>>,
}

impl Default for SurveillanceDocuments {
    fn default() -> Self {
        Self {
            watchers: Mutex::new(HashMap::new()),
            chemins: Mutex::new(HashMap::new()),
        }
    }
}

/// Origine du stockage de l'instance connectée, lue par le Rust (jamais crue depuis l'URL seule).
pub struct OrigineStockage {
    instance: Mutex<Option<String>>,
    stockage: Mutex<Option<String>>,
}

impl Default for OrigineStockage {
    fn default() -> Self {
        Self {
            instance: Mutex::new(None),
            stockage: Mutex::new(None),
        }
    }
}

impl OrigineStockage {
    pub fn fixer_instance(&self, instance_url: &str) {
        if let Ok(mut instance) = self.instance.lock() {
            *instance = Some(instance_url.trim_end_matches('/').to_owned());
        }
        if let Ok(mut stockage) = self.stockage.lock() {
            *stockage = None;
        }
    }

    fn instance(&self) -> Option<String> {
        self.instance.lock().ok().and_then(|v| v.clone())
    }

    fn stockage(&self) -> Option<String> {
        self.stockage.lock().ok().and_then(|v| v.clone())
    }

    fn fixer_stockage(&self, origine: String) {
        if let Ok(mut stockage) = self.stockage.lock() {
            *stockage = Some(origine);
        }
    }
}

#[derive(Clone, Serialize)]
struct CacheModifie {
    document_id: String,
    chemin: String,
}

pub fn uuid_document(document_id: &str) -> Result<String, String> {
    let id = document_id.trim();
    if id.len() != 36 {
        return Err("identifiant de document invalide".into());
    }
    let octets = id.as_bytes();
    for (i, c) in octets.iter().enumerate() {
        let tiret = matches!(i, 8 | 13 | 18 | 23);
        if tiret {
            if *c != b'-' {
                return Err("identifiant de document invalide".into());
            }
        } else if !c.is_ascii_hexdigit() {
            return Err("identifiant de document invalide".into());
        }
    }
    Ok(id.to_ascii_lowercase())
}

pub fn nom_fichier_cache(nom_fichier: &str) -> Result<String, String> {
    if nom_fichier.contains("..") {
        return Err("nom de fichier invalide".into());
    }
    let chemin = Path::new(nom_fichier);
    if chemin.is_absolute() {
        return Err("chemin absolu refusé".into());
    }
    let nom = chemin
        .file_name()
        .ok_or_else(|| "nom de fichier invalide".to_owned())?
        .to_string_lossy()
        .into_owned();
    if nom.is_empty() || nom == "." || nom == ".." || nom != nom_fichier {
        return Err("nom de fichier invalide".into());
    }
    Ok(nom)
}

pub fn racine_cache_documents(app_data: &Path) -> PathBuf {
    app_data.join("cache").join("documents")
}

fn est_sous_racine(racine: &Path, candidat: &Path) -> bool {
    candidat.starts_with(racine)
}

/// Canonise `chemin` et exige qu'il reste sous `racine` (après canonisation de la racine).
pub fn verifier_sous_cache(racine: &Path, chemin: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(racine).map_err(|err| err.to_string())?;
    let racine_canon = racine.canonicalize().map_err(|err| err.to_string())?;
    if chemin.exists() {
        let meta = std::fs::symlink_metadata(chemin).map_err(|err| err.to_string())?;
        if meta.file_type().is_symlink() {
            let cible = chemin.canonicalize().map_err(|err| err.to_string())?;
            if !est_sous_racine(&racine_canon, &cible) {
                return Err("lien symbolique hors du cache".into());
            }
        }
        let canon = chemin.canonicalize().map_err(|err| err.to_string())?;
        if !est_sous_racine(&racine_canon, &canon) {
            return Err("chemin hors du cache".into());
        }
        return Ok(canon);
    }
    let parent = chemin
        .parent()
        .ok_or_else(|| "répertoire parent absent".to_owned())?;
    std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    let parent_canon = parent.canonicalize().map_err(|err| err.to_string())?;
    if !est_sous_racine(&racine_canon, &parent_canon) {
        return Err("chemin hors du cache".into());
    }
    Ok(parent_canon.join(
        chemin
            .file_name()
            .ok_or_else(|| "nom de fichier invalide".to_owned())?,
    ))
}

pub fn chemin_document_calcule(
    racine: &Path,
    document_id: &str,
    nom_fichier: &str,
) -> Result<PathBuf, String> {
    let id = uuid_document(document_id)?;
    let nom = nom_fichier_cache(nom_fichier)?;
    let candidat = racine.join(&id).join(&nom);
    verifier_sous_cache(racine, &candidat)
}

fn fichier_existant_du_document(racine: &Path, document_id: &str) -> Result<PathBuf, String> {
    let id = uuid_document(document_id)?;
    let dir = racine.join(&id);
    let dir = verifier_sous_cache(racine, &dir)?;
    let mut fichiers = Vec::new();
    for entree in std::fs::read_dir(&dir).map_err(|err| err.to_string())? {
        let entree = entree.map_err(|err| err.to_string())?;
        let path = entree.path();
        if path.is_file() {
            fichiers.push(verifier_sous_cache(racine, &path)?);
        }
    }
    fichiers
        .into_iter()
        .next()
        .ok_or_else(|| "document absent du cache".to_owned())
}

pub fn origine_url(url: &str) -> Result<String, String> {
    let url = url.trim();
    let Some((schema, reste)) = url.split_once("://") else {
        return Err("URL invalide".into());
    };
    if schema != "http" && schema != "https" {
        return Err("URL invalide".into());
    }
    let hote = reste.split(['/', '?', '#']).next().unwrap_or("");
    if hote.is_empty() {
        return Err("URL invalide".into());
    }
    Ok(format!("{schema}://{hote}").to_ascii_lowercase())
}

pub fn url_origine_autorisee(url: &str, origine_stockage: &str) -> Result<(), String> {
    let origine = origine_url(url)?;
    let attendue = match origine_url(origine_stockage) {
        Ok(o) => o,
        Err(_) => {
            let o = origine_stockage
                .trim()
                .trim_end_matches('/')
                .to_ascii_lowercase();
            if o.is_empty() {
                return Err("origine de stockage absente".into());
            }
            o
        }
    };
    if origine != attendue {
        return Err("URL d'une autre origine".into());
    }
    Ok(())
}

/// Client des échanges avec le stockage. L'origine est vérifiée avant l'appel ; aucune redirection n'est
/// suivie, sinon le stockage pourrait envoyer le fichier, ou le faire venir, d'une autre origine.
pub(crate) fn client_stockage() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|err| format!("client du stockage : {err}"))
}

pub fn entete_autorise(nom: &str) -> bool {
    let n = nom.trim().to_ascii_lowercase();
    n == "content-type" || n == "content-md5" || n.starts_with("x-amz-")
}

pub fn verifier_entetes(entetes: &HashMap<String, String>) -> Result<(), String> {
    for nom in entetes.keys() {
        if !entete_autorise(nom) {
            return Err(format!("en-tête hors liste : {nom}"));
        }
    }
    Ok(())
}

fn racine_depuis_app(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app.path().app_data_dir().map_err(|err| err.to_string())?;
    Ok(racine_cache_documents(&base))
}

async fn origine_stockage_connectee(app: &AppHandle) -> Result<String, String> {
    let etat = app.state::<OrigineStockage>();
    if let Some(origine) = etat.stockage() {
        return Ok(origine);
    }
    let instance = etat
        .instance()
        .ok_or_else(|| "instance non connectée".to_owned())?;
    let url = format!("{instance}/health");
    let reponse = reqwest::get(&url)
        .await
        .map_err(|err| format!("santé instance : {err}"))?;
    if !reponse.status().is_success() {
        return Err(format!("santé instance HTTP {}", reponse.status()));
    }
    let corps: serde_json::Value = reponse
        .json()
        .await
        .map_err(|err| format!("santé instance : {err}"))?;
    let origine = corps
        .get("stockage_origine")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "origine du stockage absente".to_owned())?
        .to_owned();
    etat.fixer_stockage(origine.clone());
    Ok(origine)
}

pub fn ecrire_cache_document_interne(
    app: &AppHandle,
    state: &SurveillanceDocuments,
    document_id: String,
    nom_fichier: String,
    octets: &[u8],
) -> Result<String, String> {
    let racine = racine_depuis_app(app)?;
    let chemin = chemin_document_calcule(&racine, &document_id, &nom_fichier)?;
    std::fs::write(&chemin, octets).map_err(|err| err.to_string())?;
    let chemin = verifier_sous_cache(&racine, &chemin)?;
    if let Ok(mut chemins) = state.chemins.lock() {
        chemins.insert(uuid_document(&document_id)?, chemin.clone());
    }
    Ok(chemin.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn ecrire_cache_document(
    app: AppHandle,
    state: State<'_, SurveillanceDocuments>,
    document_id: String,
    nom_fichier: String,
    octets: Vec<u8>,
) -> Result<String, String> {
    ecrire_cache_document_interne(&app, state.inner(), document_id, nom_fichier, &octets)
}

/// Télécharge l'URL (lien présigné Garage) hors webview pour éviter le CORS.
#[tauri::command]
pub async fn telecharger_vers_cache(
    app: AppHandle,
    state: State<'_, SurveillanceDocuments>,
    document_id: String,
    nom_fichier: String,
    url: String,
) -> Result<String, String> {
    uuid_document(&document_id)?;
    nom_fichier_cache(&nom_fichier)?;
    let origine = origine_stockage_connectee(&app).await?;
    url_origine_autorisee(&url, &origine)?;
    let reponse = client_stockage()?
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("téléchargement : {err}"))?;
    if !reponse.status().is_success() {
        return Err(format!("téléchargement HTTP {}", reponse.status()));
    }
    let octets = reponse
        .bytes()
        .await
        .map_err(|err| format!("lecture corps : {err}"))?
        .to_vec();
    ecrire_cache_document_interne(&app, state.inner(), document_id, nom_fichier, &octets)
}

#[tauri::command]
pub fn chemin_cache_document(
    app: AppHandle,
    state: State<'_, SurveillanceDocuments>,
    document_id: String,
) -> Result<Option<String>, String> {
    let id = uuid_document(&document_id)?;
    if let Ok(chemins) = state.chemins.lock() {
        if let Some(chemin) = chemins.get(&id) {
            return Ok(Some(chemin.to_string_lossy().into_owned()));
        }
    }
    let racine = racine_depuis_app(&app)?;
    match fichier_existant_du_document(&racine, &id) {
        Ok(chemin) => Ok(Some(chemin.to_string_lossy().into_owned())),
        Err(_) => Ok(None),
    }
}

#[tauri::command]
pub fn lire_octets_cache(app: AppHandle, document_id: String) -> Result<Vec<u8>, String> {
    let racine = racine_depuis_app(&app)?;
    let chemin = fichier_existant_du_document(&racine, &document_id)?;
    std::fs::read(&chemin).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn ecrire_octets_cache(
    app: AppHandle,
    document_id: String,
    octets: Vec<u8>,
) -> Result<(), String> {
    let racine = racine_depuis_app(&app)?;
    let chemin = fichier_existant_du_document(&racine, &document_id)?;
    std::fs::write(&chemin, octets).map_err(|err| err.to_string())
}

/// Dépôt S3 / Garage hors webview (évite le CORS sur l'endpoint public).
#[tauri::command]
pub async fn deposer_octets_url(
    app: AppHandle,
    url: String,
    octets: Vec<u8>,
    entetes: HashMap<String, String>,
) -> Result<(), String> {
    verifier_entetes(&entetes)?;
    let origine = origine_stockage_connectee(&app).await?;
    url_origine_autorisee(&url, &origine)?;
    let mut req = client_stockage()?.put(&url).body(octets);
    for (cle, valeur) in entetes {
        req = req.header(cle, valeur);
    }
    let reponse = req.send().await.map_err(|err| format!("dépôt : {err}"))?;
    if !reponse.status().is_success() {
        return Err(format!("dépôt HTTP {}", reponse.status()));
    }
    Ok(())
}

/// Origine du stockage annoncée par l'instance connectée.
pub(crate) async fn origine_stockage_instance(app: &AppHandle) -> Result<String, String> {
    origine_stockage_connectee(app).await
}

#[tauri::command]
pub fn surveiller_cache_document(
    app: AppHandle,
    state: State<'_, SurveillanceDocuments>,
    document_id: String,
) -> Result<(), String> {
    let id = uuid_document(&document_id)?;
    let racine = racine_depuis_app(&app)?;
    let path = fichier_existant_du_document(&racine, &id)?;
    let parent = path
        .parent()
        .ok_or_else(|| "répertoire parent absent".to_owned())?
        .to_path_buf();
    let cible = path.clone();
    let doc_id = id.clone();
    let app_emit = app.clone();

    let mut watcher = RecommendedWatcher::new(
        move |res: Result<Event, notify::Error>| {
            let Ok(event) = res else {
                return;
            };
            let pertinent = matches!(
                event.kind,
                EventKind::Modify(_) | EventKind::Create(_) | EventKind::Remove(_)
            );
            if !pertinent {
                return;
            }
            let touche = event.paths.iter().any(|p| {
                p == &cible
                    || p.file_name()
                        .is_some_and(|n| cible.file_name().is_some_and(|c| n == c))
            });
            if !touche && !event.paths.is_empty() {
                return;
            }
            let _ = app_emit.emit(
                "document-cache-modifie",
                CacheModifie {
                    document_id: doc_id.clone(),
                    chemin: cible.to_string_lossy().into_owned(),
                },
            );
        },
        notify::Config::default(),
    )
    .map_err(|err| err.to_string())?;

    watcher
        .watch(&parent, RecursiveMode::NonRecursive)
        .map_err(|err| err.to_string())?;

    if let Ok(mut chemins) = state.chemins.lock() {
        chemins.insert(id.clone(), path);
    }
    let mut watchers = state.watchers.lock().map_err(|err| err.to_string())?;
    watchers.insert(id, watcher);
    Ok(())
}

#[tauri::command]
pub fn arreter_surveillance_document(
    state: State<'_, SurveillanceDocuments>,
    document_id: String,
) -> Result<(), String> {
    let id = uuid_document(&document_id)?;
    let mut watchers = state.watchers.lock().map_err(|err| err.to_string())?;
    watchers.remove(&id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn dossier_temp(nom: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "legalos-cache-{}-{}-{}",
            nom,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).expect("temp");
        base
    }

    const UUID_OK: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    #[test]
    fn uuid_invalide_refuse() {
        assert!(uuid_document("pas-un-uuid").is_err());
        assert!(uuid_document("../aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee").is_err());
        assert!(uuid_document(UUID_OK).is_ok());
    }

    #[test]
    fn chemin_point_point_refuse() {
        assert!(nom_fichier_cache("../secret.txt").is_err());
        assert!(nom_fichier_cache("..\\secret.txt").is_err());
    }

    #[test]
    fn chemin_absolu_refuse() {
        let absolu = if cfg!(windows) {
            "C:\\Windows\\secret.txt"
        } else {
            "/tmp/secret.txt"
        };
        assert!(nom_fichier_cache(absolu).is_err());
    }

    #[test]
    fn ecriture_reste_sous_le_cache() {
        let racine = racine_cache_documents(&dossier_temp("sous"));
        let chemin = chemin_document_calcule(&racine, UUID_OK, "note.txt").expect("chemin");
        fs::write(&chemin, b"ok").expect("write");
        let canon = verifier_sous_cache(&racine, &chemin).expect("sous cache");
        let racine_canon = racine.canonicalize().expect("racine");
        assert!(canon.starts_with(&racine_canon));
    }

    #[test]
    fn lien_symbolique_hors_cache_refuse() {
        let base = dossier_temp("symlink");
        let racine = racine_cache_documents(&base);
        fs::create_dir_all(&racine).expect("racine");
        let hors = base.join("hors");
        fs::create_dir_all(&hors).expect("hors");
        fs::write(hors.join("fuite.txt"), b"x").expect("fuite");
        let lien = racine.join(UUID_OK);
        #[cfg(windows)]
        let cree = std::os::windows::fs::symlink_dir(&hors, &lien);
        #[cfg(not(windows))]
        let cree = std::os::unix::fs::symlink(&hors, &lien);
        cree.expect("création du lien symbolique");
        let err = verifier_sous_cache(&racine, &lien).expect_err("doit refuser");
        assert!(
            err.contains("hors") || err.contains("symbolique"),
            "message: {err}"
        );
    }

    #[test]
    fn url_autre_origine_refusee() {
        url_origine_autorisee("http://127.0.0.1:3900/legalos/x", "http://127.0.0.1:3900")
            .expect("même origine");
        let err = url_origine_autorisee("https://evil.example/x", "http://127.0.0.1:3900")
            .expect_err("autre origine");
        assert!(err.contains("origine"), "message: {err}");
    }

    #[test]
    fn entete_hors_liste_refuse() {
        assert!(entete_autorise("Content-Type"));
        assert!(entete_autorise("Content-MD5"));
        assert!(entete_autorise("x-amz-meta-essai"));
        assert!(!entete_autorise("Authorization"));
        let mut entetes = HashMap::new();
        entetes.insert("Authorization".into(), "Bearer x".into());
        assert!(verifier_entetes(&entetes).is_err());
    }

    /// Faux serveur HTTP : répond `reponse` à la première requête, puis signale qu'il l'a reçue.
    fn serveur_unique(reponse: String) -> (String, std::sync::mpsc::Receiver<()>) {
        use std::io::{Read, Write};
        let ecoute = std::net::TcpListener::bind("127.0.0.1:0").expect("écoute");
        let origine = format!("http://{}", ecoute.local_addr().expect("adresse"));
        let (emetteur, recepteur) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let Ok((mut flux, _)) = ecoute.accept() else {
                return;
            };
            let mut tampon = [0u8; 4096];
            let _ = flux.read(&mut tampon);
            let _ = flux.write_all(reponse.as_bytes());
            let _ = emetteur.send(());
        });
        (origine, recepteur)
    }

    #[tokio::test]
    async fn le_client_du_stockage_ne_suit_aucune_redirection() {
        let ok = "HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
        for methode in [reqwest::Method::GET, reqwest::Method::PUT] {
            let (ailleurs, recu_ailleurs) = serveur_unique(ok.to_owned());
            let (stockage, _) = serveur_unique(format!(
                "HTTP/1.1 307 Temporary Redirect\r\nlocation: {ailleurs}/vol\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            ));
            let reponse = client_stockage()
                .expect("client")
                .request(methode.clone(), format!("{stockage}/objet"))
                .body(b"contenu fictif".to_vec())
                .send()
                .await
                .expect("réponse");
            assert_eq!(reponse.status().as_u16(), 307, "{methode}");
            assert!(
                recu_ailleurs
                    .recv_timeout(std::time::Duration::from_millis(500))
                    .is_err(),
                "{methode} : une autre origine a reçu la requête"
            );
        }
    }
}
