//! Effacement des données de ce poste, demandé par l'utilisateur ou, plus tard, par la révocation (J12).
//! Tout est d'abord déplacé dans un répertoire `a-effacer`, puis un marqueur `VALIDE` rend l'effacement définitif.
//! Avant le marqueur, un échec remet tout en place ; après, la suppression s'achève au besoin au démarrage suivant.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::oneshot;

use crate::document_cache::{rouvrir_cache, SurveillanceDocuments};
use crate::lieux::{contient_un_fichier, LieuxPoste};
use crate::powersync_connect::{arreter_si, EtatSynchro};
use crate::references::{est_fichier_temporaire, nom};
use crate::session::{supprimer_entrees, OPERATION};
use crate::trousseau::{Coffre, CoffreSysteme};

const MARQUEUR: &str = "VALIDE";
const EVENEMENT_FERMER_BASE: &str = "fermer-base-demandee";
/// Temps laissé à l'interface pour finir ses écritures et fermer la base.
const DELAI_FERMETURE_BASE: Duration = Duration::from_secs(10);
/// Windows libère un fichier ou un répertoire surveillé un peu après sa fermeture.
const PATIENCE: Patience = Patience {
    essais: 10,
    pause: Duration::from_millis(200),
};

pub const MESSAGE_INACHEVE: &str =
    "L'effacement n'est pas terminé. Il s'achèvera au prochain démarrage de LEGAL OS.";
const MESSAGE_BASE_TENUE: &str = "Rien n'a été effacé : la base locale est encore utilisée. Fermez puis rouvrez LEGAL OS, et recommencez.";

#[derive(Clone, Copy)]
struct Patience {
    essais: u32,
    pause: Duration,
}

impl Patience {
    fn tenter(self, mut action: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
        let mut essai = 1;
        loop {
            match action() {
                Ok(()) => return Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(err) if essai >= self.essais => return Err(err),
                Err(_) => {
                    essai += 1;
                    std::thread::sleep(self.pause);
                }
            }
        }
    }
}

/// Ce qui empêche un effacement commencé d'être terminé.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Reste {
    /// Données déplacées mais pas remises en place, avant le marqueur.
    a_remettre: Option<String>,
    fichier: Option<String>,
    trousseau: Option<String>,
    navigation: Option<String>,
}

impl Reste {
    #[cfg(test)]
    pub fn du_trousseau(cause: &str) -> Self {
        Self {
            trousseau: Some(cause.to_owned()),
            ..Self::default()
        }
    }

    /// Un trousseau qui refuse la suppression ne bloque pas la connexion : l'entrée d'un poste effacé n'ouvre rien.
    pub fn bloquant(&self) -> bool {
        self.a_remettre.is_some() || self.fichier.is_some() || self.navigation.is_some()
    }

    pub fn message(&self) -> String {
        if let Some(nom) = &self.a_remettre {
            return format!(
                "L'effacement a été interrompu et « {nom} » n'a pas pu être remis en place. Fermez puis rouvrez LEGAL OS."
            );
        }
        if !self.bloquant() {
            if let Some(err) = &self.trousseau {
                return format!(
                    "Les données de ce poste sont effacées, mais le trousseau du système a refusé de supprimer l'ancienne session ({err}). LEGAL OS réessaiera à son prochain démarrage."
                );
            }
        }
        let cause = if let Some(nom) = &self.fichier {
            format!("« {nom} » n'a pas pu être supprimé")
        } else if let Some(err) = &self.navigation {
            format!("les données d'affichage n'ont pas pu être supprimées ({err})")
        } else {
            return MESSAGE_INACHEVE.to_owned();
        };
        format!("{MESSAGE_INACHEVE} Cause : {cause}.")
    }
}

/// Déplacement refusé. `remis` dit si tout est revenu à sa place.
#[derive(Debug, PartialEq, Eq)]
struct Refuse {
    message: String,
    remis: bool,
}

/// Contrôle fait avant de toucher à quoi que ce soit : aucun document du cache n'est ouvert dans un autre programme.
fn controler_documents(lieux: &LieuxPoste) -> Result<(), String> {
    match document_ouvert(&lieux.cache_documents())? {
        None => Ok(()),
        Some(nom) => Err(format!(
            "Rien n'a été effacé : « {nom} » est encore ouvert. Fermez-le, puis recommencez."
        )),
    }
}

/// Nom du premier document ouvert dans un autre programme, sous `dossier`.
fn document_ouvert(dossier: &Path) -> Result<Option<String>, String> {
    let entrees = match std::fs::read_dir(dossier) {
        Ok(entrees) => entrees,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Rien n'a été effacé : cache illisible ({err}).")),
    };
    let mut chemins = Vec::new();
    for entree in entrees {
        chemins.push(
            entree
                .map_err(|err| format!("Rien n'a été effacé : cache illisible ({err})."))?
                .path(),
        );
    }
    chemins.sort();
    for chemin in &chemins {
        if chemin.is_dir() {
            if let Some(nom) = document_ouvert(chemin)? {
                return Ok(Some(nom));
            }
        } else if est_tenu(chemin)? {
            // Un éditeur tient aussi son fichier de travail : c'est le document qui est nommé.
            let document = chemins
                .iter()
                .find(|c| c.is_file() && !est_fichier_temporaire(&nom(c)));
            return Ok(Some(nom(document.unwrap_or(chemin))));
        }
    }
    Ok(None)
}

/// Un autre programme a le fichier ouvert : l'ouvrir sans aucun partage échoue.
#[cfg(windows)]
fn est_tenu(chemin: &Path) -> Result<bool, String> {
    use std::os::windows::fs::OpenOptionsExt;
    const PARTAGE_REFUSE: i32 = 32;
    const VERROU_REFUSE: i32 = 33;
    // Un antivirus lit parfois le fichier un instant.
    let patience = Patience {
        essais: 3,
        pause: Duration::from_millis(100),
    };
    let ouverture = patience.tenter(|| {
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(chemin)
            .map(drop)
    });
    match ouverture {
        Ok(()) => Ok(false),
        Err(err) if matches!(err.raw_os_error(), Some(PARTAGE_REFUSE | VERROU_REFUSE)) => Ok(true),
        Err(err) => Err(format!(
            "Rien n'a été effacé : « {} » est illisible ({err}).",
            nom(chemin)
        )),
    }
}

/// Hors de Windows, rien n'empêche de supprimer un fichier ouvert : seul le fichier de travail de l'éditeur le signale.
#[cfg(not(windows))]
#[allow(clippy::unnecessary_wraps)]
fn est_tenu(chemin: &Path) -> Result<bool, String> {
    let nom = nom(chemin);
    Ok(nom.starts_with("~$") || nom.starts_with(".~lock."))
}

fn dans_a_effacer(lieux: &LieuxPoste, element: &Path) -> PathBuf {
    lieux.a_effacer().join(nom(element))
}

/// Déplace tout dans `a-effacer`. La base est jugée fermée si ses fichiers acceptent d'être déplacés.
fn deplacer(lieux: &LieuxPoste, patience: Patience) -> Result<(), Refuse> {
    let echec = |cause: String| match remettre(lieux, patience) {
        Ok(()) => Refuse {
            message: cause,
            remis: true,
        },
        Err(reste) => Refuse {
            message: reste.message(),
            remis: false,
        },
    };
    if let Err(err) = std::fs::create_dir_all(lieux.a_effacer()) {
        return Err(echec(format!("Rien n'a été effacé : {err}.")));
    }
    let base = lieux.fichiers_base();
    for element in lieux.elements() {
        let cible = dans_a_effacer(lieux, &element);
        if patience
            .tenter(|| std::fs::rename(&element, &cible))
            .is_err()
        {
            let cause = if base.contains(&element) {
                MESSAGE_BASE_TENUE.to_owned()
            } else {
                let tenu = document_ouvert(&element).ok().flatten();
                format!(
                    "Rien n'a été effacé : « {} » est encore ouvert. Fermez-le, puis recommencez.",
                    tenu.unwrap_or_else(|| nom(&element))
                )
            };
            return Err(echec(cause));
        }
    }
    Ok(())
}

/// Remet en place ce qui a été déplacé, sans jamais écraser un fichier existant.
fn remettre(lieux: &LieuxPoste, patience: Patience) -> Result<(), Reste> {
    let bloque = |element: &Path| Reste {
        a_remettre: Some(nom(element)),
        ..Reste::default()
    };
    // La base et son journal vont ensemble : un ancien journal à côté d'une base recréée la corromprait.
    let base = lieux.fichiers_base();
    if let Some(recree) = base
        .iter()
        .find(|f| f.exists() && dans_a_effacer(lieux, f).exists())
    {
        return Err(bloque(recree));
    }
    let mut reste = None;
    for element in lieux.elements() {
        let source = dans_a_effacer(lieux, &element);
        if !source.exists() {
            continue;
        }
        if element.is_dir() && !contient_un_fichier(&element) {
            let _ = std::fs::remove_dir_all(&element);
        }
        if element.exists() {
            reste = Some(bloque(&element));
            continue;
        }
        let remis = element
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| patience.tenter(|| std::fs::rename(&source, &element)));
        if remis.is_err() {
            reste = Some(bloque(&element));
        }
    }
    if let Some(reste) = reste {
        return Err(reste);
    }
    // Refuse un répertoire non vide : rien d'inattendu n'est supprimé ici.
    patience
        .tenter(|| std::fs::remove_dir(lieux.a_effacer()))
        .map_err(|_| bloque(&lieux.a_effacer()))
}

fn marquer(lieux: &LieuxPoste) -> std::io::Result<()> {
    let marqueur = lieux.a_effacer().join(MARQUEUR);
    std::fs::File::create(&marqueur)
        .and_then(|fichier| fichier.sync_all())
        .inspect_err(|_| {
            let _ = std::fs::remove_file(&marqueur);
        })
}

/// Après le marqueur : entrées du trousseau, fichiers, données de navigation. Chaque partie est tentée ; le
/// marqueur ne part que si tout a disparu.
fn achever(
    lieux: &LieuxPoste,
    coffre: &dyn Coffre,
    navigation: impl FnOnce() -> Result<(), String>,
    patience: Patience,
) -> Result<(), Reste> {
    let mut reste = Reste {
        trousseau: supprimer_entrees(coffre).err(),
        ..Reste::default()
    };
    match std::fs::read_dir(lieux.a_effacer()) {
        Err(_) => reste.fichier = Some(nom(&lieux.a_effacer())),
        Ok(entrees) => {
            for entree in entrees {
                let Ok(entree) = entree else {
                    reste.fichier = Some(nom(&lieux.a_effacer()));
                    continue;
                };
                let chemin = entree.path();
                if entree.file_name() == MARQUEUR {
                    continue;
                }
                let supprime = patience.tenter(|| {
                    if chemin.is_dir() {
                        std::fs::remove_dir_all(&chemin)
                    } else {
                        std::fs::remove_file(&chemin)
                    }
                });
                if supprime.is_err() {
                    let ouvert = document_ouvert(&chemin).ok().flatten();
                    reste.fichier = Some(ouvert.unwrap_or_else(|| nom(&chemin)));
                }
            }
        }
    }
    reste.navigation = navigation().err();
    if reste != Reste::default() {
        return Err(reste);
    }
    oublier_reste(lieux).map_err(|_| Reste {
        fichier: Some(nom(&lieux.a_effacer())),
        ..Reste::default()
    })
}

/// Termine un effacement interrompu. Rend vrai s'il vient d'être achevé, faux s'il n'y avait rien à effacer.
fn terminer(
    lieux: &LieuxPoste,
    coffre: &dyn Coffre,
    navigation: impl FnOnce() -> Result<(), String>,
    patience: Patience,
) -> Result<bool, Reste> {
    if !lieux.a_effacer().exists() {
        return Ok(false);
    }
    if lieux.a_effacer().join(MARQUEUR).exists() {
        achever(lieux, coffre, navigation, patience).map(|()| true)
    } else {
        remettre(lieux, patience).map(|()| false)
    }
}

/// Un effacement commencé laisse des données entre deux places : la base ne doit pas être ouverte.
pub fn inacheve(lieux: &LieuxPoste) -> bool {
    lieux.a_effacer().exists() && !reste_a_achever(lieux)
}

/// Les fichiers sont supprimés, seul le marqueur reste (trousseau ou données de navigation à reprendre).
pub fn reste_a_achever(lieux: &LieuxPoste) -> bool {
    std::fs::read_dir(lieux.a_effacer()).is_ok_and(|entrees| {
        let noms: Vec<_> = entrees.map(|e| e.map(|e| e.file_name()).ok()).collect();
        matches!(noms.as_slice(), [Some(seul)] if seul == MARQUEUR)
    })
}

/// Retire le marqueur d'un effacement dont les fichiers ont disparu.
pub fn oublier_reste(lieux: &LieuxPoste) -> std::io::Result<()> {
    let absent_accepte = |resultat: std::io::Result<()>| match resultat {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        autre => autre,
    };
    absent_accepte(std::fs::remove_file(lieux.a_effacer().join(MARQUEUR)))?;
    absent_accepte(std::fs::remove_dir(lieux.a_effacer()))
}

/// Demandes de fermeture de la base adressées à l'interface.
#[derive(Default)]
pub struct FermetureBase {
    attente: Mutex<(u64, Option<oneshot::Sender<()>>)>,
}

impl FermetureBase {
    fn demander(&self) -> (u64, oneshot::Receiver<()>) {
        let (emetteur, recepteur) = oneshot::channel();
        let mut attente = self.attente.lock().unwrap_or_else(PoisonError::into_inner);
        attente.0 += 1;
        attente.1 = Some(emetteur);
        (attente.0, recepteur)
    }

    /// Un accusé d'une demande précédente est ignoré.
    fn accuser(&self, demande: u64) {
        let mut attente = self.attente.lock().unwrap_or_else(PoisonError::into_inner);
        if attente.0 == demande {
            if let Some(emetteur) = attente.1.take() {
                let _ = emetteur.send(());
            }
        }
    }
}

#[derive(Clone, Serialize)]
struct DemandeFermeture {
    demande: u64,
}

/// Accusé de l'interface : la base est fermée, ou n'était pas ouverte.
#[tauri::command]
pub fn accuser_base_fermee(fermeture: State<'_, FermetureBase>, demande: u64) {
    fermeture.accuser(demande);
}

async fn demander_fermeture(app: &AppHandle) -> bool {
    let (demande, accuse) = app.state::<FermetureBase>().demander();
    if app
        .emit(EVENEMENT_FERMER_BASE, DemandeFermeture { demande })
        .is_err()
    {
        return false;
    }
    matches!(
        tokio::time::timeout(DELAI_FERMETURE_BASE, accuse).await,
        Ok(Ok(()))
    )
}

/// Stockage local et cache HTTP de l'interface. La suppression se poursuit après le retour : l'interface doit
/// recharger la page ensuite.
fn effacer_navigation(app: &AppHandle) -> Result<(), String> {
    let fenetres = app.webview_windows();
    if fenetres.is_empty() {
        return Err("aucune fenêtre".to_owned());
    }
    for fenetre in fenetres.values() {
        fenetre
            .clear_all_browsing_data()
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

async fn hors_tache<T: Send + 'static>(
    travail: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(travail)
        .await
        .map_err(|err| err.to_string())
}

/// Termine un effacement interrompu. L'appelant tient `OPERATION`.
pub async fn reprendre(app: &AppHandle) -> Result<bool, Reste> {
    let app = app.clone();
    let echec = |err: String| Reste {
        fichier: Some(err),
        ..Reste::default()
    };
    hors_tache(move || {
        let lieux = LieuxPoste::depuis_app(&app).map_err(echec)?;
        let navigation = || effacer_navigation(&app);
        terminer(&lieux, &CoffreSysteme::du_poste(), navigation, PATIENCE)
    })
    .await
    .map_err(echec)?
}

/// Efface la base, la file, le cache des documents, l'identité, les entrées du trousseau et les données de navigation.
/// Seule fonction d'effacement du poste. Un document ou une base encore ouverts la font échouer sans rien effacer.
pub async fn effacer_donnees(app: &AppHandle) -> Result<(), String> {
    let _operation = OPERATION.lock().await;
    reprendre(app).await.map_err(|reste| reste.message())?;

    let lieux = LieuxPoste::depuis_app(app)?;
    let controles = lieux.clone();
    hors_tache(move || {
        controler_documents(&controles)?;
        CoffreSysteme::du_poste().eprouver().map_err(|err| {
            format!("Rien n'a été effacé : le trousseau du système a refusé l'accès ({err}).")
        })
    })
    .await??;

    arreter_si(app.state::<EtatSynchro>().inner(), || async { true }).await;
    let accuse = demander_fermeture(app).await;
    // Hors de Windows, un fichier ouvert se déplace quand même : seul l'accusé prouve que la base est fermée.
    if !accuse && !cfg!(windows) {
        return Err(MESSAGE_BASE_TENUE.to_owned());
    }

    let app_travail = app.clone();
    hors_tache(move || {
        let app = app_travail;
        let cache = app.state::<SurveillanceDocuments>();
        cache.suspendre();
        let deplace = deplacer(&lieux, PATIENCE).and_then(|()| {
            marquer(&lieux).map_err(|err| match remettre(&lieux, PATIENCE) {
                Ok(()) => Refuse {
                    message: format!("Rien n'a été effacé : {err}."),
                    remis: true,
                },
                Err(reste) => Refuse {
                    message: reste.message(),
                    remis: false,
                },
            })
        });
        if let Err(refuse) = deplace {
            // Remise incomplète : le cache reste suspendu jusqu'à ce que `etat_session` l'achève.
            if refuse.remis {
                if let Err(message) = rouvrir_cache(&app) {
                    return Err(format!("{} {message}", refuse.message));
                }
            }
            return Err(refuse.message);
        }
        cache.oublier_documents();
        let navigation = || effacer_navigation(&app);
        achever(&lieux, &CoffreSysteme::du_poste(), navigation, PATIENCE)
            .map_err(|reste| reste.message())
    })
    .await?
}

#[tauri::command]
pub async fn effacer_poste(app: AppHandle) -> Result<(), String> {
    effacer_donnees(&app).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lieux::essais::{ecrire, Dossier};
    use crate::trousseau::essais::CoffreMemoire;
    use crate::trousseau::Compte;
    use std::sync::atomic::Ordering;

    const DOCUMENT: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const VITE: Patience = Patience {
        essais: 2,
        pause: Duration::from_millis(20),
    };

    fn sans_navigation() -> Result<(), String> {
        Ok(())
    }

    fn document(lieux: &LieuxPoste) -> PathBuf {
        let dossier = lieux.cache_documents().join(DOCUMENT);
        dossier.join("Conclusions.docx")
    }

    /// Données complètes d'un poste, reconnaissables à `marque`.
    fn remplir(lieux: &LieuxPoste, marque: &[u8]) {
        for fichier in lieux.fichiers_base() {
            ecrire(&fichier, marque);
        }
        ecrire(&document(lieux), marque);
        ecrire(&lieux.references().join("r.json"), marque);
        ecrire(&lieux.identite(), marque);
    }

    fn intact(lieux: &LieuxPoste, marque: &[u8]) -> bool {
        let mut fichiers = lieux.fichiers_base().to_vec();
        fichiers.extend([
            document(lieux),
            lieux.references().join("r.json"),
            lieux.identite(),
        ]);
        fichiers
            .iter()
            .all(|f| std::fs::read(f).is_ok_and(|contenu| contenu == marque))
            && !lieux.a_effacer().exists()
    }

    fn coffre_rempli() -> CoffreMemoire {
        let coffre = CoffreMemoire::default();
        coffre.poser(Compte::Session, b"s");
        coffre.poser(Compte::Refresh, b"r");
        coffre
    }

    fn vide(coffre: &CoffreMemoire) -> bool {
        coffre.brut(Compte::Session).is_none() && coffre.brut(Compte::Refresh).is_none()
    }

    #[test]
    fn tout_disparait_et_l_autre_poste_reste() {
        let dossier = Dossier::nouveau();
        let (lieux, voisin) = (dossier.lieux("a"), dossier.lieux(""));
        remplir(&lieux, b"a");
        remplir(&voisin, b"voisin");
        let coffre = coffre_rempli();
        controler_documents(&lieux).expect("rien d'ouvert");
        deplacer(&lieux, VITE).expect("déplacement");
        assert!(inacheve(&lieux));
        marquer(&lieux).expect("marqueur");
        achever(&lieux, &coffre, sans_navigation, VITE).expect("suppression");
        for element in lieux.elements() {
            assert!(!element.exists(), "{element:?}");
        }
        assert!(!lieux.a_effacer().exists());
        assert!(!inacheve(&lieux));
        assert!(vide(&coffre));
        assert!(intact(&voisin, b"voisin"));
    }

    #[test]
    fn un_poste_sans_donnees_s_efface_sans_erreur() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        controler_documents(&lieux).expect("contrôle");
        deplacer(&lieux, VITE).expect("déplacement");
        marquer(&lieux).expect("marqueur");
        achever(&lieux, &coffre_rempli(), sans_navigation, VITE).expect("suppression");
        assert!(!lieux.a_effacer().exists());
    }

    /// Word : fichier ouvert sans partage de suppression, avec son fichier de travail.
    #[cfg(windows)]
    #[test]
    fn un_document_ouvert_est_nomme_avant_toute_action() {
        use std::os::windows::fs::OpenOptionsExt;
        const LECTURE_PARTAGEE: u32 = 1;
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        remplir(&lieux, b"a");
        let verrou = document(&lieux).with_file_name("~$nclusions.docx");
        ecrire(&verrou, b"x");
        for tenu in [document(&lieux), verrou] {
            let ouvert = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(LECTURE_PARTAGEE)
                .open(&tenu)
                .expect("ouverture");
            let message = controler_documents(&lieux).expect_err("document ouvert");
            assert!(message.contains("« Conclusions.docx »"), "{message}");
            assert!(message.starts_with("Rien n'a été effacé"), "{message}");
            // Ouvert juste après le contrôle : le déplacement échoue et tout revient.
            let refuse = deplacer(&lieux, VITE).expect_err("déplacement");
            assert!(refuse.remis);
            assert!(
                refuse.message.contains("« Conclusions.docx »"),
                "{refuse:?}"
            );
            assert!(intact(&lieux, b"a"));
            drop(ouvert);
        }
        controler_documents(&lieux).expect("fichiers libérés");
        deplacer(&lieux, VITE).expect("déplacement");
    }

    /// Un fichier en lecture seule n'est pas un fichier ouvert.
    #[test]
    fn un_document_en_lecture_seule_n_est_pas_tenu() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        remplir(&lieux, b"a");
        let chemin = document(&lieux);
        let mut droits = std::fs::metadata(&chemin).expect("droits").permissions();
        droits.set_readonly(true);
        std::fs::set_permissions(&chemin, droits).expect("lecture seule");
        assert_eq!(controler_documents(&lieux), Ok(()));
        deplacer(&lieux, VITE).expect("déplacement");
        marquer(&lieux).expect("marqueur");
        achever(&lieux, &coffre_rempli(), sans_navigation, VITE).expect("suppression");
        assert!(!lieux.donnees_presentes());
    }

    /// Base tenue par le vrai SDK : c'est ainsi que l'application la garde ouverte.
    #[cfg(windows)]
    #[tokio::test]
    async fn une_base_ouverte_fait_tout_remettre_en_place() {
        use crate::non_envoyees::essais::base_du_sdk;
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        ecrire(&document(&lieux), b"a");
        let sdk = base_du_sdk(&lieux.base(), &[(DOCUMENT, 1, "aa")]);
        let refuse = deplacer(&lieux, VITE).expect_err("base ouverte");
        assert_eq!(
            refuse,
            Refuse {
                message: MESSAGE_BASE_TENUE.to_owned(),
                remis: true
            }
        );
        assert!(!lieux.a_effacer().exists());
        assert_eq!(std::fs::read(document(&lieux)).expect("cache"), b"a");
        assert_eq!(crate::non_envoyees::compter(&lieux), Ok(2));
        drop(sdk);
        deplacer(&lieux, PATIENCE).expect("base fermée");
        assert!(!lieux.donnees_presentes());
    }

    #[test]
    fn interrompu_avant_le_marqueur_tout_revient() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        remplir(&lieux, b"a");
        deplacer(&lieux, VITE).expect("déplacement");
        // Un répertoire vide recréé entre-temps ne gêne pas la remise en place.
        std::fs::create_dir_all(lieux.cache_documents().join("vide")).expect("vide");
        let coffre = coffre_rempli();
        assert_eq!(terminer(&lieux, &coffre, sans_navigation, VITE), Ok(false));
        assert!(intact(&lieux, b"a"));
        assert!(!vide(&coffre), "la session reste");
    }

    #[test]
    fn interrompu_apres_le_marqueur_l_effacement_s_acheve() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        remplir(&lieux, b"a");
        deplacer(&lieux, VITE).expect("déplacement");
        marquer(&lieux).expect("marqueur");
        let coffre = coffre_rempli();
        assert_eq!(terminer(&lieux, &coffre, sans_navigation, VITE), Ok(true));
        assert!(!lieux.donnees_presentes());
        assert!(vide(&coffre));
        assert_eq!(terminer(&lieux, &coffre, sans_navigation, VITE), Ok(false));
    }

    /// Données déplacées mais ni remises ni effacées : elles existent encore, le compte ne peut pas être 0.
    #[tokio::test]
    async fn un_effacement_inacheve_n_est_jamais_compte_zero() {
        use crate::non_envoyees::{compter, essais::base_du_sdk};
        use crate::references::{annexes, non_renvoye, non_renvoyes};
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        drop(base_du_sdk(
            &lieux.base(),
            &[(DOCUMENT, 1, "aa"), (DOCUMENT, 2, "bb")],
        ));
        ecrire(&document(&lieux), b"a");
        assert_eq!(compter(&lieux), Ok(3));
        deplacer(&lieux, PATIENCE).expect("déplacement");
        assert!(!lieux.donnees_presentes());
        assert_eq!(compter(&lieux), Err(MESSAGE_INACHEVE.to_owned()));
        assert_eq!(non_renvoyes(&lieux), Err(MESSAGE_INACHEVE.to_owned()));
        assert_eq!(
            non_renvoye(&lieux, DOCUMENT),
            Err(MESSAGE_INACHEVE.to_owned())
        );
        assert_eq!(annexes(&lieux), Err(MESSAGE_INACHEVE.to_owned()));
        // Le journal seul n'est pas revenu : la base paraîtrait vide ou plus courte.
        std::fs::rename(dans_a_effacer(&lieux, &lieux.base()), lieux.base()).expect("retour");
        assert!(compter(&lieux).is_err());
        std::fs::rename(lieux.base(), dans_a_effacer(&lieux, &lieux.base())).expect("départ");
        remettre(&lieux, PATIENCE).expect("remise en place");
        assert_eq!(compter(&lieux), Ok(3));
    }

    /// Coffre qui s'arrête à sa première écriture jusqu'à la fin de l'effacement, ou un délai.
    struct CoffreLent {
        memoire: CoffreMemoire,
        ecriture: Mutex<Option<std::sync::mpsc::Sender<()>>>,
        efface: Mutex<std::sync::mpsc::Receiver<()>>,
    }

    impl Coffre for CoffreLent {
        fn lire(&self, compte: Compte) -> Result<Option<Vec<u8>>, String> {
            self.memoire.lire(compte)
        }

        fn ecrire(&self, compte: Compte, octets: &[u8]) -> Result<(), String> {
            if let Some(commencee) = self.ecriture.lock().expect("signal").take() {
                let _ = commencee.send(());
                let fin = self.efface.lock().expect("fin");
                let _ = fin.recv_timeout(Duration::from_millis(500));
            }
            self.memoire.ecrire(compte, octets)
        }

        fn effacer(&self, compte: Compte) -> Result<(), String> {
            self.memoire.effacer(compte)
        }
    }

    /// Mot de passe validé pendant l'effacement : l'entrée ne doit pas revenir au trousseau.
    #[tokio::test]
    async fn un_deverrouillage_en_cours_ne_recree_pas_l_entree_effacee() {
        use crate::jeton::essais::{jeton_de, Instance};
        use crate::session::{deverrouiller, ouvrir, Deverrouillage, Ouverture};
        use std::sync::{mpsc, Arc};
        const SECRET: &str = "mot de passe d'essai";
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        let (commencee, attendre_ecriture) = mpsc::channel();
        let (fini, efface) = mpsc::channel();
        let coffre = Arc::new(CoffreLent {
            memoire: CoffreMemoire::default(),
            ecriture: Mutex::new(None),
            efface: Mutex::new(efface),
        });
        let instance = Instance::delivrant(&jeton_de("cab", "util", "acces"));
        let ouverture = ouvrir(
            lieux.clone(),
            coffre.clone(),
            &instance.adresse,
            jeton_de("cab", "util", "refresh"),
            SECRET.to_owned(),
        )
        .await;
        assert_eq!(ouverture, Ok(Ouverture::Ouverte));
        *coffre.ecriture.lock().expect("signal") = Some(commencee);

        let (l, c) = (lieux.clone(), Arc::clone(&coffre));
        let essai = std::thread::spawn(move || deverrouiller(&l, c.as_ref(), SECRET));
        attendre_ecriture.recv().expect("essai commencé");
        deplacer(&lieux, VITE).expect("déplacement");
        marquer(&lieux).expect("marqueur");
        achever(&lieux, coffre.as_ref(), sans_navigation, VITE).expect("suppression");
        let _ = fini.send(());
        let resultat = essai.join().expect("essai");
        assert_eq!(resultat, Ok(Deverrouillage::Ouverte), "essai mené à terme");
        assert!(vide(&coffre.memoire), "entrée revenue après l'effacement");
    }

    #[test]
    fn une_base_recreee_n_est_jamais_ecrasee_ni_melee() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        remplir(&lieux, b"ancienne");
        deplacer(&lieux, VITE).expect("déplacement");
        ecrire(&lieux.base(), b"nouvelle");
        let reste = terminer(&lieux, &coffre_rempli(), sans_navigation, VITE)
            .expect_err("remise en place impossible");
        assert!(reste.bloquant());
        assert!(reste.message().contains("legalos-powersync-a.db"));
        assert_eq!(std::fs::read(lieux.base()).expect("base"), b"nouvelle");
        assert!(!lieux.fichiers_base()[1].exists(), "journal mêlé");
        let ancienne = dans_a_effacer(&lieux, &lieux.base());
        assert_eq!(std::fs::read(ancienne).expect("ancienne"), b"ancienne");
        assert!(inacheve(&lieux), "base interdite");
    }

    #[test]
    fn un_trousseau_qui_refuse_ne_bloque_pas_mais_reste_a_reprendre() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        remplir(&lieux, b"a");
        deplacer(&lieux, VITE).expect("déplacement");
        marquer(&lieux).expect("marqueur");
        let coffre = coffre_rempli();
        coffre.effacement_refuse.store(true, Ordering::SeqCst);
        let reste = achever(&lieux, &coffre, sans_navigation, VITE).expect_err("trousseau");
        assert!(!reste.bloquant());
        assert!(reste.message().contains("sont effacées, mais le trousseau"));
        assert!(!lieux.donnees_presentes());
        assert!(reste_a_achever(&lieux));
        assert!(!inacheve(&lieux));
        coffre.effacement_refuse.store(false, Ordering::SeqCst);
        assert_eq!(terminer(&lieux, &coffre, sans_navigation, VITE), Ok(true));
        assert!(vide(&coffre));
    }

    #[test]
    fn des_donnees_de_navigation_restantes_bloquent() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        remplir(&lieux, b"a");
        deplacer(&lieux, VITE).expect("déplacement");
        marquer(&lieux).expect("marqueur");
        let refus = || Err("WebView2 trop ancien".to_owned());
        let reste = achever(&lieux, &coffre_rempli(), refus, VITE).expect_err("navigation");
        assert!(reste.bloquant());
        assert!(reste.message().contains("WebView2 trop ancien"));
        assert!(!lieux.donnees_presentes());
    }

    #[test]
    fn la_reprise_ne_supprime_pas_les_donnees_ecrites_depuis() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        std::fs::create_dir_all(lieux.a_effacer()).expect("reste");
        marquer(&lieux).expect("marqueur");
        remplir(&lieux, b"nouveau");
        terminer(&lieux, &coffre_rempli(), sans_navigation, VITE).expect("reprise");
        assert!(intact(&lieux, b"nouveau"));
    }

    #[tokio::test]
    async fn seul_l_accuse_de_la_demande_en_cours_compte() {
        let fermeture = FermetureBase::default();
        let (ancienne, _) = fermeture.demander();
        let (demande, mut accuse) = fermeture.demander();
        fermeture.accuser(ancienne);
        assert!(accuse.try_recv().is_err());
        fermeture.accuser(demande);
        assert_eq!(accuse.await, Ok(()));
    }
}
