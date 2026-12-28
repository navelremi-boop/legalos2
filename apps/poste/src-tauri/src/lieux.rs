//! Emplacements des données d'un poste : une seule source pour la session, le cache et l'effacement.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager, Runtime};

use crate::trousseau;

/// Même nom que `apps/poste/src/sync/cheminBaseLocale.ts`.
const PREFIXE_BASE: &str = "legalos-powersync";

/// Répertoire de données de l'application et identifiant du poste (vide hors isolation).
#[derive(Clone, Debug)]
pub struct LieuxPoste {
    racine: PathBuf,
    poste: String,
}

impl LieuxPoste {
    pub fn nouveau(racine: &Path, poste: &str) -> Self {
        Self {
            racine: racine.to_path_buf(),
            poste: poste.to_owned(),
        }
    }

    pub fn depuis_app<R: Runtime>(app: &AppHandle<R>) -> Result<Self, String> {
        let racine = app.path().app_data_dir().map_err(|err| err.to_string())?;
        Ok(Self::nouveau(&racine, &trousseau::poste_id()))
    }

    fn nom(&self, prefixe: &str) -> String {
        if self.poste.is_empty() {
            prefixe.to_owned()
        } else {
            format!("{prefixe}-{}", self.poste)
        }
    }

    pub fn base(&self) -> PathBuf {
        self.racine.join(format!("{}.db", self.nom(PREFIXE_BASE)))
    }

    /// La base, son journal et son index partagé.
    pub fn fichiers_base(&self) -> [PathBuf; 3] {
        let base = self.nom(PREFIXE_BASE);
        [
            self.racine.join(format!("{base}.db")),
            self.racine.join(format!("{base}.db-wal")),
            self.racine.join(format!("{base}.db-shm")),
        ]
    }

    pub fn identite(&self) -> PathBuf {
        self.racine
            .join(format!("{}.json", self.nom("identite-poste")))
    }

    pub fn cache_documents(&self) -> PathBuf {
        self.racine.join("cache").join(self.nom("documents"))
    }

    /// Empreintes de référence, hors du répertoire des documents.
    pub fn references(&self) -> PathBuf {
        self.racine.join("cache").join(self.nom("references"))
    }

    pub fn a_effacer(&self) -> PathBuf {
        self.racine.join(self.nom("a-effacer"))
    }

    /// Tout ce que l'effacement emporte, la base d'abord : c'est elle qui risque d'être encore ouverte.
    pub fn elements(&self) -> Vec<PathBuf> {
        let mut elements = self.fichiers_base().to_vec();
        elements.extend([self.cache_documents(), self.references(), self.identite()]);
        elements
    }

    /// Des données locales existent : l'un des trois fichiers de la base, ou un fichier dans le cache.
    /// Une lecture impossible compte comme une présence.
    pub fn donnees_presentes(&self) -> bool {
        self.fichiers_base()
            .iter()
            .any(|f| f.try_exists().unwrap_or(true))
            || contient_un_fichier(&self.cache_documents())
    }
}

/// Vrai si `dossier` contient un fichier, à toute profondeur, ou s'il ne peut pas être lu.
pub fn contient_un_fichier(dossier: &Path) -> bool {
    let entrees = match std::fs::read_dir(dossier) {
        Ok(entrees) => entrees,
        Err(err) => return err.kind() != std::io::ErrorKind::NotFound,
    };
    for entree in entrees {
        let Ok(entree) = entree else { return true };
        match entree.file_type() {
            Ok(genre) if genre.is_dir() => {
                if contient_un_fichier(&entree.path()) {
                    return true;
                }
            }
            _ => return true,
        }
    }
    false
}

/// Écrit par un fichier voisin puis un renommage : jamais de fichier à moitié écrit.
pub fn ecrire_atomique(chemin: &Path, octets: &[u8]) -> Result<(), String> {
    let mut nom = chemin
        .file_name()
        .ok_or_else(|| "nom de fichier invalide".to_owned())?
        .to_os_string();
    nom.push(".part");
    let provisoire = chemin.with_file_name(nom);
    ecrire_provisoire(&provisoire, octets)?;
    std::fs::rename(&provisoire, chemin).map_err(|err| {
        let _ = std::fs::remove_file(&provisoire);
        err.to_string()
    })
}

/// Écrit un fichier jusqu'au disque, à renommer ensuite sur le même volume. Rien ne reste en cas d'échec.
pub fn ecrire_provisoire(provisoire: &Path, octets: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = provisoire
        .parent()
        .ok_or_else(|| "répertoire parent absent".to_owned())?;
    std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    std::fs::File::create(provisoire)
        .and_then(|mut fichier| {
            fichier.write_all(octets)?;
            fichier.sync_all()
        })
        .map_err(|err| {
            let _ = std::fs::remove_file(provisoire);
            err.to_string()
        })
}

/// Outils communs aux tests qui écrivent de vrais fichiers.
#[cfg(test)]
pub mod essais {
    use super::LieuxPoste;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};

    /// Répertoire temporaire supprimé en fin de test.
    pub struct Dossier(pub PathBuf);

    impl Dossier {
        pub fn nouveau() -> Self {
            static NUMERO: AtomicU32 = AtomicU32::new(0);
            let chemin = std::env::temp_dir().join(format!(
                "legalos-poste-{}-{}",
                std::process::id(),
                NUMERO.fetch_add(1, Ordering::SeqCst)
            ));
            let _ = std::fs::remove_dir_all(&chemin);
            std::fs::create_dir_all(&chemin).expect("répertoire temporaire");
            Self(chemin)
        }

        pub fn lieux(&self, poste: &str) -> LieuxPoste {
            LieuxPoste::nouveau(&self.0, poste)
        }
    }

    impl Drop for Dossier {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    pub fn ecrire(chemin: &Path, octets: &[u8]) {
        std::fs::create_dir_all(chemin.parent().expect("parent")).expect("répertoires");
        std::fs::write(chemin, octets).expect("écriture");
    }
}

#[cfg(test)]
mod tests {
    use super::essais::{ecrire, Dossier};

    #[test]
    fn chaque_poste_a_ses_emplacements() {
        let dossier = Dossier::nouveau();
        let commun = dossier.lieux("");
        let isole = dossier.lieux("abc");
        assert!(commun.base().ends_with("legalos-powersync.db"));
        assert!(isole.base().ends_with("legalos-powersync-abc.db"));
        assert!(commun.cache_documents().ends_with("cache/documents"));
        assert!(isole.cache_documents().ends_with("cache/documents-abc"));
        for element in commun.elements() {
            assert!(!isole.elements().contains(&element), "{element:?}");
        }
    }

    #[test]
    fn un_seul_des_quatre_suffit_a_dire_les_donnees_presentes() {
        for rang in 0..4 {
            let dossier = Dossier::nouveau();
            let lieux = dossier.lieux("p");
            assert!(!lieux.donnees_presentes());
            let cible = match lieux.fichiers_base().get(rang) {
                Some(fichier) => fichier.clone(),
                None => lieux.cache_documents().join("d").join("note.txt"),
            };
            ecrire(&cible, b"x");
            assert!(lieux.donnees_presentes(), "{cible:?}");
        }
    }

    #[test]
    fn un_cache_sans_fichier_n_est_pas_une_donnee() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("");
        std::fs::create_dir_all(lieux.cache_documents().join("d")).expect("vide");
        assert!(!lieux.donnees_presentes());
    }

    #[test]
    fn l_ecriture_atomique_remplace_et_ne_laisse_pas_de_reste() {
        let dossier = Dossier::nouveau();
        let cible = dossier.0.join("sous").join("a.json");
        super::ecrire_atomique(&cible, b"un").expect("première");
        super::ecrire_atomique(&cible, b"deux").expect("seconde");
        assert_eq!(std::fs::read(&cible).expect("lecture"), b"deux");
        let noms = std::fs::read_dir(cible.parent().expect("parent")).expect("liste");
        assert_eq!(noms.count(), 1);
    }
}
