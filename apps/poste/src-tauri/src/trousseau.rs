use tauri::Manager;

const SERVICE: &str = "fr.legalos.poste";

/// Taille maximale d'une entrée du Gestionnaire d'identification de Windows.
pub const TAILLE_MAX_ENTREE: usize = 2_560;

/// Identifiant du poste isolé (`LEGALOS_POSTE_ID`), vide sinon. Seule lecture de cette variable.
pub fn poste_id() -> String {
    match std::env::var("LEGALOS_POSTE_ID") {
        Ok(id) if !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()) => id,
        _ => String::new(),
    }
}

/// Entrées du trousseau, par poste.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Compte {
    /// Session du poste : adresse, jeton, vérificateur, compteur et verrou.
    Session,
    /// Jeton seul, sans adresse : ancienne entrée, lue par les commandes `keyring_*`.
    Refresh,
    /// Entrée d'essai : prouve qu'une écriture et une suppression sont acceptées.
    Epreuve,
}

impl Compte {
    fn nom(self, poste: &str) -> String {
        let prefixe = match self {
            Self::Session => "session",
            Self::Refresh => "refresh",
            Self::Epreuve => "epreuve",
        };
        if poste.is_empty() {
            prefixe.to_owned()
        } else {
            format!("{prefixe}-{poste}")
        }
    }
}

/// Coffre des secrets du poste.
pub trait Coffre: Send + Sync {
    /// `None` si l'entrée n'existe pas ; erreur si le trousseau refuse la lecture.
    fn lire(&self, compte: Compte) -> Result<Option<Vec<u8>>, String>;
    fn ecrire(&self, compte: Compte, octets: &[u8]) -> Result<(), String>;
    /// Réussit aussi quand l'entrée n'existe pas.
    fn effacer(&self, compte: Compte) -> Result<(), String>;

    /// Écrit, relit puis supprime une entrée d'essai, et vérifie que la session est accessible.
    fn eprouver(&self) -> Result<(), String> {
        const TEMOIN: &[u8] = b"epreuve";
        self.lire(Compte::Session)?;
        self.ecrire(Compte::Epreuve, TEMOIN)?;
        let relu = self.lire(Compte::Epreuve)?;
        self.effacer(Compte::Epreuve)?;
        if relu.as_deref() == Some(TEMOIN) {
            Ok(())
        } else {
            Err("le trousseau n'a pas gardé l'entrée d'essai".to_owned())
        }
    }
}

/// Trousseau du système (Gestionnaire d'identification, Trousseau d'accès).
pub struct CoffreSysteme {
    poste: String,
}

impl CoffreSysteme {
    pub fn du_poste() -> Self {
        Self { poste: poste_id() }
    }

    fn entree(&self, compte: Compte) -> Result<keyring::Entry, String> {
        keyring::Entry::new(SERVICE, &compte.nom(&self.poste)).map_err(|err| err.to_string())
    }
}

impl Coffre for CoffreSysteme {
    fn lire(&self, compte: Compte) -> Result<Option<Vec<u8>>, String> {
        match self.entree(compte)?.get_secret() {
            Ok(octets) => Ok(Some(octets)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(err.to_string()),
        }
    }

    fn ecrire(&self, compte: Compte, octets: &[u8]) -> Result<(), String> {
        if octets.len() > TAILLE_MAX_ENTREE {
            return Err("entrée trop longue pour le trousseau".to_owned());
        }
        self.entree(compte)?
            .set_secret(octets)
            .map_err(|err| err.to_string())
    }

    fn effacer(&self, compte: Compte) -> Result<(), String> {
        match self.entree(compte)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(err.to_string()),
        }
    }
}

#[tauri::command]
pub fn assurer_repertoire_poste(app: tauri::AppHandle) -> Result<(), String> {
    // Appelée avant chaque ouverture de la base : un effacement inachevé l'interdit.
    let lieux = crate::lieux::LieuxPoste::depuis_app(&app)?;
    if crate::effacement::inacheve(&lieux) {
        return Err(crate::effacement::MESSAGE_INACHEVE.to_owned());
    }
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    std::fs::create_dir_all(dir).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn poste_isolation_id() -> String {
    poste_id()
}

fn entree() -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, &Compte::Refresh.nom(&poste_id())).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn keyring_store_refresh(token: String) -> Result<(), String> {
    entree()?
        .set_password(&token)
        .map_err(|err| err.to_string())
}

/// Lecture interne : plus une commande exposée à l'interface.
pub fn lire_refresh() -> Result<String, String> {
    entree()?.get_password().map_err(|err| err.to_string())
}

#[tauri::command]
pub fn keyring_has_refresh() -> Result<bool, String> {
    match entree()?.get_password() {
        Ok(valeur) => Ok(!valeur.is_empty()),
        Err(keyring::Error::NoEntry) => Ok(false),
        Err(err) => Err(err.to_string()),
    }
}

#[tauri::command]
pub fn keyring_clear_refresh() -> Result<(), String> {
    match entree()?.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(err.to_string()),
    }
}

/// Coffre en mémoire des tests, avec des pannes à la demande.
#[cfg(test)]
pub mod essais {
    use super::{Coffre, Compte, TAILLE_MAX_ENTREE};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct CoffreMemoire {
        entrees: Mutex<HashMap<Compte, Vec<u8>>>,
        pub lecture_refusee: AtomicBool,
        pub ecriture_refusee: AtomicBool,
        pub effacement_refuse: AtomicBool,
    }

    impl CoffreMemoire {
        pub fn brut(&self, compte: Compte) -> Option<Vec<u8>> {
            self.entrees.lock().expect("coffre").get(&compte).cloned()
        }

        pub fn poser(&self, compte: Compte, octets: &[u8]) {
            let mut entrees = self.entrees.lock().expect("coffre");
            entrees.insert(compte, octets.to_vec());
        }
    }

    impl Coffre for CoffreMemoire {
        fn lire(&self, compte: Compte) -> Result<Option<Vec<u8>>, String> {
            if self.lecture_refusee.load(Ordering::SeqCst) {
                return Err("lecture refusée".to_owned());
            }
            Ok(self.brut(compte))
        }

        fn ecrire(&self, compte: Compte, octets: &[u8]) -> Result<(), String> {
            if self.ecriture_refusee.load(Ordering::SeqCst) || octets.len() > TAILLE_MAX_ENTREE {
                return Err("écriture refusée".to_owned());
            }
            self.poser(compte, octets);
            Ok(())
        }

        fn effacer(&self, compte: Compte) -> Result<(), String> {
            if self.effacement_refuse.load(Ordering::SeqCst) {
                return Err("suppression refusée".to_owned());
            }
            self.entrees.lock().expect("coffre").remove(&compte);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::essais::CoffreMemoire;
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn les_noms_d_entree_suivent_le_poste() {
        assert_eq!(Compte::Session.nom(""), "session");
        assert_eq!(Compte::Session.nom("abc"), "session-abc");
        assert_eq!(Compte::Refresh.nom("abc"), "refresh-abc");
    }

    #[test]
    fn l_epreuve_ne_laisse_rien_et_garde_la_session() {
        let coffre = CoffreMemoire::default();
        coffre.poser(Compte::Session, b"x");
        coffre.eprouver().expect("coffre sain");
        assert_eq!(coffre.brut(Compte::Epreuve), None);
        assert_eq!(coffre.brut(Compte::Session), Some(b"x".to_vec()));
    }

    #[test]
    fn l_epreuve_echoue_si_une_operation_est_refusee() {
        for rang in 0..3 {
            let coffre = CoffreMemoire::default();
            let panne = [
                &coffre.lecture_refusee,
                &coffre.ecriture_refusee,
                &coffre.effacement_refuse,
            ][rang];
            panne.store(true, Ordering::SeqCst);
            assert!(coffre.eprouver().is_err(), "panne {rang}");
        }
    }

    /// Vrai trousseau du système, sous un nom de poste propre au test.
    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn le_trousseau_du_systeme_garde_des_octets_bruts() {
        let coffre = CoffreSysteme {
            poste: format!("essai{}", std::process::id()),
        };
        assert_eq!(coffre.lire(Compte::Session), Ok(None));
        let long = vec![0xE9_u8; TAILLE_MAX_ENTREE];
        coffre.ecrire(Compte::Session, &long).expect("écriture");
        let relu = coffre.lire(Compte::Session);
        let trop = coffre.ecrire(Compte::Session, &vec![1; TAILLE_MAX_ENTREE + 1]);
        let epreuve = coffre.eprouver();
        coffre.effacer(Compte::Session).expect("suppression");
        assert_eq!(relu, Ok(Some(long)));
        assert!(trop.is_err());
        assert_eq!(epreuve, Ok(()));
        assert_eq!(coffre.lire(Compte::Session), Ok(None));
        assert_eq!(coffre.effacer(Compte::Session), Ok(()));
    }
}
