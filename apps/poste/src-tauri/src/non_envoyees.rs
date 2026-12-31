//! Ce que ce poste n'a pas encore envoyé : file d'écriture de la base et documents modifiés.
//! La base est lue directement, en lecture seule, que l'application l'ait ouverte ou non.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

use crate::effacement;
use crate::lieux::LieuxPoste;
use crate::references;

/// Base locale ouverte en lecture seule.
pub struct BaseLue(Connection);

/// Ce que la base locale sait d'un contenu de document.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scellement {
    /// Aucune version de ce document n'est connue.
    DocumentInconnu,
    /// Des versions sont connues, aucune n'a ce contenu.
    ContenuInconnu,
    /// Dernière version scellée qui a ce contenu.
    Version(i64),
}

impl BaseLue {
    /// `None` si la base n'existe pas.
    pub fn ouvrir(chemin: &Path) -> Result<Option<Self>, String> {
        if !chemin.try_exists().map_err(|err| err.to_string())? {
            return Ok(None);
        }
        let connexion = Connection::open_with_flags(
            chemin,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|err| err.to_string())?;
        connexion
            .busy_timeout(Duration::from_secs(5))
            .map_err(|err| err.to_string())?;
        Ok(Some(Self(connexion)))
    }

    fn ecritures(&self) -> Result<u64, String> {
        // Base créée mais jamais préparée : aucune écriture n'a pu y être mise en file.
        let tables: i64 = self
            .0
            .query_row("SELECT count(*) FROM sqlite_master", [], |l| l.get(0))
            .map_err(|err| err.to_string())?;
        if tables == 0 {
            return Ok(0);
        }
        let lignes: i64 = self
            .0
            .query_row("SELECT count(*) FROM ps_crud", [], |l| l.get(0))
            .map_err(|err| err.to_string())?;
        u64::try_from(lignes).map_err(|err| err.to_string())
    }

    /// Dossier d'un document de la base ; `None` s'il n'y est pas ou ne se lit pas.
    pub fn dossier(&self, document_id: &str) -> Option<String> {
        self.0
            .query_row(
                "SELECT dossier_id FROM documents WHERE id = ?1",
                [document_id],
                |l| l.get(0),
            )
            .ok()
            .flatten()
    }

    pub fn scellement(&self, document_id: &str, empreinte: &str) -> Result<Scellement, String> {
        let (versions, numero): (i64, Option<i64>) = self
            .0
            .query_row(
                "SELECT count(*), max(CASE WHEN lower(empreinte) = ?2 THEN numero END)
                 FROM document_versions WHERE document_id = ?1",
                [document_id, empreinte],
                |l| Ok((l.get(0)?, l.get(1)?)),
            )
            .map_err(|err| err.to_string())?;
        Ok(match (versions, numero) {
            (0, _) => Scellement::DocumentInconnu,
            (_, None) => Scellement::ContenuInconnu,
            (_, Some(numero)) => Scellement::Version(numero),
        })
    }
}

/// Nombre de modifications que ce poste est seul à détenir. Une lecture impossible est une erreur, jamais 0.
pub fn compter(lieux: &LieuxPoste) -> Result<u64, String> {
    // Des données déplacées dans `a-effacer` passeraient pour absentes.
    if effacement::inacheve(lieux) {
        return Err(effacement::MESSAGE_INACHEVE.to_owned());
    }
    let ecritures = match BaseLue::ouvrir(&lieux.base())? {
        Some(base) => base.ecritures()?,
        None => {
            // Un journal sans sa base peut contenir des écritures que plus rien ne sait lire.
            for fichier in lieux.fichiers_base() {
                if fichier.try_exists().map_err(|err| err.to_string())? {
                    return Err("la base locale est incomplète".to_owned());
                }
            }
            0
        }
    };
    let documents = references::non_renvoyes(lieux)?.len();
    Ok(ecritures + u64::try_from(documents).map_err(|err| err.to_string())?)
}

/// Bases des tests, préparées et remplies par le vrai SDK : chaque version écrite est aussi une écriture en file.
#[cfg(test)]
pub mod essais {
    use powersync::env::PowerSyncEnvironment;
    use powersync::schema::{Column, Schema, Table};
    use powersync::{ConnectionPool, PowerSyncDatabase};
    use std::path::Path;

    pub fn base_aux_tables(chemin: &Path, tables: Vec<Table>) -> PowerSyncDatabase {
        PowerSyncEnvironment::powersync_auto_extension().expect("extension");
        let schema = Schema {
            tables,
            ..Schema::default()
        };
        PowerSyncDatabase::new(
            PowerSyncEnvironment::custom(
                reqwest::Client::new(),
                ConnectionPool::open(chemin).expect("réserve"),
                PowerSyncEnvironment::tokio(),
            ),
            schema,
        )
    }

    /// Rend la base encore ouverte : la laisser tomber la ferme.
    pub fn base_du_sdk(chemin: &Path, versions: &[(&str, i64, &str)]) -> PowerSyncDatabase {
        let base = base_aux_tables(
            chemin,
            vec![Table::create(
                "document_versions",
                vec![
                    Column::text("document_id"),
                    Column::integer("numero"),
                    Column::text("empreinte"),
                ],
                |_| {},
            )],
        );
        futures_lite::future::block_on(async {
            let ecrivain = base.writer().await.expect("écriture");
            for (document_id, numero, empreinte) in versions {
                ecrivain
                    .execute(
                        "INSERT INTO document_versions (id, document_id, numero, empreinte)
                         VALUES (?1, ?2, ?3, ?4)",
                        rusqlite::params![
                            format!("{document_id}-{numero}"),
                            document_id,
                            numero,
                            empreinte
                        ],
                    )
                    .expect("version");
            }
        });
        base
    }
}

#[cfg(test)]
mod tests {
    use super::essais::base_du_sdk;
    use super::*;
    use crate::lieux::essais::{ecrire, Dossier};

    const DOCUMENT: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    #[test]
    fn sans_base_ni_cache_rien_n_est_en_attente() {
        assert_eq!(compter(&Dossier::nouveau().lieux("p")), Ok(0));
    }

    #[test]
    fn une_base_illisible_n_est_jamais_zero() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("p");
        ecrire(&lieux.base(), &[0x5A; 4096]);
        assert!(compter(&lieux).is_err());
    }

    #[test]
    fn un_journal_sans_base_n_est_jamais_zero() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("p");
        ecrire(&lieux.fichiers_base()[1], b"journal");
        assert!(compter(&lieux).is_err());
    }

    #[test]
    fn une_base_sans_file_reconnaissable_n_est_jamais_zero() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("p");
        ecrire(&lieux.base(), b"");
        assert_eq!(compter(&lieux), Ok(0), "base vide, jamais préparée");
        std::fs::remove_file(lieux.base()).expect("retrait");
        Connection::open(lieux.base())
            .and_then(|base| base.execute_batch("CREATE TABLE autre (id INTEGER)"))
            .expect("table");
        assert!(compter(&lieux).is_err());
    }

    #[tokio::test]
    async fn compte_la_file_du_sdk_base_ouverte_puis_fermee() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("p");
        drop(base_du_sdk(&lieux.base(), &[]));
        assert_eq!(compter(&lieux), Ok(0), "base préparée, file vide");
        let sdk = base_du_sdk(&lieux.base(), &[(DOCUMENT, 1, "aa"), (DOCUMENT, 2, "bb")]);
        assert_eq!(compter(&lieux), Ok(2), "base tenue par le SDK");
        drop(sdk);
        assert_eq!(compter(&lieux), Ok(2), "base fermée");
    }

    #[tokio::test]
    async fn le_scellement_distingue_document_et_contenu() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("p");
        drop(base_du_sdk(
            &lieux.base(),
            &[(DOCUMENT, 1, "aa"), (DOCUMENT, 4, "AA")],
        ));
        let lue = BaseLue::ouvrir(&lieux.base())
            .expect("base")
            .expect("présente");
        assert_eq!(lue.scellement(DOCUMENT, "aa"), Ok(Scellement::Version(4)));
        assert_eq!(
            lue.scellement(DOCUMENT, "bb"),
            Ok(Scellement::ContenuInconnu)
        );
        assert_eq!(
            lue.scellement("autre", "aa"),
            Ok(Scellement::DocumentInconnu)
        );
    }

    #[test]
    fn un_fichier_annexe_n_est_pas_une_modification_a_envoyer() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("p");
        let octets = b"v1";
        let mut reference = references::Reference {
            nom: "note.docx".to_owned(),
            ..Default::default()
        };
        reference.sceller("note.docx", references::empreinte(octets), Some(1));
        references::ecrire(&lieux, DOCUMENT, reference).expect("référence");
        let repertoire = lieux.cache_documents().join(DOCUMENT);
        ecrire(&repertoire.join("note.docx"), octets);
        ecrire(&repertoire.join("note.pdf"), b"export");
        assert_eq!(compter(&lieux), Ok(0));
        let annexes = references::annexes(&lieux).expect("annexes");
        assert_eq!(annexes.len(), 1);
        assert_eq!(annexes[0].document_id, DOCUMENT);
        assert_eq!(annexes[0].nom, "note.pdf");
    }

    #[tokio::test]
    async fn additionne_les_ecritures_et_les_documents_modifies() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("p");
        drop(base_du_sdk(&lieux.base(), &[(DOCUMENT, 1, "aa")]));
        ecrire(
            &lieux.cache_documents().join(DOCUMENT).join("note.docx"),
            b"x",
        );
        assert_eq!(compter(&lieux), Ok(2));
    }
}
