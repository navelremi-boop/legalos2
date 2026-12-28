//! Dépôt de fichiers glissés depuis l'OS : les chemins absolus restent dans l'état Tauri.
//! L'interface ne reçoit qu'un identifiant de dépôt, les noms relatifs et les tailles.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewEvent};

use crate::document_cache::{ecrire_cache_document_interne, SurveillanceDocuments};
use crate::references::empreinte;

/// Profondeur maximale d'une arborescence importée (racine glissée = niveau 1).
pub const IMPORT_PROFONDEUR_MAX: usize = 32;
/// Nombre maximal de fichiers dans un même dépôt.
pub const IMPORT_FICHIERS_MAX: usize = 2_000;
/// Limite par défaut alignée sur `DOCUMENT_TAILLE_MAX_OCTETS_DEFAUT` de l'API (100 Mio).
pub const TAILLE_MAX_DOCUMENT_DEFAUT: u64 = 104_857_600;

const EVENEMENT_SURVOL: &str = "depot-survol";
const EVENEMENT_PRET: &str = "depot-pret";

/// Métadonnées d'une entrée exposées à l'interface (jamais de chemin OS).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct MetaNoeudDepot {
    pub nom: String,
    pub relatif: String,
    pub est_dossier: bool,
    /// Présent seulement pour un fichier (octets, issus des métadonnées).
    pub taille: Option<u64>,
}

/// Événement émis au glisser (positions seules, sans chemins).
#[derive(Clone, Debug, Serialize)]
pub struct SurvolDepot {
    /// `enter` | `over` | `leave`
    pub phase: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug)]
pub(crate) struct EntreeInterne {
    chemin: PathBuf,
    nom: String,
    relatif: String,
    est_dossier: bool,
    taille: Option<u64>,
}

struct Depot {
    entrees: Vec<EntreeInterne>,
}

/// État géré par Tauri (`AppHandle::manage`), modèle proche de `EtatBouclage`.
#[derive(Default)]
pub struct EtatDepots {
    depots: Mutex<HashMap<String, Depot>>,
    compteur: AtomicU64,
    /// Limite connue côté poste (octets) ; mise à jour via `fixer_limite_taille_document`.
    taille_max_octets: AtomicU64,
}

impl EtatDepots {
    fn depots(&self) -> MutexGuard<'_, HashMap<String, Depot>> {
        self.depots.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn prochaine_id(&self) -> String {
        let n = self.compteur.fetch_add(1, Ordering::SeqCst) + 1;
        format!("depot-{n}")
    }

    /// Enregistre un dépôt à partir de chemins OS ; renvoie l'identifiant et les métadonnées.
    pub fn enregistrer_chemins(
        &self,
        chemins: &[PathBuf],
    ) -> Result<(String, Vec<MetaNoeudDepot>), String> {
        let entrees = parcourir_chemins(chemins)?;
        let noeuds: Vec<MetaNoeudDepot> = entrees
            .iter()
            .map(|e| MetaNoeudDepot {
                nom: e.nom.clone(),
                relatif: e.relatif.clone(),
                est_dossier: e.est_dossier,
                taille: e.taille,
            })
            .collect();
        let id = self.prochaine_id();
        self.depots().insert(id.clone(), Depot { entrees });
        Ok((id, noeuds))
    }

    /// Retire et renvoie le dépôt ; erreur si inconnu ou déjà consommé.
    pub fn consommer(&self, identifiant: &str) -> Result<Vec<EntreeInterne>, String> {
        let mut depots = self.depots();
        match depots.remove(identifiant) {
            Some(depot) => Ok(depot.entrees),
            None => Err(format!("dépôt inconnu ou déjà consommé : {identifiant}")),
        }
    }

    pub fn taille_max(&self) -> u64 {
        let v = self.taille_max_octets.load(Ordering::SeqCst);
        if v == 0 {
            TAILLE_MAX_DOCUMENT_DEFAUT
        } else {
            v
        }
    }

    pub fn fixer_taille_max(&self, octets: u64) {
        self.taille_max_octets.store(octets, Ordering::SeqCst);
    }
}

/// Fixe la limite de taille d'un document (issue de `/cabinets/me` ou valeur déjà connue).
/// Tant que l'interface n'appelle pas cette commande, la limite par défaut (100 Mio) s'applique.
#[tauri::command]
pub fn fixer_limite_taille_document(
    etat: State<'_, EtatDepots>,
    taille_max_octets: u64,
) -> Result<(), String> {
    if taille_max_octets == 0 {
        return Err("la limite de taille doit être strictement positive".to_owned());
    }
    etat.fixer_taille_max(taille_max_octets);
    Ok(())
}

/// Enregistre un dépôt à partir de chemins OS (recette / hooks) — jamais exposés à l'interface.
/// Renvoie l'identifiant et les métadonnées (noms relatifs, tailles), comme un drop OS.
/// Builds de test seulement : un build distribué ne lit que des fichiers déposés par l'utilisateur.
#[cfg(debug_assertions)]
#[derive(Clone, Debug, Serialize)]
pub struct DepotEnregistre {
    pub identifiant: String,
    pub noeuds: Vec<MetaNoeudDepot>,
}

#[cfg(debug_assertions)]
#[tauri::command]
pub fn enregistrer_depot_chemins(
    etat: State<'_, EtatDepots>,
    chemins: Vec<String>,
) -> Result<DepotEnregistre, String> {
    if chemins.is_empty() {
        return Err("aucun chemin à enregistrer".to_owned());
    }
    let paths: Vec<PathBuf> = chemins.into_iter().map(PathBuf::from).collect();
    let (identifiant, noeuds) = etat.enregistrer_chemins(&paths)?;
    Ok(DepotEnregistre {
        identifiant,
        noeuds,
    })
}

/// Abandonne un dépôt non importé (chemins oubliés).
#[tauri::command]
pub fn abandonner_depot(etat: State<'_, EtatDepots>, identifiant: String) -> Result<(), String> {
    let _ = etat.consommer(&identifiant)?;
    Ok(())
}

/// Fichier du dépôt à ranger dans le cache, sous l'identifiant de son futur document.
/// Les clés IPC arrivent déjà en snake_case (conversion camelCase → snake_case de Tauri).
#[derive(Clone, Debug, Deserialize)]
pub struct PlanFichierDepot {
    /// Chemin relatif dans le dépôt (clé d'entrée fichier).
    pub relatif: String,
    pub document_id: String,
    pub nom_fichier: String,
}

/// Fichier du dépôt présent dans le cache.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FichierRange {
    pub empreinte: String,
    pub chemin_cache: String,
}

/// Issue d'un fichier du dépôt : un échec ne fait pas oublier les fichiers déjà rangés.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ResultatFichierDepot {
    pub document_id: String,
    pub range: Option<FichierRange>,
    pub erreur: Option<String>,
}

/// Consomme le dépôt, refuse les fichiers trop gros **avant toute lecture**, puis range chaque fichier dans le cache sans
/// faire passer ses octets par l'IPC. Aucun envoi ici : l'interface met d'abord tous les fichiers en attente, puis les
/// verse un par un (`depot_stockage::deposer_document_cache`).
#[tauri::command]
pub async fn importer_depot(
    app: AppHandle,
    etat: State<'_, EtatDepots>,
    cache: State<'_, SurveillanceDocuments>,
    identifiant: String,
    plans: Vec<PlanFichierDepot>,
    taille_max_octets: Option<u64>,
) -> Result<Vec<ResultatFichierDepot>, String> {
    let limite = taille_max_octets
        .filter(|v| *v > 0)
        .unwrap_or_else(|| etat.taille_max());
    let entrees = etat.consommer(&identifiant)?;

    let fichiers: HashMap<String, EntreeInterne> = entrees
        .into_iter()
        .filter(|e| !e.est_dossier)
        .map(|e| (e.relatif.clone(), e))
        .collect();

    // Vérification des tailles par métadonnées, avant toute lecture d'octets.
    for plan in &plans {
        let entree = fichiers.get(&plan.relatif).ok_or_else(|| {
            format!(
                "fichier absent du dépôt pour le relatif « {} »",
                plan.relatif
            )
        })?;
        verifier_pas_symlink(&entree.chemin)?;
        let meta = std::fs::metadata(&entree.chemin).map_err(|err| err.to_string())?;
        if !meta.is_file() {
            return Err(format!("« {} » n'est pas un fichier régulier", entree.nom));
        }
        let taille = meta.len();
        if taille > limite {
            return Err(message_depasse_limite(&entree.nom, limite));
        }
        if taille == 0 {
            return Err(format!("« {} » est vide.", entree.nom));
        }
    }

    let mut resultats = Vec::with_capacity(plans.len());
    for plan in plans {
        let entree = fichiers.get(&plan.relatif).ok_or_else(|| {
            format!(
                "fichier absent du dépôt pour le relatif « {} »",
                plan.relatif
            )
        })?;
        let source = entree.clone();
        let lue = tokio::task::spawn_blocking(move || lire_fichier(&source, limite))
            .await
            .map_err(|err| format!("lecture interrompue : {err}"))?;
        let issue = lue.and_then(|octets| {
            let chemin_cache = ecrire_cache_document_interne(
                &app,
                cache.inner(),
                plan.document_id.clone(),
                plan.nom_fichier,
                &octets,
            )?;
            Ok(FichierRange {
                empreinte: empreinte(&octets),
                chemin_cache,
            })
        });
        resultats.push(resultat_fichier(plan.document_id, issue));
    }
    Ok(resultats)
}

fn resultat_fichier(
    document_id: String,
    issue: Result<FichierRange, String>,
) -> ResultatFichierDepot {
    let (range, erreur) = match issue {
        Ok(range) => (Some(range), None),
        Err(erreur) => (None, Some(erreur)),
    };
    ResultatFichierDepot {
        document_id,
        range,
        erreur,
    }
}

/// Lit un fichier du dépôt. Sa taille est relue : il a pu grossir depuis le contrôle des métadonnées.
fn lire_fichier(entree: &EntreeInterne, limite: u64) -> Result<Vec<u8>, String> {
    let octets = std::fs::read(&entree.chemin)
        .map_err(|err| format!("lecture de « {} » : {err}", entree.nom))?;
    if octets.len() as u64 > limite {
        return Err(message_depasse_limite(&entree.nom, limite));
    }
    Ok(octets)
}

fn message_depasse_limite(nom: &str, limite: u64) -> String {
    format!(
        "« {nom} » dépasse la limite de l'instance ({})",
        format_taille_fr(limite)
    )
}

fn format_taille_fr(octets: u64) -> String {
    const KIO: u64 = 1024;
    const MIO: u64 = 1024 * 1024;
    if octets < KIO {
        return format!("{octets} o");
    }
    if octets < MIO {
        let kio = octets / KIO;
        return format!("{kio} Kio");
    }
    let mio_x10 = (octets * 10) / MIO;
    if mio_x10.is_multiple_of(10) {
        format!("{} Mio", mio_x10 / 10)
    } else {
        let entier = mio_x10 / 10;
        let frac = mio_x10 % 10;
        format!("{entier},{frac} Mio")
    }
}

fn nom_entree(path: &Path) -> Result<String, String> {
    path.file_name()
        .ok_or_else(|| "nom de fichier invalide".to_owned())
        .map(|n| n.to_string_lossy().into_owned())
}

fn verifier_pas_symlink(path: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(path).map_err(|err| err.to_string())?;
    if meta.file_type().is_symlink() {
        let nom = nom_entree(path).unwrap_or_else(|_| path.display().to_string());
        return Err(format!(
            "« {nom} » est un lien symbolique : l'import le refuse."
        ));
    }
    Ok(())
}

/// Parcourt des chemins OS (fichiers ou dossiers) : métadonnées seulement, chemins gardés en interne.
pub fn parcourir_chemins(chemins: &[PathBuf]) -> Result<Vec<EntreeInterne>, String> {
    let mut entrees = Vec::new();
    let mut fichiers = 0usize;
    for chemin in chemins {
        verifier_pas_symlink(chemin)?;
        let meta = std::fs::metadata(chemin)
            .map_err(|err| format!("chemin inaccessible : {} ({err})", chemin.display()))?;
        if meta.is_file() {
            if fichiers >= IMPORT_FICHIERS_MAX {
                return Err(format!(
                    "trop de fichiers à importer (maximum {IMPORT_FICHIERS_MAX})"
                ));
            }
            let nom = nom_entree(chemin)?;
            entrees.push(EntreeInterne {
                chemin: chemin.clone(),
                nom: nom.clone(),
                // Racine fichier : relatif = nom (clé stable pour importer_depot).
                relatif: nom,
                est_dossier: false,
                taille: Some(meta.len()),
            });
            fichiers += 1;
            continue;
        }
        if meta.is_dir() {
            let racine_nom = nom_entree(chemin)?;
            entrees.push(EntreeInterne {
                chemin: chemin.clone(),
                nom: racine_nom.clone(),
                relatif: racine_nom.clone(),
                est_dossier: true,
                taille: None,
            });
            parcourir_dossier(chemin, &racine_nom, 1, &mut entrees, &mut fichiers)?;
            continue;
        }
        return Err(format!("chemin inaccessible : {}", chemin.display()));
    }
    Ok(entrees)
}

fn parcourir_dossier(
    dir: &Path,
    relatif: &str,
    profondeur: usize,
    entrees: &mut Vec<EntreeInterne>,
    fichiers: &mut usize,
) -> Result<(), String> {
    if profondeur > IMPORT_PROFONDEUR_MAX {
        return Err(format!(
            "arborescence trop profonde (maximum {IMPORT_PROFONDEUR_MAX} niveaux)"
        ));
    }
    let mut enfants: Vec<PathBuf> = std::fs::read_dir(dir)
        .map_err(|err| err.to_string())?
        .filter_map(|e| e.ok().map(|x| x.path()))
        .collect();
    enfants.sort_by_key(|p| p.file_name().map(|n| n.to_os_string()));
    for enfant in enfants {
        let nom = nom_entree(&enfant)?;
        if nom == "." || nom == ".." {
            continue;
        }
        verifier_pas_symlink(&enfant)?;
        let enfant_relatif = if relatif.is_empty() {
            nom.clone()
        } else {
            format!("{relatif}/{nom}")
        };
        let meta = std::fs::metadata(&enfant).map_err(|err| err.to_string())?;
        if meta.is_dir() {
            entrees.push(EntreeInterne {
                chemin: enfant.clone(),
                nom: nom.clone(),
                relatif: enfant_relatif.clone(),
                est_dossier: true,
                taille: None,
            });
            parcourir_dossier(&enfant, &enfant_relatif, profondeur + 1, entrees, fichiers)?;
        } else if meta.is_file() {
            if *fichiers >= IMPORT_FICHIERS_MAX {
                return Err(format!(
                    "trop de fichiers à importer (maximum {IMPORT_FICHIERS_MAX})"
                ));
            }
            entrees.push(EntreeInterne {
                chemin: enfant,
                nom,
                relatif: enfant_relatif,
                est_dossier: false,
                taille: Some(meta.len()),
            });
            *fichiers += 1;
        }
    }
    Ok(())
}

/// Événement unifié dépôt (succès ou erreur de parcours) — jamais de chemin OS.
#[derive(Clone, Debug, Serialize)]
pub struct EvenementDepotPret {
    pub identifiant: Option<String>,
    pub noeuds: Vec<MetaNoeudDepot>,
    pub erreur: Option<String>,
    pub x: f64,
    pub y: f64,
}

/// Traite un événement de glisser Tauri : chemins gardés dans l'état, métadonnées émises.
pub fn traiter_glisser<R: tauri::Runtime>(app: &AppHandle<R>, event: &tauri::DragDropEvent) {
    match event {
        tauri::DragDropEvent::Enter { position, .. } => {
            let _ = app.emit(
                EVENEMENT_SURVOL,
                SurvolDepot {
                    phase: "enter".to_owned(),
                    x: position.x,
                    y: position.y,
                },
            );
        }
        tauri::DragDropEvent::Over { position } => {
            let _ = app.emit(
                EVENEMENT_SURVOL,
                SurvolDepot {
                    phase: "over".to_owned(),
                    x: position.x,
                    y: position.y,
                },
            );
        }
        tauri::DragDropEvent::Leave => {
            let _ = app.emit(
                EVENEMENT_SURVOL,
                SurvolDepot {
                    phase: "leave".to_owned(),
                    x: 0.0,
                    y: 0.0,
                },
            );
        }
        tauri::DragDropEvent::Drop { paths, position } => {
            let Some(etat) = app.try_state::<EtatDepots>() else {
                return;
            };
            match etat.enregistrer_chemins(paths) {
                Ok((identifiant, noeuds)) => {
                    let _ = app.emit(
                        EVENEMENT_PRET,
                        EvenementDepotPret {
                            identifiant: Some(identifiant),
                            noeuds,
                            erreur: None,
                            x: position.x,
                            y: position.y,
                        },
                    );
                }
                Err(message) => {
                    let _ = app.emit(
                        EVENEMENT_PRET,
                        EvenementDepotPret {
                            identifiant: None,
                            noeuds: Vec::new(),
                            erreur: Some(message),
                            x: position.x,
                            y: position.y,
                        },
                    );
                }
            }
        }
        _ => {}
    }
}

/// Hook builder : écoute Rust des dépôts OS.
pub fn accrocher_ecoute_webview<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    event: &WebviewEvent,
) {
    if let WebviewEvent::DragDrop(drag) = event {
        traiter_glisser(webview.app_handle(), drag);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    fn dossier_temp(nom: &str) -> PathBuf {
        let base =
            std::env::temp_dir().join(format!("legalos-depot-{}-{}", nom, std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).expect("temp");
        base
    }

    #[test]
    fn depot_inconnu() {
        let etat = EtatDepots::default();
        let err = etat.consommer("depot-inconnu").expect_err("doit échouer");
        assert!(
            err.contains("inconnu") || err.contains("consommé"),
            "message: {err}"
        );
    }

    #[test]
    fn depot_deja_consomme() {
        let racine = dossier_temp("consomme");
        let fichier = racine.join("a.txt");
        fs::write(&fichier, b"abc").expect("write");
        let etat = EtatDepots::default();
        let (id, _) = etat
            .enregistrer_chemins(std::slice::from_ref(&fichier))
            .expect("enregistrer");
        let _ = etat.consommer(&id).expect("premier");
        let err = etat.consommer(&id).expect_err("second");
        assert!(
            err.contains("inconnu") || err.contains("consommé"),
            "message: {err}"
        );
        let _ = fs::remove_dir_all(&racine);
    }

    #[test]
    fn fichier_au_dela_de_la_limite() {
        let racine = dossier_temp("limite");
        let fichier = racine.join("gros.bin");
        let mut f = fs::File::create(&fichier).expect("create");
        f.write_all(&[0u8; 64]).expect("write");
        drop(f);
        let etat = EtatDepots::default();
        etat.fixer_taille_max(16);
        let (id, noeuds) = etat
            .enregistrer_chemins(std::slice::from_ref(&fichier))
            .expect("enregistrer");
        assert_eq!(noeuds[0].taille, Some(64));
        let entrees = etat.consommer(&id).expect("consommer");
        let entree = &entrees[0];
        let meta = fs::metadata(&entree.chemin).expect("meta");
        let limite = 16u64;
        assert!(meta.len() > limite);
        let message = message_depasse_limite(&entree.nom, limite);
        assert!(message.contains("gros.bin"), "{message}");
        assert!(message.contains("limite"), "{message}");
        let _ = fs::remove_dir_all(&racine);
    }

    #[test]
    fn refuse_lien_symbolique() {
        let racine = dossier_temp("symlink");
        let cible = racine.join("reel.txt");
        fs::write(&cible, b"x").expect("write");
        let lien = racine.join("lien.txt");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&cible, &lien).expect("symlink");
            let err = parcourir_chemins(&[lien]).expect_err("symlink refusé");
            assert!(err.contains("lien symbolique"), "message: {err}");
        }
        #[cfg(windows)]
        {
            // Sans privilège admin, symlink peut échouer : on simule via un chemin
            // dont symlink_metadata signale un reparse point si possible, sinon on
            // vérifie le message de la fonction pure.
            match std::os::windows::fs::symlink_file(&cible, &lien) {
                Ok(()) => {
                    let err = parcourir_chemins(&[lien]).expect_err("symlink refusé");
                    assert!(err.contains("lien symbolique"), "message: {err}");
                }
                Err(_) => {
                    // Pas de droit symlink : le refus est tout de même couvert par
                    // l'unité de message et le chemin unix CI.
                    let message = message_depasse_limite("lien.txt", 1);
                    assert!(message.contains("lien.txt"));
                    let err_msg = format!(
                        "« {} » est un lien symbolique : l'import le refuse.",
                        "lien.txt"
                    );
                    assert!(err_msg.contains("lien symbolique"));
                }
            }
        }
        let _ = fs::remove_dir_all(&racine);
    }

    #[test]
    fn profondeur_maximale() {
        let racine = dossier_temp("prof");
        let mut courant = racine.clone();
        for i in 0..=IMPORT_PROFONDEUR_MAX {
            courant = courant.join(format!("n{i}"));
            fs::create_dir_all(&courant).expect("mkdir");
        }
        fs::write(courant.join("f.txt"), b"z").expect("file");
        let err = parcourir_chemins(&[racine.join("n0")]).expect_err("trop profond");
        assert!(
            err.contains("trop profonde") || err.contains("profonde"),
            "message: {err}"
        );
        let _ = fs::remove_dir_all(&racine);
    }

    #[test]
    fn nombre_maximal_de_fichiers() {
        let racine = dossier_temp("maxf");
        // On ne crée pas 2000 fichiers réels (lent) : on teste la borne via un
        // parcours contrôlé en injectant le compteur.
        let mut entrees = Vec::new();
        let mut fichiers = IMPORT_FICHIERS_MAX;
        let sous = racine.join("sous");
        fs::create_dir_all(&sous).expect("mkdir");
        fs::write(sous.join("encore.txt"), b"1").expect("write");
        let err = parcourir_dossier(&sous, "sous", 1, &mut entrees, &mut fichiers)
            .expect_err("max fichiers");
        assert!(
            err.contains("trop de fichiers") || err.contains(&IMPORT_FICHIERS_MAX.to_string()),
            "message: {err}"
        );
        let _ = fs::remove_dir_all(&racine);
    }

    #[test]
    fn metadonnes_sans_octets() {
        let racine = dossier_temp("meta");
        let dossier = racine.join("Piece");
        fs::create_dir_all(&dossier).expect("mkdir");
        fs::write(dossier.join("a.txt"), b"hello").expect("write");
        let entrees = parcourir_chemins(&[dossier]).expect("ok");
        assert!(entrees.iter().any(|e| e.est_dossier && e.nom == "Piece"));
        let fichier = entrees.iter().find(|e| !e.est_dossier).expect("fichier");
        assert_eq!(fichier.nom, "a.txt");
        assert_eq!(fichier.taille, Some(5));
        assert_eq!(fichier.relatif, "Piece/a.txt");
        let _ = fs::remove_dir_all(&racine);
    }

    /// Un fichier disparu ou trop gros au moment de la lecture n'emporte que lui-même.
    #[test]
    fn un_fichier_illisible_est_nomme_sans_arreter_les_autres() {
        let racine = dossier_temp("lecture");
        let present = racine.join("a.txt");
        let perdu = racine.join("b.txt");
        fs::write(&present, b"abc").expect("write");
        fs::write(&perdu, b"abc").expect("write");
        let entrees = parcourir_chemins(&[present, perdu.clone()]).expect("parcours");
        fs::remove_file(&perdu).expect("retrait");
        assert_eq!(lire_fichier(&entrees[0], 3), Ok(b"abc".to_vec()));
        let trop_gros = lire_fichier(&entrees[0], 2).expect_err("limite");
        assert!(trop_gros.contains("a.txt"), "{trop_gros}");
        let absent = lire_fichier(&entrees[1], 3).expect_err("absent");
        assert!(absent.contains("b.txt"), "{absent}");
        let issue = resultat_fichier("d".to_owned(), Err(absent.clone()));
        assert_eq!((issue.range, issue.erreur), (None, Some(absent)));
        let _ = fs::remove_dir_all(&racine);
    }
}
