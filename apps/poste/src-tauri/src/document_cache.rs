//! Cache local des documents + surveillance filesystem (`notify`).
//! Aucun éditeur codé en dur : l'ouverture passe par `tauri-plugin-opener`, appelé d'ici et jamais par la page.
//! Les commandes prennent un UUID de document, jamais un chemin fourni par l'interface.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::depot_stockage;
use crate::jeton::client_instance;
use crate::lieux::{ecrire_provisoire, LieuxPoste};
use crate::references::{self, DocumentNonRenvoye, DocumentRecu, FichierAnnexe, Reference};
use crate::session::hors_effacement;

const CACHE_SUSPENDU: &str = "cache des documents suspendu : effacement des données de ce poste";

#[derive(Default)]
pub struct SurveillanceDocuments {
    watchers: Mutex<HashMap<String, RecommendedWatcher>>,
    /// Vrai pendant et après un effacement : plus aucune écriture dans le cache jusqu'à la prochaine session.
    suspendu: Mutex<bool>,
    /// Documents surveillés au moment de la suspension, à reprendre si les données reviennent en place.
    a_reprendre: Mutex<Vec<String>>,
}

impl SurveillanceDocuments {
    /// Garde d'une écriture dans le cache : une seule à la fois, aucune pendant un effacement.
    fn ecriture(&self) -> Result<MutexGuard<'_, bool>, String> {
        let garde = self.suspendu.lock().unwrap_or_else(PoisonError::into_inner);
        if *garde {
            return Err(CACHE_SUSPENDU.to_owned());
        }
        Ok(garde)
    }

    /// Attend l'écriture en cours, refuse les suivantes et lâche les fichiers. Les documents surveillés sont retenus.
    pub fn suspendre(&self) {
        *self.suspendu.lock().unwrap_or_else(PoisonError::into_inner) = true;
        let mut watchers = self.watchers.lock().unwrap_or_else(PoisonError::into_inner);
        self.a_reprendre()
            .extend(watchers.drain().map(|(id, _)| id));
    }

    /// Les données sont effacées : il n'y a plus de document à reprendre.
    pub fn oublier_documents(&self) {
        self.a_reprendre().clear();
    }

    /// Lève la suspension et rend les documents à surveiller de nouveau. `None` si rien n'était suspendu.
    fn lever_suspension(&self) -> Option<Vec<String>> {
        let mut suspendu = self.suspendu.lock().unwrap_or_else(PoisonError::into_inner);
        if !std::mem::take(&mut *suspendu) {
            return None;
        }
        Some(std::mem::take(&mut *self.a_reprendre()))
    }

    fn a_reprendre(&self) -> MutexGuard<'_, Vec<String>> {
        self.a_reprendre
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

/// Rouvre le cache suspendu par un effacement refusé : les écritures sont de nouveau admises et les documents surveillés.
/// Sans suspension, ne fait rien.
pub fn rouvrir_cache(app: &AppHandle) -> Result<(), String> {
    const MESSAGE: &str = "Rouvrez vos documents depuis LEGAL OS : leurs prochains enregistrements ne seraient pas envoyés.";
    match app.state::<SurveillanceDocuments>().lever_suspension() {
        None => Ok(()),
        Some(documents) => reprendre_surveillances(app, &documents).map_err(|_| MESSAGE.to_owned()),
    }
}

/// Repose les surveillances et signale les documents enregistrés entre-temps.
fn reprendre_surveillances(app: &AppHandle, documents: &[String]) -> Result<(), String> {
    let state = app.state::<SurveillanceDocuments>();
    let lieux = LieuxPoste::depuis_app(app)?;
    let mut echec = Ok(());
    for id in documents {
        if let Err(err) = surveiller(app, state.inner(), id) {
            echec = Err(err);
        }
    }
    for document in references::non_renvoyes(&lieux)? {
        if !documents.contains(&document.document_id) {
            continue;
        }
        if let Some(chemin) = references::fichier_courant(&lieux, &document.document_id)? {
            signaler_modification(app, &document.document_id, &chemin);
        }
    }
    echec
}

fn signaler_modification(app: &AppHandle, document_id: &str, chemin: &Path) {
    let _ = app.emit(
        "document-cache-modifie",
        CacheModifie {
            document_id: document_id.to_owned(),
            chemin: chemin.to_string_lossy().into_owned(),
        },
    );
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

pub(crate) fn fichier_existant_du_document(
    lieux: &LieuxPoste,
    document_id: &str,
) -> Result<PathBuf, String> {
    let racine = lieux.cache_documents();
    verifier_sous_cache(&racine, &racine.join(uuid_document(document_id)?))?;
    let chemin = references::fichier_courant(lieux, document_id)?
        .ok_or_else(|| "document absent du cache".to_owned())?;
    verifier_sous_cache(&racine, &chemin)
}

/// D'où viennent les octets à ranger dans le cache.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Provenance {
    /// Fichier importé ou produit sur ce poste, pas encore scellé.
    Poste,
    /// Version lue sur l'instance.
    Instance,
}

/// Range un document dans le cache et tient sa référence. Une modification pas encore renvoyée n'est jamais
/// remplacée : un téléchargement rend alors le chemin de la copie locale, une écriture du poste est refusée.
pub fn ranger_document(
    lieux: &LieuxPoste,
    state: &SurveillanceDocuments,
    document_id: &str,
    nom_fichier: &str,
    octets: &[u8],
    provenance: Provenance,
) -> Result<PathBuf, String> {
    let _garde = state.ecriture()?;
    ranger(
        lieux,
        &uuid_document(document_id)?,
        nom_fichier,
        octets,
        provenance,
        || {},
    )
}

/// `avant_remplacement` s'exécute entre l'examen des fichiers et leur remplacement : les tests y enregistrent.
fn ranger(
    lieux: &LieuxPoste,
    id: &str,
    nom_fichier: &str,
    octets: &[u8],
    provenance: Provenance,
    avant_remplacement: impl FnOnce(),
) -> Result<PathBuf, String> {
    let racine = lieux.cache_documents();
    let chemin = chemin_document_calcule(&racine, id, nom_fichier)?;
    let connue = references::lire(lieux, id);
    let nom_voulu = references::nom(&chemin);
    let examen = references::examiner(lieux, id, &nom_voulu)?;
    if let Some(local) = examen.a_garder {
        return garder_copie_locale(lieux, id, &local, provenance);
    }

    let empreinte = references::empreinte(octets);
    // Avant le fichier : si l'application s'arrête entre les deux, l'ancien et le nouveau contenu restent reconnus.
    // L'ancien nom reste le courant jusqu'au remplacement.
    let mut attendue = connue.clone().unwrap_or_else(|| Reference {
        nom: nom_voulu,
        ..Reference::default()
    });
    attendue
        .posees
        .extend(examen.juges.iter().map(|(_, jugee)| jugee.clone()));
    attendue.posees.push(empreinte.clone());
    references::ecrire(lieux, id, attendue.clone())?;

    if let Some(local) = remplacer(
        lieux,
        id,
        &attendue,
        &chemin,
        octets,
        &empreinte,
        avant_remplacement,
    )? {
        return garder_copie_locale(lieux, id, &local, provenance);
    }
    let chemin = verifier_sous_cache(&racine, &chemin)?;

    let mut reference = Reference {
        nom: references::nom(&chemin),
        ..Reference::default()
    };
    // Le document a changé de nom : un ancien fichier encore ouvert ou réenregistré garde sa référence, les autres
    // partent.
    for (ancien, jugee) in examen.juges {
        let meme_fichier = ancien.canonicalize().is_ok_and(|c| c == chemin);
        if !meme_fichier && !retirer_si_intact(&ancien, &jugee) {
            let nom = references::nom(&ancien);
            let numero = connue
                .as_ref()
                .and_then(|r| r.scellee(&nom))
                .and_then(|s| s.numero);
            reference.sceller(&nom, jugee, numero);
        }
    }
    match provenance {
        Provenance::Poste => reference.posees.push(empreinte),
        Provenance::Instance => {
            let numero = references::numero_connu(lieux, id, &empreinte);
            let nom = reference.nom.clone();
            reference.sceller(&nom, empreinte, numero);
        }
    }
    references::ecrire(lieux, id, reference)?;
    fichier_existant_du_document(lieux, id)
}

fn garder_copie_locale(
    lieux: &LieuxPoste,
    id: &str,
    local: &Path,
    provenance: Provenance,
) -> Result<PathBuf, String> {
    if provenance == Provenance::Poste {
        return Err("document modifié sur ce poste et pas encore renvoyé".to_owned());
    }
    let local = verifier_sous_cache(&lieux.cache_documents(), local)?;
    let mut reference = references::lire(lieux, id).unwrap_or_default();
    reference.nom = references::nom(&local);
    references::ecrire(lieux, id, reference)?;
    Ok(local)
}

/// Pose le nouveau contenu à `chemin`. Les fichiers du document sont relus juste avant : si l'un a été enregistré
/// depuis son examen, rien n'est remplacé et son chemin est rendu.
fn remplacer(
    lieux: &LieuxPoste,
    id: &str,
    attendue: &Reference,
    chemin: &Path,
    octets: &[u8],
    empreinte: &str,
    avant_remplacement: impl FnOnce(),
) -> Result<Option<PathBuf>, String> {
    let provisoire = lieux.references().join(format!("{id}.part"));
    let deja_la = chemin.exists() && references::empreinte_fichier(chemin)? == empreinte;
    if !deja_la {
        ecrire_provisoire(&provisoire, octets)?;
    }
    avant_remplacement();
    let resultat = references::enregistre_depuis(lieux, id, attendue).and_then(|local| {
        if local.is_none() && !deja_la {
            ecarter_annexe(attendue, chemin)?;
            std::fs::rename(&provisoire, chemin).map_err(|err| err.to_string())?;
        }
        Ok(local)
    });
    if !deja_la {
        let _ = std::fs::remove_file(&provisoire);
    }
    resultat
}

/// Un fichier annexe porte déjà le nouveau nom du document : il est gardé sous un nom voisin, jamais écrasé.
fn ecarter_annexe(attendue: &Reference, chemin: &Path) -> Result<(), String> {
    const ESSAIS: u32 = 1_000;
    if !chemin.exists()
        || attendue.connait(&references::nom(chemin))
        || attendue
            .posees
            .contains(&references::empreinte_fichier(chemin)?)
    {
        return Ok(());
    }
    let radical = chemin.file_stem().unwrap_or_default().to_string_lossy();
    let extension = chemin
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    let libre = (1..=ESSAIS)
        .map(|n| chemin.with_file_name(format!("{radical} (fichier annexe {n}){extension}")))
        .find(|voisin| !voisin.exists())
        .ok_or_else(|| "aucun nom libre pour le fichier annexe".to_owned())?;
    std::fs::rename(chemin, libre).map_err(|err| err.to_string())
}

/// Supprime un ancien fichier du document s'il a encore le contenu examiné. Faux s'il reste sur le disque.
fn retirer_si_intact(ancien: &Path, jugee: &str) -> bool {
    references::empreinte_fichier(ancien).is_ok_and(|actuelle| actuelle == jugee)
        && std::fs::remove_file(ancien).is_ok()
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

/// Origine du stockage annoncée par l'instance connectée.
pub(crate) async fn origine_stockage_connectee(app: &AppHandle) -> Result<String, String> {
    let etat = app.state::<OrigineStockage>();
    if let Some(origine) = etat.stockage() {
        return Ok(origine);
    }
    let instance = etat
        .instance()
        .ok_or_else(|| "instance non connectée".to_owned())?;
    let origine = demander_origine_stockage(&instance).await?;
    etat.fixer_stockage(origine.clone());
    Ok(origine)
}

/// Les documents partent vers l'origine rendue ici : aucune redirection n'est suivie, seule l'instance peut la dire.
async fn demander_origine_stockage(instance: &str) -> Result<String, String> {
    let url = format!("{instance}/health");
    let reponse = client_instance()
        .map_err(|err| format!("santé instance : {err}"))?
        .get(&url)
        .send()
        .await
        .map_err(|err| format!("santé instance : {err}"))?;
    if !reponse.status().is_success() {
        return Err(format!("santé instance HTTP {}", reponse.status()));
    }
    let corps: serde_json::Value = reponse
        .json()
        .await
        .map_err(|err| format!("santé instance : {err}"))?;
    corps
        .get("stockage_origine")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "origine du stockage absente".to_owned())
}

pub fn ecrire_cache_document_interne(
    app: &AppHandle,
    state: &SurveillanceDocuments,
    document_id: String,
    nom_fichier: String,
    octets: &[u8],
) -> Result<String, String> {
    let lieux = LieuxPoste::depuis_app(app)?;
    let chemin = ranger_document(
        &lieux,
        state,
        &document_id,
        &nom_fichier,
        octets,
        Provenance::Poste,
    )?;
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
/// Rend le chemin du fichier à ouvrir : la copie locale si elle porte une modification pas encore renvoyée.
#[tauri::command]
pub async fn telecharger_vers_cache(
    app: AppHandle,
    document_id: String,
    nom_fichier: String,
    url: String,
) -> Result<String, String> {
    uuid_document(&document_id)?;
    nom_fichier_cache(&nom_fichier)?;
    let origine = origine_stockage_connectee(&app).await?;
    url_origine_autorisee(&url, &origine)?;
    let octets = depot_stockage::telecharger(&url).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let chemin = ranger_document(
            &LieuxPoste::depuis_app(&app)?,
            app.state::<SurveillanceDocuments>().inner(),
            &document_id,
            &nom_fichier,
            &octets,
            Provenance::Instance,
        )?;
        Ok(chemin.to_string_lossy().into_owned())
    })
    .await
    .map_err(|err| err.to_string())?
}

/// À appeler après chaque scellement réussi : l'instance a ce contenu.
#[tauri::command]
pub async fn marquer_document_scelle(
    app: AppHandle,
    document_id: String,
    empreinte: String,
    numero: Option<i64>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<SurveillanceDocuments>();
        let _garde = state.ecriture()?;
        let lieux = LieuxPoste::depuis_app(&app)?;
        references::marquer_scelle(&lieux, &document_id, &empreinte, numero)
    })
    .await
    .map_err(|err| err.to_string())?
}

/// À appeler entre la préparation d'une version et le dépôt de son contenu.
#[tauri::command]
pub async fn noter_envoi_document(
    app: AppHandle,
    document_id: String,
    empreinte: String,
    numero: i64,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<SurveillanceDocuments>();
        let _garde = state.ecriture()?;
        let lieux = LieuxPoste::depuis_app(&app)?;
        references::noter_envoi(&lieux, &document_id, &empreinte, numero)
    })
    .await
    .map_err(|err| err.to_string())?
}

/// Documents du cache dont l'instance n'a pas le contenu, pour les renvoyer. `document_id` limite la lecture à un
/// document : un enregistrement dans l'éditeur ne fait pas relire tout le cache.
#[tauri::command]
pub async fn documents_non_renvoyes(
    app: AppHandle,
    document_id: Option<String>,
) -> Result<Vec<DocumentNonRenvoye>, String> {
    hors_effacement(move || {
        let lieux = LieuxPoste::depuis_app(&app)?;
        match document_id {
            Some(id) => {
                references::non_renvoye(&lieux, &id).map(|trouve| trouve.into_iter().collect())
            }
            None => references::non_renvoyes(&lieux),
        }
    })
    .await
    .map_err(|_| "lecture du cache interrompue".to_owned())?
}

/// Fichiers mis par l'utilisateur à côté des documents du cache. `compter_non_envoyees` ne les compte pas, mais
/// l'effacement les emporte : à annoncer avant.
#[tauri::command]
pub async fn fichiers_annexes(app: AppHandle) -> Result<Vec<FichierAnnexe>, String> {
    hors_effacement(move || references::annexes(&LieuxPoste::depuis_app(&app)?))
        .await
        .map_err(|_| "lecture du cache interrompue".to_owned())?
}

#[tauri::command]
pub async fn documents_recus(app: AppHandle) -> Result<Vec<DocumentRecu>, String> {
    hors_effacement(move || {
        let state = app.state::<SurveillanceDocuments>();
        let _garde = state.ecriture()?;
        references::recus(&LieuxPoste::depuis_app(&app)?)
    })
    .await
    .map_err(|_| "lecture du cache interrompue".to_owned())?
}

/// Le dossier du document n'est plus ouvert à l'utilisateur : voir `references::retirer`.
#[tauri::command]
pub async fn retirer_document_cache(
    app: AppHandle,
    document_id: String,
) -> Result<Option<String>, String> {
    hors_effacement(move || {
        let state = app.state::<SurveillanceDocuments>();
        let _garde = state.ecriture()?;
        let nom = references::retirer(&LieuxPoste::depuis_app(&app)?, &document_id)?;
        state
            .watchers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&uuid_document(&document_id)?);
        Ok(nom)
    })
    .await
    .map_err(|_| "retrait du cache interrompu".to_owned())?
}

#[tauri::command]
pub fn chemin_cache_document(
    app: AppHandle,
    document_id: String,
) -> Result<Option<String>, String> {
    let id = uuid_document(&document_id)?;
    match fichier_existant_du_document(&LieuxPoste::depuis_app(&app)?, &id) {
        Ok(chemin) => Ok(Some(chemin.to_string_lossy().into_owned())),
        Err(_) => Ok(None),
    }
}

/// Extensions que Windows ou macOS exécute, installe ou monte à l'ouverture.
const EXTENSIONS_LANCEES: &[&str] = &[
    "action",
    "app",
    "appinstaller",
    "application",
    "appref-ms",
    "appx",
    "appxbundle",
    "bat",
    "chm",
    "cmd",
    "com",
    "command",
    "cpl",
    "diagcab",
    "dmg",
    "exe",
    "gadget",
    "hta",
    "img",
    "inf",
    "inetloc",
    "iso",
    "jar",
    "jnlp",
    "js",
    "jse",
    "library-ms",
    "lnk",
    "mpkg",
    "msc",
    "msi",
    "msix",
    "msixbundle",
    "msp",
    "mst",
    "pif",
    "pkg",
    "ps1",
    "psd1",
    "psm1",
    "py",
    "pyw",
    "rdp",
    "reg",
    "scf",
    "scpt",
    "scr",
    "sct",
    "search-ms",
    "settingcontent-ms",
    "sh",
    "terminal",
    "tool",
    "url",
    "vb",
    "vbe",
    "vbs",
    "vhd",
    "vhdx",
    "webloc",
    "workflow",
    "wsc",
    "wsf",
    "wsh",
    "xll",
];

/// Windows ignore les points et les espaces en fin de nom : « a.exe. » ouvre « a.exe ». Il lit aussi un deux-points
/// comme le début d'un flux du fichier : « a.exe::$DATA » est « a.exe ».
fn peut_lancer_un_programme(nom: &str) -> bool {
    let nom = if cfg!(windows) {
        nom.split(':').next().unwrap_or(nom)
    } else {
        nom
    };
    nom.trim_end_matches(['.', ' '])
        .rsplit_once('.')
        .is_some_and(|(_, ext)| EXTENSIONS_LANCEES.contains(&ext.to_ascii_lowercase().as_str()))
}

/// `canonicalize` rend la forme longue de Windows, que tous les programmes ne savent pas lire.
fn chemin_pour_programme(chemin: &Path) -> String {
    let texte = chemin.to_string_lossy();
    match texte.strip_prefix(r"\\?\") {
        Some(court) if !court.starts_with("UNC\\") => court.to_owned(),
        _ => texte.into_owned(),
    }
}

/// Ouvre un document du cache avec le programme par défaut du système. Rejette avec `type_refuse` ou
/// `ouverture_impossible`. `lancer` faux : tout est vérifié, rien n'est lancé.
#[tauri::command]
pub async fn ouvrir_document_cache(
    app: AppHandle,
    document_id: String,
    lancer: bool,
) -> Result<(), &'static str> {
    use tauri_plugin_opener::OpenerExt;
    const IMPOSSIBLE: &str = "ouverture_impossible";
    let lieux = LieuxPoste::depuis_app(&app).map_err(|_| IMPOSSIBLE)?;
    let chemin = fichier_existant_du_document(&lieux, &document_id).map_err(|_| IMPOSSIBLE)?;
    if peut_lancer_un_programme(&references::nom(&chemin)) {
        return Err("type_refuse");
    }
    if !lancer {
        return Ok(());
    }
    app.opener()
        .open_path(chemin_pour_programme(&chemin), None::<&str>)
        .map_err(|_| IMPOSSIBLE)
}

#[tauri::command]
pub fn lire_octets_cache(app: AppHandle, document_id: String) -> Result<Vec<u8>, String> {
    let chemin = fichier_existant_du_document(&LieuxPoste::depuis_app(&app)?, &document_id)?;
    std::fs::read(&chemin).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn ecrire_octets_cache(
    app: AppHandle,
    state: State<'_, SurveillanceDocuments>,
    document_id: String,
    octets: Vec<u8>,
) -> Result<(), String> {
    let _garde = state.ecriture()?;
    let chemin = fichier_existant_du_document(&LieuxPoste::depuis_app(&app)?, &document_id)?;
    std::fs::write(&chemin, octets).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn surveiller_cache_document(
    app: AppHandle,
    state: State<'_, SurveillanceDocuments>,
    document_id: String,
) -> Result<(), String> {
    surveiller(&app, state.inner(), &document_id)
}

/// Fichier du document visé par un événement ; `cible` si le système ne dit pas lequel.
fn fichier_touche<'a>(
    touches: &'a [PathBuf],
    noms: &[String],
    cible: &'a Path,
) -> Option<&'a Path> {
    if touches.is_empty() {
        return Some(cible);
    }
    touches
        .iter()
        .find(|t| {
            let nom = references::nom(t);
            noms.iter().any(|connu| references::meme_nom(connu, &nom))
        })
        .map(PathBuf::as_path)
}

fn surveiller(
    app: &AppHandle,
    state: &SurveillanceDocuments,
    document_id: &str,
) -> Result<(), String> {
    let _garde = state.ecriture()?;
    let id = uuid_document(document_id)?;
    let lieux = LieuxPoste::depuis_app(app)?;
    let path = fichier_existant_du_document(&lieux, &id)?;
    // Un ancien nom du document peut rester ouvert dans un éditeur : ses enregistrements comptent aussi.
    let noms =
        references::lire(&lieux, &id).map_or_else(|| vec![references::nom(&path)], |r| r.noms());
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
            if let Some(touche) = fichier_touche(&event.paths, &noms, &cible) {
                signaler_modification(&app_emit, &doc_id, touche);
            }
        },
        notify::Config::default(),
    )
    .map_err(|err| err.to_string())?;

    watcher
        .watch(&parent, RecursiveMode::NonRecursive)
        .map_err(|err| err.to_string())?;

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
    use crate::jeton::essais::Instance;
    use crate::lieux::essais::{ecrire, Dossier};
    use crate::non_envoyees::essais::{base_aux_tables, base_du_sdk};
    use crate::references::{empreinte, non_renvoye, non_renvoyes, recus, retirer};
    use powersync::schema::{Column, Table};
    use std::fs;

    const UUID_OK: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    #[test]
    fn uuid_invalide_refuse() {
        assert!(uuid_document("pas-un-uuid").is_err());
        assert!(uuid_document("../aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee").is_err());
        assert!(uuid_document(UUID_OK).is_ok());
    }

    #[test]
    fn un_fichier_qui_lancerait_un_programme_n_est_pas_ouvert() {
        for nom in [
            "facture.pdf.exe",
            "piece.EXE",
            "piece.exe.",
            "piece.exe ",
            "piece.lnk",
            "piece.js",
            "piece.command",
        ] {
            assert!(peut_lancer_un_programme(nom), "{nom}");
        }
        for nom in [
            "conclusions.docx",
            "piece.pdf",
            "exe",
            "note.exe.txt",
            "sans extension",
        ] {
            assert!(!peut_lancer_un_programme(nom), "{nom}");
        }
        assert_eq!(peut_lancer_un_programme("a.exe::$DATA"), cfg!(windows));
    }

    #[test]
    fn le_programme_recoit_un_chemin_ordinaire() {
        let rendu = |chemin: &str| chemin_pour_programme(Path::new(chemin));
        assert_eq!(rendu(r"\\?\C:\cache\a.docx"), r"C:\cache\a.docx");
        assert_eq!(rendu(r"\\?\UNC\serveur\a.docx"), r"\\?\UNC\serveur\a.docx");
        assert_eq!(rendu("/cache/a.docx"), "/cache/a.docx");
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
        let dossier = Dossier::nouveau();
        let racine = dossier.lieux("").cache_documents();
        let chemin = chemin_document_calcule(&racine, UUID_OK, "note.txt").expect("chemin");
        fs::write(&chemin, b"ok").expect("write");
        let canon = verifier_sous_cache(&racine, &chemin).expect("sous cache");
        let racine_canon = racine.canonicalize().expect("racine");
        assert!(canon.starts_with(&racine_canon));
    }

    #[test]
    fn lien_symbolique_hors_cache_refuse() {
        let dossier = Dossier::nouveau();
        let racine = dossier.lieux("").cache_documents();
        fs::create_dir_all(&racine).expect("racine");
        let hors = dossier.0.join("hors");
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

    fn contenu(chemin: &Path) -> Vec<u8> {
        fs::read(chemin).expect("lecture")
    }

    fn ranger(lieux: &LieuxPoste, octets: &[u8], provenance: Provenance) -> PathBuf {
        let etat = SurveillanceDocuments::default();
        ranger_document(lieux, &etat, UUID_OK, "note.docx", octets, provenance).expect("rangement")
    }

    fn nombre_non_renvoyes(lieux: &LieuxPoste) -> usize {
        non_renvoyes(lieux).expect("comptage").len()
    }

    /// L'origine annoncée dit où partent les documents : une redirection ne la donne pas.
    #[tokio::test]
    async fn l_origine_du_stockage_ne_vient_que_de_l_instance() {
        let corps = r#"{"stockage_origine":"https://stockage.example"}"#;
        let ailleurs = Instance::repondant("200 OK", "", corps);
        let entete = format!("location: {}/health\r\n", ailleurs.adresse);
        let instance = Instance::repondant("307 Temporary Redirect", &entete, "");
        assert!(demander_origine_stockage(&instance.adresse).await.is_err());
        assert!(ailleurs.recues().is_empty());
        assert_eq!(
            demander_origine_stockage(&ailleurs.adresse).await,
            Ok("https://stockage.example".to_owned())
        );
    }

    #[test]
    fn un_seul_document_se_juge_comme_dans_la_liste() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        assert_eq!(non_renvoye(&lieux, UUID_OK), Ok(None), "absent du cache");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        assert_eq!(non_renvoye(&lieux, UUID_OK), Ok(None));
        ecrire(&chemin, b"v1 et ma modification");
        let trouve = non_renvoye(&lieux, UUID_OK).expect("lecture");
        assert!(trouve.is_some());
        assert_eq!(
            trouve.into_iter().collect::<Vec<_>>(),
            non_renvoyes(&lieux).expect("liste")
        );
        assert!(non_renvoye(&lieux, "pas-un-uuid").is_err());
    }

    #[test]
    fn un_document_telecharge_est_a_jour_et_se_remplace() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        assert_eq!(ranger(&lieux, b"v2", Provenance::Instance), chemin);
        assert_eq!(contenu(&chemin), b"v2");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        assert!(!dossier.lieux("b").donnees_presentes(), "autre poste");
        assert!(!dossier.lieux("").donnees_presentes(), "poste commun");
    }

    #[test]
    fn une_modification_non_renvoyee_n_est_jamais_ecrasee() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        // Enregistrement fait application fermée : aucun événement, seul le fichier a changé.
        ecrire(&chemin, b"v1 et ma modification");
        assert_eq!(nombre_non_renvoyes(&lieux), 1);
        assert_eq!(ranger(&lieux, b"v2", Provenance::Instance), chemin);
        assert_eq!(contenu(&chemin), b"v1 et ma modification");
        let refus = ranger_document(
            &lieux,
            &SurveillanceDocuments::default(),
            UUID_OK,
            "note.docx",
            b"autre",
            Provenance::Poste,
        );
        assert!(refus.is_err());
        assert_eq!(contenu(&chemin), b"v1 et ma modification");
    }

    #[test]
    fn un_document_scelle_redevient_remplacable_puis_modifiable() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        ecrire(&chemin, b"v2");
        references::marquer_scelle(&lieux, UUID_OK, &empreinte(b"v2"), Some(2)).expect("marque");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        ecrire(&chemin, b"v3 locale");
        let attente = non_renvoyes(&lieux).expect("comptage");
        assert_eq!(attente.len(), 1);
        assert_eq!(attente[0].nom, "note.docx");
        assert_eq!(attente[0].base_numero, Some(2));
        assert!(references::marquer_scelle(&lieux, UUID_OK, "pas-une-empreinte", None).is_err());
    }

    #[test]
    fn enregistrer_pendant_le_scellement_reste_a_renvoyer() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        ecrire(&chemin, b"v3");
        references::marquer_scelle(&lieux, UUID_OK, &empreinte(b"v2"), Some(2)).expect("marque");
        assert_eq!(nombre_non_renvoyes(&lieux), 1);
    }

    /// Réponse au scellement de la v1 reçue après l'envoi de la v2 : la base du prochain envoi reste la v2.
    #[test]
    fn une_reponse_tardive_ne_ramene_pas_a_une_version_anterieure() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Poste);
        ecrire(&chemin, b"v2");
        references::marquer_scelle(&lieux, UUID_OK, &empreinte(b"v2"), Some(2)).expect("v2");
        references::marquer_scelle(&lieux, UUID_OK, &empreinte(b"v1"), Some(1)).expect("tardive");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        ecrire(&chemin, b"v3");
        let attente = non_renvoyes(&lieux).expect("comptage");
        assert_eq!(attente[0].base_numero, Some(2));
    }

    /// Document produit ici, dont l'instance a scellé le contenu d'origine, puis modifié : la modification part en v2.
    #[test]
    fn un_import_modifie_avant_la_reponse_reste_a_renvoyer_depuis_la_v1() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"import", Provenance::Poste);
        ecrire(&chemin, b"import et ma modification");
        references::marquer_scelle(&lieux, UUID_OK, &empreinte(b"import"), Some(1)).expect("v1");
        let attente = non_renvoyes(&lieux).expect("comptage");
        assert_eq!(attente.len(), 1);
        assert_eq!(attente[0].base_numero, Some(1));
        assert_eq!(contenu(&chemin), b"import et ma modification");
    }

    #[test]
    fn une_version_preparee_est_retenue_jusqu_au_scellement() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let v2 = empreinte(b"v2");
        assert!(references::noter_envoi(&lieux, UUID_OK, &v2, 2).is_err());
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        references::marquer_scelle(&lieux, UUID_OK, &empreinte(b"v1"), Some(1)).expect("v1");
        ecrire(&chemin, b"v2");
        let envoi = || non_renvoyes(&lieux).expect("comptage")[0].envoi.clone();
        assert_eq!(envoi(), None);
        references::noter_envoi(&lieux, UUID_OK, &v2, 2).expect("préparation");
        ecrire(&chemin, b"v3");
        let prepare = envoi().expect("version préparée");
        assert_eq!(
            (prepare.numero, prepare.empreinte.as_str()),
            (2, v2.as_str())
        );
        references::marquer_scelle(&lieux, UUID_OK, &v2, Some(2)).expect("v2");
        assert_eq!(envoi(), None);
    }

    /// Interface actuelle : elle ne marque pas le scellement, la base synchronisée le prouve.
    #[tokio::test]
    async fn une_version_connue_de_la_base_vaut_renvoi() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let (v1, v2) = (empreinte(b"v1"), empreinte(b"v2"));
        let base = base_du_sdk(&lieux.base(), &[(UUID_OK, 1, &v1)]);
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        ecrire(&chemin, b"v2");
        assert_eq!(nombre_non_renvoyes(&lieux), 1);
        drop(base);
        drop(base_du_sdk(&lieux.base(), &[(UUID_OK, 2, &v2)]));
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        ranger(&lieux, b"v3 d'un confrere", Provenance::Instance);
        assert_eq!(contenu(&chemin), b"v3 d'un confrere");
    }

    #[tokio::test]
    async fn revenir_a_une_version_anterieure_est_une_modification() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let (v1, v2) = (empreinte(b"v1"), empreinte(b"v2"));
        drop(base_du_sdk(
            &lieux.base(),
            &[(UUID_OK, 1, &v1), (UUID_OK, 2, &v2)],
        ));
        let chemin = ranger(&lieux, b"v2", Provenance::Instance);
        ecrire(&chemin, b"v1");
        assert_eq!(nombre_non_renvoyes(&lieux), 1);
        ranger(&lieux, b"v2", Provenance::Instance);
        assert_eq!(contenu(&chemin), b"v1");
    }

    #[test]
    fn un_document_du_poste_compte_jusqu_a_son_scellement() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"import", Provenance::Poste);
        assert_eq!(nombre_non_renvoyes(&lieux), 1);
        references::marquer_scelle(&lieux, UUID_OK, &empreinte(b"import"), Some(1))
            .expect("marque");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        // Sans marque, l'ouverture par l'interface actuelle remplace bien un import intact.
        let lieux = dossier.lieux("autre");
        let intact = ranger(&lieux, b"import", Provenance::Poste);
        assert_ne!(intact, chemin);
        ranger(&lieux, b"v2", Provenance::Instance);
        assert_eq!(contenu(&intact), b"v2");
    }

    #[test]
    fn un_document_renomme_ne_garde_qu_un_fichier() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let etat = SurveillanceDocuments::default();
        let ancien = ranger(&lieux, b"v1", Provenance::Instance);
        let nouveau = ranger_document(
            &lieux,
            &etat,
            UUID_OK,
            "Note.docx",
            b"v2",
            Provenance::Instance,
        )
        .expect("casse du nom");
        assert_eq!(contenu(&nouveau), b"v2", "la casse seule ne supprime rien");
        let renomme = ranger_document(
            &lieux,
            &etat,
            UUID_OK,
            "autre.docx",
            b"v2",
            Provenance::Instance,
        )
        .expect("renommage");
        assert!(!ancien.exists());
        assert_eq!(contenu(&renomme), b"v2");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        assert_eq!(fichier_existant_du_document(&lieux, UUID_OK), Ok(renomme));
    }

    fn recu(dossier: Option<&str>) -> DocumentRecu {
        DocumentRecu {
            document_id: UUID_OK.to_owned(),
            nom: "note.docx".to_owned(),
            dossier_id: dossier.map(str::to_owned),
        }
    }

    /// Le dossier se demande quand le document n'est plus dans la base : il est noté tant qu'il y est.
    #[tokio::test]
    async fn le_dossier_d_un_document_du_cache_survit_a_sa_sortie_de_la_base() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        // Cache rempli avant l'arrivée de la ligne, ou par une version qui ne notait pas le dossier.
        ranger(&lieux, b"v1", Provenance::Instance);
        assert_eq!(recus(&lieux), Ok(vec![recu(None)]));
        let base = base_aux_tables(
            &lieux.base(),
            vec![Table::create(
                "documents",
                vec![Column::text("dossier_id")],
                |_| {},
            )],
        );
        let executer = |requete: &'static str, liens: Vec<&'static str>| {
            let base = &base;
            async move {
                let ecrivain = base.writer().await.expect("écriture");
                ecrivain
                    .execute(requete, rusqlite::params_from_iter(liens))
                    .expect(requete);
            }
        };
        let inserer = "INSERT INTO documents (id, dossier_id) VALUES (?1, ?2)";
        executer(inserer, vec![UUID_OK, "dossier-1"]).await;
        assert_eq!(recus(&lieux), Ok(vec![recu(Some("dossier-1"))]));
        executer("DELETE FROM documents", vec![]).await;
        assert_eq!(recus(&lieux), Ok(vec![recu(Some("dossier-1"))]));
        ranger(&lieux, b"v2", Provenance::Instance);
        assert_eq!(
            recus(&lieux),
            Ok(vec![recu(Some("dossier-1"))]),
            "une nouvelle version garde le dossier noté"
        );
    }

    #[test]
    fn un_document_ferme_quitte_le_cache_avec_ses_annexes_et_sa_reference() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Poste);
        assert_eq!(recus(&lieux), Ok(vec![]), "jamais reçu par l'instance");
        ranger(&lieux, b"v1", Provenance::Instance);
        assert_eq!(recus(&lieux), Ok(vec![recu(None)]));
        let repertoire = chemin.parent().expect("répertoire").to_path_buf();
        ecrire(&repertoire.join("export.pdf"), b"annexe");
        assert_eq!(
            retirer(&lieux, UUID_OK),
            Ok(None),
            "tout l'essentiel est sur l'instance"
        );
        assert!(!repertoire.exists());
        assert_eq!(recus(&lieux), Ok(vec![]));

        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        ecrire(&chemin, b"v1 et ma modification");
        assert_eq!(retirer(&lieux, UUID_OK), Ok(Some("note.docx".to_owned())));
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        assert!(!crate::lieux::contient_un_fichier(&lieux.references()));
        assert_eq!(retirer(&lieux, UUID_OK), Ok(None), "déjà parti");
        assert!(retirer(&lieux, "../ailleurs").is_err());
    }

    /// Un éditeur qui tient le fichier empêche sa suppression sous Windows : la référence reste, la passe suivante aboutit.
    #[cfg(windows)]
    #[test]
    fn un_document_tenu_par_un_programme_part_une_fois_libere() {
        use std::os::windows::fs::OpenOptionsExt;
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        ecrire(&chemin, b"v1 et ma modification");
        let tenu = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&chemin)
            .expect("ouverture");
        assert!(retirer(&lieux, UUID_OK).is_err());
        assert_eq!(recus(&lieux), Ok(vec![recu(None)]));
        drop(tenu);
        assert_eq!(retirer(&lieux, UUID_OK), Ok(Some("note.docx".to_owned())));
        assert!(!chemin.exists());
    }

    #[test]
    fn les_fichiers_de_travail_des_editeurs_ne_sont_pas_des_documents() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        for nom in ["~$note.docx", "~WRD0001.tmp", ".~lock.note.docx#", "a.asd"] {
            ecrire(&chemin.with_file_name(nom), b"x");
        }
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        assert_eq!(fichier_existant_du_document(&lieux, UUID_OK), Ok(chemin));
    }

    /// PDF exporté et sauvegarde de Word à côté du document : le document seul s'ouvre, se remplace et se renvoie.
    #[test]
    fn un_fichier_annexe_n_est_jamais_pris_pour_le_document() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        // « Annexe » passe avant « note » dans l'ordre des noms, les deux autres après ou autour.
        let annexes = ["Annexe.pdf", "Sauvegarde de note.wbk", "note.pdf"];
        for nom in annexes {
            ecrire(&chemin.with_file_name(nom), b"annexe");
        }
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        assert_eq!(ranger(&lieux, b"v2", Provenance::Instance), chemin);
        assert_eq!(contenu(&chemin), b"v2");
        let lu = fichier_existant_du_document(&lieux, UUID_OK).expect("courant");
        assert_eq!(contenu(&lu), b"v2");

        // Le document modifié reste celui qui part.
        ecrire(&chemin, b"v2 modifiee");
        let attente = non_renvoyes(&lieux).expect("comptage");
        assert_eq!(attente.len(), 1);
        assert_eq!(attente[0].nom, "note.docx");
        assert_eq!(ranger(&lieux, b"v3", Provenance::Instance), chemin);
        references::marquer_scelle(&lieux, UUID_OK, &empreinte(b"v2 modifiee"), Some(3))
            .expect("marque");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);

        // Document absent : une annexe ne le remplace pas.
        fs::remove_file(&chemin).expect("retrait");
        assert!(fichier_existant_du_document(&lieux, UUID_OK).is_err());
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        let mut trouvees: Vec<_> = references::annexes(&lieux)
            .expect("annexes")
            .into_iter()
            .map(|a| a.nom)
            .collect();
        trouvees.sort();
        assert_eq!(trouvees, annexes);
        for nom in annexes {
            assert_eq!(contenu(&chemin.with_file_name(nom)), b"annexe", "{nom}");
        }
    }

    /// Cache d'avant les références : le nom attendu désigne le document, puis la référence le retient.
    #[test]
    fn sans_reference_le_nom_attendu_designe_le_document() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let repertoire = lieux.cache_documents().join(UUID_OK);
        ecrire(&repertoire.join("Annexe.pdf"), b"annexe");
        ecrire(&repertoire.join("note.docx"), b"origine inconnue");
        let rendu = ranger(&lieux, b"v2", Provenance::Instance);
        assert_eq!(contenu(&rendu), b"origine inconnue");
        assert_eq!(fichier_existant_du_document(&lieux, UUID_OK), Ok(rendu));
        assert_eq!(non_renvoyes(&lieux).expect("comptage")[0].nom, "note.docx");
    }

    #[test]
    fn un_document_renomme_comme_une_annexe_ne_l_ecrase_pas() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let etat = SurveillanceDocuments::default();
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        ecrire(&chemin.with_file_name("autre.docx"), b"copie de travail");
        let rendu = ranger_document(
            &lieux,
            &etat,
            UUID_OK,
            "autre.docx",
            b"v2",
            Provenance::Instance,
        )
        .expect("renommage");
        assert_eq!(references::nom(&rendu), "autre.docx");
        assert_eq!(contenu(&rendu), b"v2");
        let ecartee = chemin.with_file_name("autre (fichier annexe 1).docx");
        assert_eq!(contenu(&ecartee), b"copie de travail");
    }

    /// Document renommé sur l'instance alors que l'ancien fichier est resté ouvert dans l'éditeur.
    fn renomme_avec_ancien_ouvert(lieux: &LieuxPoste) -> (PathBuf, PathBuf) {
        let ancien = ranger(lieux, b"v1", Provenance::Instance);
        let nouveau = ancien.with_file_name("autre.docx");
        ecrire(&nouveau, b"v2");
        let mut reference = references::lire(lieux, UUID_OK).expect("référence");
        reference.nom = "autre.docx".to_owned();
        reference.sceller("note.docx", empreinte(b"v1"), Some(1));
        reference.sceller("autre.docx", empreinte(b"v2"), Some(2));
        references::ecrire(lieux, UUID_OK, reference).expect("écriture");
        (ancien, nouveau)
    }

    #[test]
    fn le_fichier_annonce_est_celui_qui_est_lu_et_scelle() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let (ancien, nouveau) = renomme_avec_ancien_ouvert(&lieux);
        let courant = || fichier_existant_du_document(&lieux, UUID_OK).expect("courant");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        assert_eq!(courant(), nouveau);

        ecrire(&ancien, b"v1 modifiee");
        let attente = non_renvoyes(&lieux).expect("comptage");
        assert_eq!(attente.len(), 1);
        assert_eq!(attente[0].nom, "note.docx");
        assert_eq!(attente[0].base_numero, Some(1), "issue de la version 1");
        assert_eq!(contenu(&courant()), b"v1 modifiee");

        references::marquer_scelle(&lieux, UUID_OK, &empreinte(b"v1 modifiee"), Some(3))
            .expect("marque");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);

        // Les deux modifiés : chacun est annoncé puis scellé à son tour.
        ecrire(&ancien, b"a");
        ecrire(&nouveau, b"b");
        for numero in [4, 5] {
            let attente = non_renvoyes(&lieux).expect("comptage");
            assert_eq!(attente.len(), 1);
            assert_eq!(attente[0].nom, references::nom(&courant()));
            let lue = empreinte(&contenu(&courant()));
            references::marquer_scelle(&lieux, UUID_OK, &lue, Some(numero)).expect("marque");
        }
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
    }

    /// La synchro peut annoncer la version scellée avant que l'interface marque le scellement.
    #[tokio::test]
    async fn le_scellement_marque_le_fichier_qui_a_ce_contenu() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let (ancien, nouveau) = renomme_avec_ancien_ouvert(&lieux);
        ecrire(&ancien, b"v3");
        let v3 = empreinte(b"v3");
        drop(base_du_sdk(&lieux.base(), &[(UUID_OK, 3, &v3)]));
        assert_eq!(
            fichier_existant_du_document(&lieux, UUID_OK),
            Ok(nouveau.clone())
        );
        references::marquer_scelle(&lieux, UUID_OK, &v3, Some(3)).expect("marque");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        assert_eq!(contenu(&nouveau), b"v2");
    }

    #[cfg(windows)]
    #[test]
    fn un_ancien_fichier_tenu_par_l_editeur_reste_suivi() {
        use std::os::windows::fs::OpenOptionsExt;
        const SANS_SUPPRESSION: u32 = 1 | 2;
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let etat = SurveillanceDocuments::default();
        let ancien = ranger(&lieux, b"v1", Provenance::Instance);
        let editeur = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(SANS_SUPPRESSION)
            .open(&ancien)
            .expect("ouverture");
        let nouveau = ranger_document(
            &lieux,
            &etat,
            UUID_OK,
            "autre.docx",
            b"v2",
            Provenance::Instance,
        )
        .expect("renommage");
        assert_eq!(references::nom(&nouveau), "autre.docx");
        assert_eq!(nombre_non_renvoyes(&lieux), 0);
        ecrire(&ancien, b"v1 modifiee");
        drop(editeur);
        assert_eq!(
            non_renvoyes(&lieux).expect("comptage")[0].nom,
            references::nom(&ancien)
        );
        assert_eq!(fichier_existant_du_document(&lieux, UUID_OK), Ok(ancien));
    }

    #[test]
    fn la_surveillance_suit_tous_les_noms_du_document_et_aucune_annexe() {
        let noms = ["autre.docx".to_owned(), "note.docx".to_owned()];
        let cible = Path::new("c/autre.docx");
        for (touche, attendu) in [
            ("c/autre.docx", Some("c/autre.docx")),
            ("c/Note.docx", Some("c/Note.docx")),
            ("c/note.pdf", None),
            ("c/~$note.docx", None),
        ] {
            let touches = [PathBuf::from(touche)];
            assert_eq!(
                fichier_touche(&touches, &noms, cible),
                attendu.map(Path::new),
                "{touche}"
            );
        }
        assert_eq!(fichier_touche(&[], &noms, cible), Some(cible));
    }

    /// Enregistrement fait pendant le téléchargement, après l'examen du document.
    #[test]
    fn un_enregistrement_pendant_le_remplacement_est_garde() {
        for nom in ["note.docx", "autre.docx"] {
            let dossier = Dossier::nouveau();
            let lieux = dossier.lieux("");
            let chemin = ranger(&lieux, b"v1", Provenance::Instance);
            let enregistrer = || ecrire(&chemin, b"v1 enregistree a l'instant");
            let rendu = super::ranger(
                &lieux,
                UUID_OK,
                nom,
                b"v2",
                Provenance::Instance,
                enregistrer,
            )
            .expect("copie locale");
            assert_eq!(rendu, chemin, "{nom}");
            assert_eq!(contenu(&chemin), b"v1 enregistree a l'instant");
            let attente = non_renvoyes(&lieux).expect("comptage");
            assert_eq!(attente.len(), 1, "{nom}");
            assert_eq!(attente[0].nom, "note.docx");
            assert!(!lieux.references().join(format!("{UUID_OK}.part")).exists());
            // Rien n'est oublié : le téléchargement suivant garde encore la copie locale.
            assert_eq!(ranger(&lieux, b"v2", Provenance::Instance), chemin);
            assert_eq!(contenu(&chemin), b"v1 enregistree a l'instant");
        }
    }

    /// Word déplace le document le temps d'un enregistrement : absent à l'examen, revenu avant le remplacement.
    #[test]
    fn un_document_absent_a_l_examen_puis_enregistre_est_garde() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        fs::remove_file(&chemin).expect("retrait");
        let enregistrer = || ecrire(&chemin, b"revenu");
        let rendu = super::ranger(
            &lieux,
            UUID_OK,
            "note.docx",
            b"v2",
            Provenance::Instance,
            enregistrer,
        );
        assert_eq!(rendu, Ok(chemin.clone()));
        assert_eq!(contenu(&chemin), b"revenu");
    }

    #[test]
    fn un_ancien_fichier_modifie_depuis_l_examen_n_est_pas_supprime() {
        let dossier = Dossier::nouveau();
        let chemin = dossier.0.join("note.docx");
        ecrire(&chemin, b"enregistre depuis");
        assert!(!retirer_si_intact(&chemin, &empreinte(b"examine")));
        assert_eq!(contenu(&chemin), b"enregistre depuis");
        assert!(retirer_si_intact(&chemin, &empreinte(b"enregistre depuis")));
        assert!(!chemin.exists());
    }

    #[test]
    fn un_arret_entre_la_reference_et_le_fichier_ne_bloque_pas_le_document() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = ranger(&lieux, b"v1", Provenance::Instance);
        let mut reference = references::lire(&lieux, UUID_OK).expect("référence");
        reference.posees = vec![empreinte(b"v1"), empreinte(b"v2")];
        references::ecrire(&lieux, UUID_OK, reference).expect("écriture");
        for etat_du_disque in [&b"v1"[..], b"v2"] {
            ecrire(&chemin, etat_du_disque);
            let examen = references::examiner(&lieux, UUID_OK, "note.docx").expect("examen");
            assert_eq!(examen.a_garder, None);
        }
    }

    /// Cache d'avant les références.
    #[tokio::test]
    async fn sans_reference_le_doute_garde_la_copie_locale() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let chemin = lieux.cache_documents().join(UUID_OK).join("note.docx");
        ecrire(&chemin, b"origine inconnue");
        ranger(&lieux, b"v2", Provenance::Instance);
        assert_eq!(contenu(&chemin), b"origine inconnue");
        // Le modèle du cabinet n'est pas un document de la base : il se remplace toujours.
        drop(base_du_sdk(&lieux.base(), &[]));
        ranger(&lieux, b"v2", Provenance::Instance);
        assert_eq!(contenu(&chemin), b"v2");
    }

    #[test]
    fn un_cache_suspendu_refuse_toute_ecriture() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        let etat = SurveillanceDocuments::default();
        etat.suspendre();
        for provenance in [Provenance::Poste, Provenance::Instance] {
            let refus = ranger_document(&lieux, &etat, UUID_OK, "n.txt", b"x", provenance);
            assert_eq!(refus, Err(CACHE_SUSPENDU.to_owned()));
        }
        assert!(!lieux.donnees_presentes());
        // Remise en place incomplète, puis achevée par une reprise : le cache se rouvre une seule fois.
        assert_eq!(etat.lever_suspension(), Some(Vec::new()));
        assert_eq!(etat.lever_suspension(), None);
        ranger_document(&lieux, &etat, UUID_OK, "n.txt", b"x", Provenance::Poste).expect("rétabli");
    }

    #[test]
    fn la_suspension_retient_les_documents_surveilles() {
        let etat = SurveillanceDocuments::default();
        assert_eq!(etat.lever_suspension(), None, "rien n'est suspendu");
        let surveiller = || {
            let muet = RecommendedWatcher::new(|_| {}, notify::Config::default());
            let mut watchers = etat.watchers.lock().expect("surveillances");
            watchers.insert(UUID_OK.to_owned(), muet.expect("surveillance"));
        };
        surveiller();
        etat.suspendre();
        // Un second essai d'effacement, refusé lui aussi, ne les perd pas.
        etat.suspendre();
        assert_eq!(etat.lever_suspension(), Some(vec![UUID_OK.to_owned()]));
        surveiller();
        etat.suspendre();
        etat.oublier_documents();
        assert_eq!(
            etat.lever_suspension(),
            Some(Vec::new()),
            "données effacées"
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
}
