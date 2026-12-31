//! Empreintes de référence des documents du cache : elles disent si un document du poste a été renvoyé à l'instance.
//! Elles vivent hors du répertoire du document, une par document, et survivent au redémarrage.
//! La référence dit aussi quels fichiers du répertoire sont le document. Les autres (PDF exporté, sauvegarde de
//! l'éditeur, « Enregistrer sous ») sont des fichiers annexes : jamais ouverts, surveillés, renvoyés ni remplacés.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::document_cache::uuid_document;
use crate::effacement;
use crate::lieux::{ecrire_atomique, LieuxPoste};
use crate::non_envoyees::{BaseLue, Scellement};

const VERSION: u32 = 1;

/// Contenu connu de l'instance, et la version dont le fichier est issu si elle est connue.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Scellee {
    pub empreinte: String,
    pub numero: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reference {
    pub v: u32,
    /// Fichier courant du document.
    pub nom: String,
    /// Contenu connu de l'instance, par nom de fichier : un ancien nom encore ouvert dans un éditeur reste suivi.
    pub scellees: BTreeMap<String, Scellee>,
    /// Contenus écrits par l'application et pas encore scellés : aucune saisie n'y est perdue si on les remplace.
    pub posees: Vec<String>,
    /// Version préparée sur l'instance dont le scellement n'est pas confirmé.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub envoi: Option<EnvoiPrepare>,
    /// Dossier du document, relevé tant que la base locale le connaît. Une fois le document sorti de la base, c'est lui
    /// qui dit si l'utilisateur en a perdu l'accès ou si l'instance ne connaît plus le document.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dossier: Option<String>,
}

/// Envoi commencé : si la réponse au scellement s'est perdue, c'est ce numéro qu'il faut redemander, pas une version de
/// plus issue de la même base.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvoiPrepare {
    pub numero: i64,
    pub empreinte: String,
}

impl Reference {
    pub fn scellee(&self, nom: &str) -> Option<&Scellee> {
        self.scellees
            .iter()
            .find(|(connu, _)| meme_nom(connu, nom))
            .map(|(_, scellee)| scellee)
    }

    pub fn sceller(&mut self, nom: &str, empreinte: String, numero: Option<i64>) {
        self.scellees.retain(|connu, _| !meme_nom(connu, nom));
        self.scellees
            .insert(nom.to_owned(), Scellee { empreinte, numero });
    }

    /// Ce nom de fichier est celui du document, ou l'un de ses anciens noms.
    pub fn connait(&self, nom: &str) -> bool {
        meme_nom(&self.nom, nom) || self.scellee(nom).is_some()
    }

    /// Noms de fichier du document.
    pub fn noms(&self) -> Vec<String> {
        let mut noms = vec![self.nom.clone()];
        noms.extend(self.scellees.keys().cloned());
        noms
    }
}

/// Windows et macOS ne distinguent pas la casse des noms de fichier.
pub fn meme_nom(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

/// Document du poste dont l'instance n'a pas le contenu.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DocumentNonRenvoye {
    pub document_id: String,
    pub nom: String,
    /// Version sur laquelle repose la modification, si elle est connue.
    pub base_numero: Option<i64>,
    pub envoi: Option<EnvoiPrepare>,
}

/// Document du cache dont l'instance a eu le contenu. `dossier_id` absent : jamais vu dans la base locale.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DocumentRecu {
    pub document_id: String,
    pub nom: String,
    pub dossier_id: Option<String>,
}

/// Fichier que l'utilisateur a mis à côté d'un document du cache : il n'est envoyé nulle part.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FichierAnnexe {
    pub document_id: String,
    pub nom: String,
}

/// Du plus urgent au moins urgent à renvoyer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Contenu {
    Modifie,
    /// Écrit par l'application, pas encore scellé.
    Pose,
    Renvoye,
}

struct Juge {
    chemin: PathBuf,
    contenu: Contenu,
    empreinte: String,
}

/// État des fichiers d'un document avant son remplacement.
pub struct Examen {
    /// Modification pas encore renvoyée : le document ne doit pas être remplacé.
    pub a_garder: Option<PathBuf>,
    /// Fichiers du document, avec l'empreinte sur laquelle porte ce jugement.
    pub juges: Vec<(PathBuf, String)>,
}

pub fn empreinte(octets: &[u8]) -> String {
    Sha256::digest(octets)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn empreinte_fichier(chemin: &Path) -> Result<String, String> {
    let mut fichier = std::fs::File::open(chemin).map_err(|err| err.to_string())?;
    let mut calcul = Sha256::new();
    std::io::copy(&mut fichier, &mut calcul).map_err(|err| err.to_string())?;
    Ok(calcul
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// Fichiers de travail des éditeurs : jamais un document. Même règle que `filtreTemporaire.ts`, plus LibreOffice et macOS.
pub fn est_fichier_temporaire(nom: &str) -> bool {
    let bas = nom.to_lowercase();
    nom.starts_with("~$")
        || nom.starts_with(".~lock.")
        || nom == ".DS_Store"
        || bas.ends_with(".tmp")
        || bas.ends_with(".asd")
        || nom.contains("AutoRecovery")
}

fn chemin_reference(lieux: &LieuxPoste, document_id: &str) -> Result<PathBuf, String> {
    let id = uuid_document(document_id)?;
    Ok(lieux.references().join(format!("{id}.json")))
}

/// Référence absente, illisible ou d'un autre format : `None`, donc un document tenu pour non renvoyé.
pub fn lire(lieux: &LieuxPoste, document_id: &str) -> Option<Reference> {
    let octets = std::fs::read(chemin_reference(lieux, document_id).ok()?).ok()?;
    serde_json::from_slice::<Reference>(&octets)
        .ok()
        .filter(|r| r.v == VERSION)
}

pub fn ecrire(
    lieux: &LieuxPoste,
    document_id: &str,
    mut reference: Reference,
) -> Result<(), String> {
    reference.v = VERSION;
    let base = BaseLue::ouvrir(&lieux.base()).ok().flatten();
    reference.dossier = base
        .and_then(|b| b.dossier(document_id))
        .or(reference.dossier)
        .or_else(|| lire(lieux, document_id)?.dossier);
    let octets = serde_json::to_vec(&reference).map_err(|err| err.to_string())?;
    ecrire_atomique(&chemin_reference(lieux, document_id)?, &octets)
}

/// Fichiers présents dans le répertoire du document, annexes comprises, sans les fichiers de travail des éditeurs.
fn fichiers(lieux: &LieuxPoste, document_id: &str) -> Result<Vec<PathBuf>, String> {
    let dossier = lieux.cache_documents().join(uuid_document(document_id)?);
    let entrees = match std::fs::read_dir(&dossier) {
        Ok(entrees) => entrees,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.to_string()),
    };
    let mut trouves = Vec::new();
    for entree in entrees {
        let chemin = entree.map_err(|err| err.to_string())?.path();
        if chemin.is_file() && !est_fichier_temporaire(&nom(&chemin)) {
            trouves.push(chemin);
        }
    }
    trouves.sort();
    Ok(trouves)
}

pub fn nom(chemin: &Path) -> String {
    chemin
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Fichiers qui sont le document : les noms tenus par la référence ; sans référence, le nom `attendu`.
/// Sans l'un ni l'autre (cache d'avant les références), le doute les garde tous.
fn fichiers_du_document(
    lieux: &LieuxPoste,
    document_id: &str,
    reference: Option<&Reference>,
    attendu: Option<&str>,
) -> Result<Vec<PathBuf>, String> {
    let mut presents = fichiers(lieux, document_id)?;
    presents.retain(|chemin| match (reference, attendu) {
        (Some(r), _) => r.connait(&nom(chemin)),
        (None, Some(attendu)) => meme_nom(attendu, &nom(chemin)),
        (None, None) => true,
    });
    Ok(presents)
}

fn juger(
    base: Option<&BaseLue>,
    reference: Option<&Reference>,
    document_id: &str,
    chemin: PathBuf,
) -> Result<Juge, String> {
    let empreinte = empreinte_fichier(&chemin)?;
    let scellee = reference.and_then(|r| r.scellee(&nom(&chemin)));
    let contenu = if scellee.is_some_and(|s| s.empreinte == empreinte)
        || scelle_depuis(base, scellee, document_id, &empreinte)?
    {
        Contenu::Renvoye
    } else if reference.is_some_and(|r| r.posees.contains(&empreinte)) {
        Contenu::Pose
    } else {
        Contenu::Modifie
    };
    Ok(Juge {
        chemin,
        contenu,
        empreinte,
    })
}

/// La base synchronisée connaît ce contenu, scellé après la version dont le fichier est issu. Une version plus ancienne
/// ne compte pas : revenir à un texte antérieur est une modification à renvoyer.
fn scelle_depuis(
    base: Option<&BaseLue>,
    scellee: Option<&Scellee>,
    document_id: &str,
    empreinte: &str,
) -> Result<bool, String> {
    let Some(base) = base else { return Ok(false) };
    let Scellement::Version(numero) = base.scellement(document_id, empreinte)? else {
        return Ok(false);
    };
    Ok(scellee.is_none_or(|s| s.numero.is_some_and(|connu| numero > connu)))
}

/// Une base illisible ne prouve aucun renvoi : le fichier est alors jugé sans elle, donc tenu pour modifié.
fn juger_sans_faute_de_base(
    base: Option<&BaseLue>,
    reference: Option<&Reference>,
    document_id: &str,
    chemin: PathBuf,
) -> Result<Juge, String> {
    juger(base, reference, document_id, chemin.clone())
        .or_else(|_| juger(None, reference, document_id, chemin))
}

/// Le fichier du document dont il faut s'occuper : modifié, sinon jamais scellé, sinon le courant de la référence.
/// Seule règle de choix : le nom annoncé, les octets lus, la surveillance et le scellement désignent le même fichier.
fn choisir<'a>(juges: &'a [Juge], reference: Option<&Reference>) -> Option<&'a Juge> {
    juges.iter().min_by_key(|j| {
        let courant = reference.is_some_and(|r| meme_nom(&r.nom, &nom(&j.chemin)));
        (j.contenu, !courant)
    })
}

/// Juge les fichiers du document avant de les remplacer par `nom_attendu`.
pub fn examiner(
    lieux: &LieuxPoste,
    document_id: &str,
    nom_attendu: &str,
) -> Result<Examen, String> {
    let reference = lire(lieux, document_id);
    let base = BaseLue::ouvrir(&lieux.base()).ok().flatten();
    let juges = fichiers_du_document(lieux, document_id, reference.as_ref(), Some(nom_attendu))?
        .into_iter()
        .map(|c| juger_sans_faute_de_base(base.as_ref(), reference.as_ref(), document_id, c))
        .collect::<Result<Vec<_>, _>>()?;
    // Copie de travail au contenu inconnu d'un objet que la base ne connaît pas comme document (modèle du cabinet) :
    // elle n'est jamais éditée sur place.
    let hors_documents = reference
        .as_ref()
        .is_none_or(|r| r.scellees.is_empty() && r.posees.is_empty())
        && base.as_ref().is_some_and(|b| {
            b.scellement(document_id, "").ok() == Some(Scellement::DocumentInconnu)
        });
    let a_garder = choisir(&juges, reference.as_ref())
        .filter(|j| j.contenu == Contenu::Modifie && !hors_documents)
        .map(|j| j.chemin.clone());
    Ok(Examen {
        a_garder,
        juges: juges.into_iter().map(|j| (j.chemin, j.empreinte)).collect(),
    })
}

/// Fichier du document dont le contenu n'est pas dans `reference.posees` : il a été enregistré depuis son examen.
pub fn enregistre_depuis(
    lieux: &LieuxPoste,
    document_id: &str,
    reference: &Reference,
) -> Result<Option<PathBuf>, String> {
    for chemin in fichiers_du_document(lieux, document_id, Some(reference), None)? {
        if !reference.posees.contains(&empreinte_fichier(&chemin)?) {
            return Ok(Some(chemin));
        }
    }
    Ok(None)
}

/// Dernière version connue de la base qui a ce contenu.
pub fn numero_connu(lieux: &LieuxPoste, document_id: &str, empreinte: &str) -> Option<i64> {
    let base = BaseLue::ouvrir(&lieux.base()).ok().flatten()?;
    match base.scellement(document_id, empreinte) {
        Ok(Scellement::Version(numero)) => Some(numero),
        _ => None,
    }
}

fn empreinte_valide(empreinte: &str) -> Result<String, String> {
    let empreinte = empreinte.trim().to_ascii_lowercase();
    if empreinte.len() == 64 && empreinte.bytes().all(|c| c.is_ascii_hexdigit()) {
        Ok(empreinte)
    } else {
        Err("empreinte invalide".to_owned())
    }
}

/// Retient la version préparée avant le dépôt de son contenu.
pub fn noter_envoi(
    lieux: &LieuxPoste,
    document_id: &str,
    empreinte: &str,
    numero: i64,
) -> Result<(), String> {
    let empreinte = empreinte_valide(empreinte)?;
    let mut reference = lire(lieux, document_id)
        .ok_or_else(|| "document sans référence dans le cache".to_owned())?;
    reference.envoi = Some(EnvoiPrepare { numero, empreinte });
    ecrire(lieux, document_id, reference)
}

/// L'instance a scellé ce contenu : il devient la référence du fichier qui l'a, à défaut du fichier courant.
/// Un fichier modifié depuis reste non renvoyé. Une réponse tardive ne ramène pas le document à une version antérieure.
pub fn marquer_scelle(
    lieux: &LieuxPoste,
    document_id: &str,
    empreinte_scellee: &str,
    numero: Option<i64>,
) -> Result<(), String> {
    let empreinte_scellee = empreinte_valide(empreinte_scellee)?;
    let mut courant = fichier_courant(lieux, document_id)?
        .ok_or_else(|| "document absent du cache".to_owned())?;
    let reference = lire(lieux, document_id);
    let a_ce_contenu = |c: &PathBuf| empreinte_fichier(c).is_ok_and(|e| e == empreinte_scellee);
    if !a_ce_contenu(&courant) {
        // La base a pu annoncer cette version avant l'appel : le fichier scellé n'est alors plus le courant.
        let presents = fichiers_du_document(lieux, document_id, reference.as_ref(), None)?;
        if let Some(scelle) = presents.into_iter().find(a_ce_contenu) {
            courant = scelle;
        }
    }
    let mut reference = reference.unwrap_or_default();
    let connu = reference.scellee(&nom(&courant)).and_then(|s| s.numero);
    if numero.is_some() && numero < connu {
        return Ok(());
    }
    reference.nom = nom(&courant);
    reference.sceller(&nom(&courant), empreinte_scellee, numero);
    reference.posees.clear();
    reference.envoi = None;
    ecrire(lieux, document_id, reference)
}

/// Fichier courant du document, choisi par `choisir` s'il y en a plusieurs. Une annexe ne l'est jamais.
pub fn fichier_courant(lieux: &LieuxPoste, document_id: &str) -> Result<Option<PathBuf>, String> {
    let reference = lire(lieux, document_id);
    let mut presents = fichiers_du_document(lieux, document_id, reference.as_ref(), None)?;
    if presents.len() < 2 {
        return Ok(presents.pop());
    }
    let id = uuid_document(document_id)?;
    let base = BaseLue::ouvrir(&lieux.base()).ok().flatten();
    let juges = presents
        .into_iter()
        .map(|c| juger_sans_faute_de_base(base.as_ref(), reference.as_ref(), &id, c))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(choisir(&juges, reference.as_ref()).map(|j| j.chemin.clone()))
}

/// Documents qui ont un répertoire dans le cache. Un effacement inachevé a pu en déplacer : c'est une erreur, jamais
/// une liste vide.
fn documents_du_cache(lieux: &LieuxPoste) -> Result<Vec<String>, String> {
    if effacement::inacheve(lieux) {
        return Err(effacement::MESSAGE_INACHEVE.to_owned());
    }
    let entrees = match std::fs::read_dir(lieux.cache_documents()) {
        Ok(entrees) => entrees,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.to_string()),
    };
    let mut documents = Vec::new();
    for entree in entrees {
        let entree = entree.map_err(|err| err.to_string())?;
        if let Ok(document_id) = uuid_document(&entree.file_name().to_string_lossy()) {
            documents.push(document_id);
        }
    }
    documents.sort();
    Ok(documents)
}

/// Documents du cache dont l'instance a eu le contenu. Sans référence (cache d'avant elles), le doute les compte. Note au
/// passage le dossier des références qui ne l'ont pas : cache d'une version antérieure, import dont la ligne arrive.
pub fn recus(lieux: &LieuxPoste) -> Result<Vec<DocumentRecu>, String> {
    let documents = documents_du_cache(lieux)?;
    if documents.is_empty() {
        return Ok(Vec::new());
    }
    let base = BaseLue::ouvrir(&lieux.base()).ok().flatten();
    let mut trouves = Vec::new();
    for document_id in documents {
        let connu = base.as_ref().and_then(|b| b.dossier(&document_id));
        let (nom, dossier_id) = match lire(lieux, &document_id) {
            Some(reference) if reference.scellees.is_empty() => continue,
            Some(reference) => {
                let (nom, note) = (reference.nom.clone(), reference.dossier.clone());
                if note.is_none() && connu.is_some() {
                    ecrire(lieux, &document_id, reference)?;
                }
                (nom, connu.or(note))
            }
            None => (
                fichiers(lieux, &document_id)?
                    .first()
                    .map(|chemin| nom(chemin))
                    .unwrap_or_default(),
                connu,
            ),
        };
        trouves.push(DocumentRecu {
            document_id,
            nom,
            dossier_id,
        });
    }
    Ok(trouves)
}

/// Efface le document du cache, avec ses fichiers annexes et sa référence. Rend son nom s'il portait une modification
/// pas encore renvoyée. Un fichier tenu par un autre programme est une erreur : la référence reste, pour y revenir.
pub fn retirer(lieux: &LieuxPoste, document_id: &str) -> Result<Option<String>, String> {
    let id = uuid_document(document_id)?;
    let nom = non_renvoye(lieux, &id)?.map(|document| document.nom);
    match std::fs::remove_dir_all(lieux.cache_documents().join(&id)) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err.to_string()),
        _ => {}
    }
    match std::fs::remove_file(chemin_reference(lieux, &id)?) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err.to_string()),
        _ => Ok(nom),
    }
}

/// Documents du cache dont l'instance n'a pas le contenu : modifiés, ou jamais scellés. Le nom est celui du fichier
/// que `fichier_courant` rend.
pub fn non_renvoyes(lieux: &LieuxPoste) -> Result<Vec<DocumentNonRenvoye>, String> {
    let documents = documents_du_cache(lieux)?;
    if documents.is_empty() {
        return Ok(Vec::new());
    }
    let base = BaseLue::ouvrir(&lieux.base())?;
    let mut trouves = Vec::new();
    for document_id in documents {
        trouves.extend(non_renvoye_selon(lieux, base.as_ref(), document_id)?);
    }
    Ok(trouves)
}

/// Même règle que `non_renvoyes`, pour un seul document. `None` s'il est renvoyé ou absent du cache.
pub fn non_renvoye(
    lieux: &LieuxPoste,
    document_id: &str,
) -> Result<Option<DocumentNonRenvoye>, String> {
    if effacement::inacheve(lieux) {
        return Err(effacement::MESSAGE_INACHEVE.to_owned());
    }
    let base = BaseLue::ouvrir(&lieux.base())?;
    non_renvoye_selon(lieux, base.as_ref(), uuid_document(document_id)?)
}

fn non_renvoye_selon(
    lieux: &LieuxPoste,
    base: Option<&BaseLue>,
    document_id: String,
) -> Result<Option<DocumentNonRenvoye>, String> {
    let reference = lire(lieux, &document_id);
    let juges = fichiers_du_document(lieux, &document_id, reference.as_ref(), None)?
        .into_iter()
        .map(|c| juger(base, reference.as_ref(), &document_id, c))
        .collect::<Result<Vec<_>, _>>()?;
    let Some(choisi) = choisir(&juges, reference.as_ref()) else {
        return Ok(None);
    };
    if choisi.contenu == Contenu::Renvoye {
        return Ok(None);
    }
    let nom = nom(&choisi.chemin);
    Ok(Some(DocumentNonRenvoye {
        base_numero: reference
            .as_ref()
            .and_then(|r| r.scellee(&nom))
            .and_then(|s| s.numero),
        envoi: reference.and_then(|r| r.envoi),
        document_id,
        nom,
    }))
}

/// Fichiers annexes du cache : l'effacement les emporte alors que `non_renvoyes` ne les compte pas.
pub fn annexes(lieux: &LieuxPoste) -> Result<Vec<FichierAnnexe>, String> {
    let mut trouvees = Vec::new();
    for document_id in documents_du_cache(lieux)? {
        let Some(reference) = lire(lieux, &document_id) else {
            continue;
        };
        for chemin in fichiers(lieux, &document_id)? {
            let nom = nom(&chemin);
            if !reference.connait(&nom) {
                trouvees.push(FichierAnnexe {
                    document_id: document_id.clone(),
                    nom,
                });
            }
        }
    }
    Ok(trouvees)
}
