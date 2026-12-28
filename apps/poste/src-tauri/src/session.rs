//! Session du poste. Une seule entrée du trousseau porte l'adresse, le jeton de rafraîchissement, le vérificateur
//! du mot de passe, le compteur d'échecs et le verrou ; `identite-poste.json` dit à quel compte est la base.
//! Aucun jeton ni vérificateur n'est rendu à l'interface ni journalisé.

use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use argon2::Argon2;
use password_hash::phc::PasswordHash;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::document_cache::rouvrir_cache;
use crate::effacement;
use crate::jeton::{compte_du_jeton, demander_acces, EchecJeton};
use crate::lieux::{ecrire_atomique, LieuxPoste};
use crate::non_envoyees;
use crate::powersync_connect::{arreter_si, EtatSynchro};
use crate::references::empreinte;
use crate::trousseau::{Coffre, CoffreSysteme, Compte, TAILLE_MAX_ENTREE};

const VERSION: u32 = 1;
pub const ECHECS_MAX: u32 = 5;

/// Chaque lecture suivie d'une écriture de l'entrée se fait sous ce verrou.
static VERROU: Mutex<()> = Mutex::new(());

/// Empreintes des jetons que l'instance a refusés et que le trousseau n'a laissé ni supprimer ni marquer : ils n'ouvrent
/// plus rien jusqu'à l'arrêt de l'application.
static JETONS_REFUSES: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Ouverture, effacement et reprise d'un effacement s'excluent : la reprise prendrait un déplacement en cours
/// pour un effacement interrompu.
pub static OPERATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn verrou() -> MutexGuard<'static, ()> {
    VERROU.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Contenu de l'entrée. Pas de `Debug` : il porte des secrets.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entree {
    v: u32,
    instance: String,
    jeton: String,
    verificateur: String,
    echecs: u32,
    verrouille: bool,
    /// L'instance a refusé le jeton, et le trousseau n'a pas voulu supprimer l'entrée.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    refuse: bool,
}

/// Compte auquel appartient la base de ce poste.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Identite {
    v: u32,
    instance: String,
    cabinet_id: String,
    utilisateur_id: String,
}

/// Refus rendus à l'interface, sous forme de codes stables.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Refus {
    ChampVide,
    InstanceInvalide,
    /// Une session existe déjà, verrouillée ou non : il faut la fermer d'abord.
    SessionExistante,
    SessionFermee,
    SessionVerrouillee,
    /// L'instance a répondu 401.
    JetonRefuse,
    /// Panne, délai dépassé ou réponse inattendue : rien n'est changé.
    Indisponible,
    Trousseau,
    Fichiers,
    EntreeTropLongue,
    EffacementInacheve,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Etat {
    Absente,
    Illisible,
    EffacementInacheve,
    Verrouillee,
    Ouverte,
}

/// Pourquoi la session vient d'être fermée au moment de la lecture.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Motif {
    TropDEchecs,
    /// L'instance a refusé le jeton de cette entrée, que le trousseau n'a pas laissé supprimer.
    JetonRefuse,
    /// L'entrée, l'identité et la base ne désignent pas le même compte.
    IdentiteDifferente,
    /// Un effacement interrompu vient d'être achevé.
    EffacementAcheve,
    /// Les données sont effacées ; seule l'entrée du trousseau reste à supprimer.
    EffacementResteTrousseau,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct EtatSession {
    pub etat: Etat,
    pub motif: Option<Motif>,
    pub message: Option<String>,
    pub instance: Option<String>,
    pub cabinet_id: Option<String>,
    pub utilisateur_id: Option<String>,
    pub base_presente: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "resultat", rename_all = "snake_case")]
pub enum Ouverture {
    Ouverte,
    /// Les données du poste sont à un autre compte : rien n'a été rangé.
    AutreCompte {
        connu: bool,
        /// `None` si le nombre n'a pas pu être lu : jamais 0 par défaut.
        non_envoyees: Option<u64>,
    },
}

/// Réponse de `ouvrir_session`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct ReponseOuverture {
    #[serde(flatten)]
    ouverture: Ouverture,
    /// Un effacement vient d'être achevé : la page garde en mémoire les données effacées et doit être rechargée.
    effacement_acheve: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "resultat", rename_all = "snake_case")]
pub enum Deverrouillage {
    Ouverte,
    Vide,
    Refus { restants: u32 },
    Fermee,
}

enum Lecture<T> {
    Absente,
    /// Lue, mais d'un format inconnu.
    Invalide,
    /// Le système a refusé la lecture : l'état réel est inconnu.
    Refusee,
    Presente(T),
}

/// Session telle que l'entrée et l'identité la décrivent ensemble.
enum Examen {
    Absente,
    Illisible,
    /// L'entrée existe mais ne vaut plus session.
    Perimee(Motif),
    Presente(Entree, Identite),
}

fn lire_entree(coffre: &dyn Coffre) -> Lecture<Entree> {
    match coffre.lire(Compte::Session) {
        Err(_) => Lecture::Refusee,
        Ok(None) => Lecture::Absente,
        Ok(Some(octets)) => match serde_json::from_slice::<Entree>(&octets) {
            Ok(e) if e.v == VERSION && !e.jeton.is_empty() && !e.instance.is_empty() => {
                Lecture::Presente(e)
            }
            _ => Lecture::Invalide,
        },
    }
}

fn ecrire_entree(coffre: &dyn Coffre, entree: &Entree) -> Result<(), Refus> {
    let octets = serde_json::to_vec(entree).map_err(|_| Refus::Trousseau)?;
    if octets.len() > TAILLE_MAX_ENTREE {
        return Err(Refus::EntreeTropLongue);
    }
    coffre
        .ecrire(Compte::Session, &octets)
        .map_err(|_| Refus::Trousseau)
}

fn lire_identite(chemin: &Path) -> Lecture<Identite> {
    match std::fs::read(chemin) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Lecture::Absente,
        Err(_) => Lecture::Refusee,
        Ok(octets) => match serde_json::from_slice::<Identite>(&octets) {
            Ok(identite) if identite.v == VERSION => Lecture::Presente(identite),
            _ => Lecture::Invalide,
        },
    }
}

fn jetons_refuses() -> MutexGuard<'static, Vec<String>> {
    JETONS_REFUSES
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

fn refuse_en_memoire(jeton: &str) -> bool {
    let refuses = jetons_refuses();
    !refuses.is_empty() && refuses.contains(&empreinte(jeton.as_bytes()))
}

fn examiner(lieux: &LieuxPoste, coffre: &dyn Coffre) -> Examen {
    let entree = match lire_entree(coffre) {
        Lecture::Absente => return Examen::Absente,
        Lecture::Invalide | Lecture::Refusee => return Examen::Illisible,
        Lecture::Presente(entree) => entree,
    };
    if entree.refuse || refuse_en_memoire(&entree.jeton) {
        return Examen::Perimee(Motif::JetonRefuse);
    }
    if entree.echecs >= ECHECS_MAX {
        return Examen::Perimee(Motif::TropDEchecs);
    }
    let identite = match lire_identite(&lieux.identite()) {
        Lecture::Refusee => return Examen::Illisible,
        Lecture::Absente | Lecture::Invalide => {
            return Examen::Perimee(Motif::IdentiteDifferente);
        }
        Lecture::Presente(identite) => identite,
    };
    let compte = Some((identite.cabinet_id.clone(), identite.utilisateur_id.clone()));
    if identite.instance != entree.instance || compte_du_jeton(&entree.jeton) != compte {
        return Examen::Perimee(Motif::IdentiteDifferente);
    }
    Examen::Presente(entree, identite)
}

/// Adresse d'instance comparable : schéma et hôte en minuscules, port par défaut et barre finale retirés.
pub fn normaliser_instance(instance: &str) -> Result<String, Refus> {
    let url = reqwest::Url::parse(instance.trim()).map_err(|_| Refus::InstanceInvalide)?;
    let acceptable = matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    if !acceptable {
        return Err(Refus::InstanceInvalide);
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

fn calculer_verificateur(mot_de_passe: &str) -> Result<String, Refus> {
    Argon2::default()
        .hash_password(mot_de_passe.as_bytes())
        .map(|empreinte| empreinte.to_string())
        .map_err(|_| Refus::Trousseau)
}

fn verifier(mot_de_passe: &str, verificateur: &str) -> bool {
    PasswordHash::new(verificateur).is_ok_and(|attendu| {
        Argon2::default()
            .verify_password(mot_de_passe.as_bytes(), &attendu)
            .is_ok()
    })
}

/// État de la session, seule source de l'écran affiché. Une entrée périmée est supprimée ici ; les données restent.
pub fn etat(lieux: &LieuxPoste, coffre: &dyn Coffre) -> EtatSession {
    let _verrou = verrou();
    let mut rendu = EtatSession {
        etat: Etat::Absente,
        motif: None,
        message: None,
        instance: None,
        cabinet_id: None,
        utilisateur_id: None,
        base_presente: lieux.donnees_presentes(),
    };
    if let Lecture::Presente(identite) = lire_identite(&lieux.identite()) {
        rendu.instance = Some(identite.instance);
    }
    // Ancien jeton rangé sans adresse : il ne sert plus. S'il reste, il n'ouvre rien.
    if let Err(err) = coffre.effacer(Compte::Refresh) {
        rendu.message = Some(format!("ancien jeton encore au trousseau : {err}"));
    }
    match examiner(lieux, coffre) {
        Examen::Absente => {}
        Examen::Illisible => rendu.etat = Etat::Illisible,
        Examen::Perimee(motif) => {
            rendu.motif = Some(motif);
            if let Err(err) = coffre.effacer(Compte::Session) {
                rendu.message = Some(format!("entrée périmée encore au trousseau : {err}"));
            }
        }
        Examen::Presente(entree, identite) => {
            rendu.etat = if entree.verrouille {
                Etat::Verrouillee
            } else {
                Etat::Ouverte
            };
            rendu.cabinet_id = Some(identite.cabinet_id);
            rendu.utilisateur_id = Some(identite.utilisateur_id);
        }
    }
    rendu
}

fn refuser_session_existante(coffre: &dyn Coffre, reste_d_effacement: bool) -> Result<(), Refus> {
    match lire_entree(coffre) {
        // L'entrée d'un poste effacé que le trousseau n'a pas voulu supprimer n'est plus une session.
        Lecture::Presente(_) if !reste_d_effacement => Err(Refus::SessionExistante),
        Lecture::Refusee => Err(Refus::Trousseau),
        _ => Ok(()),
    }
}

/// Ouvre la session après avoir fait reconnaître le jeton par l'instance. Rien n'est rangé avant ce contrôle, ni si
/// les données du poste sont à un autre compte.
pub async fn ouvrir(
    lieux: LieuxPoste,
    coffre: Arc<dyn Coffre>,
    instance: &str,
    jeton: String,
    mot_de_passe: String,
) -> Result<Ouverture, Refus> {
    if jeton.trim().is_empty() || mot_de_passe.is_empty() {
        return Err(Refus::ChampVide);
    }
    let instance = normaliser_instance(instance)?;
    let premier = Arc::clone(&coffre);
    let reste = effacement::reste_a_achever(&lieux);
    bloquant(move || refuser_session_existante(premier.as_ref(), reste)).await??;

    let acces = demander_acces(&instance, &jeton)
        .await
        .map_err(|echec| match echec {
            EchecJeton::Revoque => Refus::JetonRefuse,
            EchecJeton::Transitoire => Refus::Indisponible,
        })?;
    // Le compte vient du jeton que l'instance vient de délivrer ; le jeton rangé doit dire la même chose.
    let compte = compte_du_jeton(&acces).ok_or(Refus::Indisponible)?;
    if compte_du_jeton(&jeton).as_ref() != Some(&compte) {
        return Err(Refus::JetonRefuse);
    }
    let identite = Identite {
        v: VERSION,
        instance,
        cabinet_id: compte.0,
        utilisateur_id: compte.1,
    };
    bloquant(move || ranger(&lieux, coffre.as_ref(), identite, jeton, &mot_de_passe)).await?
}

fn ranger(
    lieux: &LieuxPoste,
    coffre: &dyn Coffre,
    identite: Identite,
    jeton: String,
    mot_de_passe: &str,
) -> Result<Ouverture, Refus> {
    let _verrou = verrou();
    refuser_session_existante(coffre, effacement::reste_a_achever(lieux))?;
    if lieux.donnees_presentes() {
        let connue = lire_identite(&lieux.identite());
        if !matches!(&connue, Lecture::Presente(i) if *i == identite) {
            return Ok(Ouverture::AutreCompte {
                connu: matches!(connue, Lecture::Presente(_)),
                non_envoyees: non_envoyees::compter(lieux).ok(),
            });
        }
    }
    let entree = Entree {
        v: VERSION,
        instance: identite.instance.clone(),
        jeton,
        verificateur: calculer_verificateur(mot_de_passe)?,
        echecs: 0,
        verrouille: false,
        refuse: false,
    };
    // Avant l'entrée : le reste d'un effacement supprimerait la nouvelle session au prochain démarrage.
    effacement::oublier_reste(lieux).map_err(|_| Refus::EffacementInacheve)?;
    coffre
        .effacer(Compte::Refresh)
        .map_err(|_| Refus::Trousseau)?;
    let octets = serde_json::to_vec(&identite).map_err(|_| Refus::Fichiers)?;
    ecrire_atomique(&lieux.identite(), &octets).map_err(|_| Refus::Fichiers)?;
    ecrire_entree(coffre, &entree)?;
    Ok(Ouverture::Ouverte)
}

/// Pose le verrou. Le compteur d'échecs n'est pas touché.
pub fn verrouiller(coffre: &dyn Coffre) -> Result<(), Refus> {
    let _verrou = verrou();
    match lire_entree(coffre) {
        Lecture::Presente(mut entree) => {
            entree.verrouille = true;
            ecrire_entree(coffre, &entree)
        }
        Lecture::Refusee => Err(Refus::Trousseau),
        Lecture::Absente | Lecture::Invalide => Err(Refus::SessionFermee),
    }
}

/// Contrôle le mot de passe, sans réseau. L'essai est compté avant la vérification : arrêter l'application ne le rend
/// pas gratuit.
pub fn deverrouiller(
    lieux: &LieuxPoste,
    coffre: &dyn Coffre,
    mot_de_passe: &str,
) -> Result<Deverrouillage, Refus> {
    deverrouiller_avec(lieux, coffre, mot_de_passe, verifier)
}

fn deverrouiller_avec(
    lieux: &LieuxPoste,
    coffre: &dyn Coffre,
    mot_de_passe: &str,
    verifier: impl FnOnce(&str, &str) -> bool,
) -> Result<Deverrouillage, Refus> {
    if mot_de_passe.is_empty() {
        return Ok(Deverrouillage::Vide);
    }
    let _verrou = verrou();
    let mut entree = match examiner(lieux, coffre) {
        Examen::Presente(entree, _) => entree,
        Examen::Illisible => return Err(Refus::Trousseau),
        Examen::Absente => return Ok(Deverrouillage::Fermee),
        Examen::Perimee(_) => {
            coffre
                .effacer(Compte::Session)
                .map_err(|_| Refus::Trousseau)?;
            return Ok(Deverrouillage::Fermee);
        }
    };
    entree.echecs += 1;
    ecrire_entree(coffre, &entree)?;
    if verifier(mot_de_passe, &entree.verificateur) {
        entree.echecs = 0;
        entree.verrouille = false;
        ecrire_entree(coffre, &entree)?;
        return Ok(Deverrouillage::Ouverte);
    }
    if entree.echecs >= ECHECS_MAX {
        // Si la suppression échoue, le compteur déjà écrit ferme quand même la session partout.
        let _ = coffre.effacer(Compte::Session);
        return Ok(Deverrouillage::Fermee);
    }
    Ok(Deverrouillage::Refus {
        restants: ECHECS_MAX - entree.echecs,
    })
}

/// Supprime le jeton, le vérificateur et l'ancienne entrée. La base, la file et le cache restent.
pub fn fermer(coffre: &dyn Coffre) -> Result<(), Refus> {
    supprimer_entrees(coffre).map_err(|_| Refus::Trousseau)
}

/// Supprime les entrées du trousseau sous `VERROU` : un essai de mot de passe en cours finit d'abord, il ne peut pas
/// recréer l'entrée ensuite.
pub fn supprimer_entrees(coffre: &dyn Coffre) -> Result<(), String> {
    let _verrou = verrou();
    let session = coffre.effacer(Compte::Session);
    let ancien = coffre.effacer(Compte::Refresh);
    session.and(ancien)
}

/// Entrée utilisable pour parler à l'instance : session ouverte, non verrouillée, du compte de la base.
fn session_active(lieux: &LieuxPoste, coffre: &dyn Coffre) -> Result<Entree, Refus> {
    match examiner(lieux, coffre) {
        Examen::Presente(entree, _) if entree.verrouille => Err(Refus::SessionVerrouillee),
        Examen::Presente(entree, _) => Ok(entree),
        Examen::Illisible => Err(Refus::Trousseau),
        Examen::Absente | Examen::Perimee(_) => Err(Refus::SessionFermee),
    }
}

/// Adresse de la session active. Un refus si la session est verrouillée, fermée, ou d'un autre compte que la base :
/// rien ne doit alors être envoyé ni reçu.
pub async fn instance_active(lieux: LieuxPoste, coffre: Arc<dyn Coffre>) -> Result<String, Refus> {
    bloquant(move || session_active(&lieux, coffre.as_ref()).map(|entree| entree.instance)).await?
}

/// Ferme la session si l'entrée contient encore le jeton que l'instance a refusé. Rend faux si une session a été rouverte
/// entre-temps : elle n'est pas touchée. L'entrée est supprimée, à défaut marquée refusée, à défaut écartée en mémoire :
/// un trousseau récalcitrant ne garde pas la session ouverte.
pub fn oublier_jeton_refuse(coffre: &dyn Coffre, refuse: &str) -> bool {
    let _verrou = verrou();
    let ferme = match lire_entree(coffre) {
        Lecture::Presente(mut entree) if entree.jeton == refuse => {
            coffre.effacer(Compte::Session).is_ok() || {
                entree.refuse = true;
                ecrire_entree(coffre, &entree).is_ok()
            }
        }
        // Entrée illisible pour l'instant : si elle revient avec ce jeton, elle n'ouvrira rien.
        Lecture::Refusee => false,
        _ => return false,
    };
    if !ferme {
        jetons_refuses().push(empreinte(refuse.as_bytes()));
    }
    true
}

/// Nouveau jeton d'accès, demandé à la seule adresse rangée avec le jeton.
/// `JetonRefuse` signifie que la session vient d'être fermée.
pub async fn renouveler(lieux: LieuxPoste, coffre: Arc<dyn Coffre>) -> Result<String, Refus> {
    let (l, c) = (lieux.clone(), Arc::clone(&coffre));
    let entree = bloquant(move || session_active(&l, c.as_ref())).await??;
    match demander_acces(&entree.instance, &entree.jeton).await {
        Ok(acces) => {
            // Session verrouillée, fermée ou remplacée pendant l'échange : la réponse n'est plus la sienne.
            let actuelle = bloquant(move || session_active(&lieux, coffre.as_ref())).await??;
            if actuelle.jeton == entree.jeton {
                Ok(acces)
            } else {
                Err(Refus::Indisponible)
            }
        }
        Err(EchecJeton::Revoque) => {
            if bloquant(move || oublier_jeton_refuse(coffre.as_ref(), &entree.jeton)).await? {
                Err(Refus::JetonRefuse)
            } else {
                Err(Refus::Indisponible)
            }
        }
        Err(EchecJeton::Transitoire) => Err(Refus::Indisponible),
    }
}

/// Trousseau, fichiers et Argon2 hors des tâches asynchrones.
async fn bloquant<T: Send + 'static>(
    travail: impl FnOnce() -> T + Send + 'static,
) -> Result<T, Refus> {
    tauri::async_runtime::spawn_blocking(travail)
        .await
        .map_err(|_| Refus::Indisponible)
}

/// Même travail, jamais pendant une ouverture ou un effacement : les données y sont entre deux places.
pub async fn hors_effacement<T: Send + 'static>(
    travail: impl FnOnce() -> T + Send + 'static,
) -> Result<T, Refus> {
    let _operation = OPERATION.lock().await;
    bloquant(travail).await
}

fn coffre_du_poste() -> Arc<dyn Coffre> {
    Arc::new(CoffreSysteme::du_poste())
}

fn lieux_de<R: Runtime>(app: &AppHandle<R>) -> Result<LieuxPoste, Refus> {
    LieuxPoste::depuis_app(app).map_err(|_| Refus::Fichiers)
}

pub async fn instance_du_poste<R: Runtime>(app: &AppHandle<R>) -> Result<String, Refus> {
    instance_active(lieux_de(app)?, coffre_du_poste()).await
}

/// Renouvellement du connecteur de la synchro. Il n'arrête pas la synchro : elle s'attendrait elle-même.
pub async fn renouveler_du_poste<R: Runtime>(app: &AppHandle<R>) -> Result<String, Refus> {
    renouveler(lieux_de(app)?, coffre_du_poste()).await
}

/// Dit à l'interface que la session a changé. Elle relit `etat_session`, qui décide.
pub fn signaler_session_fermee<R: Runtime>(app: &AppHandle<R>) {
    let _ = app.emit("session-revoquee", ());
}

/// Complète l'état lu par ce que la reprise d'un effacement a donné.
fn etat_apres_reprise(
    mut rendu: EtatSession,
    reprise: &Result<bool, effacement::Reste>,
) -> EtatSession {
    match reprise {
        Ok(false) => {}
        Ok(true) => rendu.motif = Some(Motif::EffacementAcheve),
        Err(reste) => {
            if reste.bloquant() {
                rendu.etat = Etat::EffacementInacheve;
                rendu.cabinet_id = None;
                rendu.utilisateur_id = None;
            } else {
                rendu.motif = Some(Motif::EffacementResteTrousseau);
            }
            rendu.message = Some(reste.message());
        }
    }
    rendu
}

/// Un effacement a été mené à bout pendant cette reprise, au trousseau près : ce que la page a en mémoire n'existe plus.
fn effacement_acheve(reprise: &Result<bool, effacement::Reste>) -> bool {
    match reprise {
        Ok(acheve) => *acheve,
        Err(reste) => !reste.bloquant(),
    }
}

/// Arrête la synchro, sauf si la session a été rouverte pendant l'attente du verrou de la synchro.
async fn arreter_synchro_si_fermee(app: &AppHandle, lieux: LieuxPoste, forcer: bool) {
    arreter_si(app.state::<EtatSynchro>().inner(), || async move {
        let active =
            bloquant(move || session_active(&lieux, coffre_du_poste().as_ref()).is_ok()).await;
        forcer || active != Ok(true)
    })
    .await;
}

/// Relance l'application. Une page rechargée alors que la base était ouverte laisse au greffon PowerSync des connexions
/// que plus rien ne rend : la base ne se rouvre pas dans ce processus. Refusé sous `tauri dev`, où l'outil s'arrêterait.
#[tauri::command]
pub async fn relancer_application(app: AppHandle) -> Result<(), &'static str> {
    if tauri::is_dev() {
        return Err("relance_impossible");
    }
    // Jamais au milieu d'une ouverture, d'une fermeture ou d'un effacement.
    let _operation = OPERATION.lock().await;
    app.request_restart();
    Ok(())
}

#[tauri::command]
pub async fn etat_session(app: AppHandle) -> Result<EtatSession, Refus> {
    let _operation = OPERATION.lock().await;
    let lieux = lieux_de(&app)?;
    let reprise = effacement::reprendre(&app).await;
    let lu = bloquant(move || etat(&lieux, coffre_du_poste().as_ref())).await?;
    let mut rendu = etat_apres_reprise(lu, &reprise);
    // Un effacement refusé a pu laisser le cache suspendu, puis être remis en place par cette reprise.
    if rendu.etat == Etat::Ouverte {
        if let Err(message) = bloquant(move || rouvrir_cache(&app)).await? {
            rendu.message = Some(message);
        }
    }
    Ok(rendu)
}

#[tauri::command]
pub async fn ouvrir_session(
    app: AppHandle,
    instance: String,
    jeton_refresh: String,
    mot_de_passe: String,
) -> Result<ReponseOuverture, Refus> {
    let _operation = OPERATION.lock().await;
    let reprise = effacement::reprendre(&app).await;
    if reprise.as_ref().is_err_and(effacement::Reste::bloquant) {
        return Err(Refus::EffacementInacheve);
    }
    let ouverture = ouvrir(
        lieux_de(&app)?,
        coffre_du_poste(),
        &instance,
        jeton_refresh,
        mot_de_passe,
    )
    .await?;
    if ouverture == Ouverture::Ouverte {
        // Une surveillance qui ne se repose pas n'empêche pas l'ouverture : le document reste compté non envoyé, et la
        // coque le rejoue.
        let _ = bloquant(move || rouvrir_cache(&app)).await?;
    }
    Ok(ReponseOuverture {
        ouverture,
        effacement_acheve: effacement_acheve(&reprise),
    })
}

#[tauri::command]
pub async fn verrouiller_session(app: AppHandle) -> Result<(), Refus> {
    // Sans attendre `OPERATION` : le verrou se pose tout de suite, et `VERROU` suffit face à un effacement.
    let pose = bloquant(|| verrouiller(coffre_du_poste().as_ref()))
        .await
        .and_then(|r| r);
    arreter_synchro_si_fermee(&app, lieux_de(&app)?, pose.is_err()).await;
    pose
}

#[tauri::command]
pub async fn deverrouiller_session(
    app: AppHandle,
    mot_de_passe: String,
) -> Result<Deverrouillage, Refus> {
    let lieux = lieux_de(&app)?;
    hors_effacement(move || deverrouiller(&lieux, coffre_du_poste().as_ref(), &mot_de_passe))
        .await?
}

#[tauri::command]
pub async fn fermer_session(app: AppHandle) -> Result<(), Refus> {
    let fermee = bloquant(|| fermer(coffre_du_poste().as_ref()))
        .await
        .and_then(|r| r);
    // L'arrêt peut attendre un envoi figé : l'interface démonte la coque dès que l'entrée est supprimée. Si elle ne l'a
    // pas été, la session tient et la synchro continue.
    let lieux = lieux_de(&app)?;
    tauri::async_runtime::spawn(async move {
        arreter_synchro_si_fermee(&app, lieux, false).await;
    });
    fermee
}

/// Jeton d'accès de la session rangée. L'adresse et le jeton de rafraîchissement viennent du trousseau.
#[tauri::command]
pub async fn rafraichir_acces(app: AppHandle) -> Result<String, Refus> {
    let resultat = renouveler_du_poste(&app).await;
    if resultat == Err(Refus::JetonRefuse) {
        // L'arrêt de la synchro peut durer : l'interface démonte la coque sans l'attendre.
        signaler_session_fermee(&app);
        arreter_synchro_si_fermee(&app, lieux_de(&app)?, false).await;
    }
    resultat
}

/// Écritures en file et documents modifiés, base ouverte ou non. Une lecture impossible est une erreur, jamais 0.
#[tauri::command]
pub async fn compter_non_envoyees(app: AppHandle) -> Result<u64, String> {
    hors_effacement(move || non_envoyees::compter(&LieuxPoste::depuis_app(&app)?))
        .await
        .map_err(|_| "comptage interrompu".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jeton::essais::{jeton_de, Instance};
    use crate::lieux::essais::{ecrire, Dossier};
    use crate::non_envoyees::essais::base_du_sdk;
    use crate::trousseau::essais::CoffreMemoire;
    use std::sync::atomic::Ordering;

    const CABINET: &str = "0190aaaa-0000-7000-8000-000000000001";
    const ALICE: &str = "0190aaaa-0000-7000-8000-00000000000a";
    const BRUNO: &str = "0190aaaa-0000-7000-8000-00000000000b";
    const SECRET: &str = "mot de passe d'essai";

    struct Poste {
        lieux: LieuxPoste,
        coffre: Arc<CoffreMemoire>,
        _dossier: Dossier,
    }

    impl Poste {
        fn nouveau() -> Self {
            let dossier = Dossier::nouveau();
            Self {
                lieux: dossier.lieux("p"),
                coffre: Arc::new(CoffreMemoire::default()),
                _dossier: dossier,
            }
        }

        async fn ouvrir(&self, instance: &str, jeton: &str) -> Result<Ouverture, Refus> {
            let coffre: Arc<dyn Coffre> = self.coffre.clone();
            let (jeton, secret) = (jeton.to_owned(), SECRET.to_owned());
            ouvrir(self.lieux.clone(), coffre, instance, jeton, secret).await
        }

        /// Poste connecté au compte `utilisateur`, avec des données locales.
        async fn connecte(utilisateur: &str) -> (Self, Instance) {
            let poste = Self::nouveau();
            let instance = Instance::delivrant(&jeton_de(CABINET, utilisateur, "acces"));
            let jeton = jeton_de(CABINET, utilisateur, "refresh");
            let ouverture = poste.ouvrir(&instance.adresse, &jeton).await;
            assert_eq!(ouverture, Ok(Ouverture::Ouverte));
            drop(base_du_sdk(&poste.lieux.base(), &[]));
            (poste, instance)
        }

        fn etat(&self) -> EtatSession {
            etat(&self.lieux, self.coffre.as_ref())
        }

        fn deverrouiller(&self, mot_de_passe: &str) -> Result<Deverrouillage, Refus> {
            deverrouiller(&self.lieux, self.coffre.as_ref(), mot_de_passe)
        }

        async fn renouveler(&self) -> Result<String, Refus> {
            let coffre: Arc<dyn Coffre> = self.coffre.clone();
            renouveler(self.lieux.clone(), coffre).await
        }

        fn entree(&self) -> Entree {
            match lire_entree(self.coffre.as_ref()) {
                Lecture::Presente(entree) => entree,
                _ => panic!("entrée attendue"),
            }
        }

        fn sans_entree(&self) -> bool {
            self.coffre.brut(Compte::Session).is_none()
        }
    }

    #[tokio::test]
    async fn une_session_ouverte_se_relit_sans_livrer_de_secret() {
        let (poste, instance) = Poste::connecte(ALICE).await;
        let etat = poste.etat();
        assert_eq!(etat.etat, Etat::Ouverte);
        assert_eq!(etat.instance.as_deref(), Some(instance.adresse.as_str()));
        assert_eq!(etat.cabinet_id.as_deref(), Some(CABINET));
        assert_eq!(etat.utilisateur_id.as_deref(), Some(ALICE));
        assert!(etat.base_presente);
        let rendu = serde_json::to_string(&etat).expect("json");
        assert!(rendu.contains(r#""etat":"ouverte""#));
        assert!(!rendu.contains("argon2") && !rendu.contains(&poste.entree().jeton));
        assert!(poste.entree().verificateur.starts_with("$argon2id$v=19$"));
    }

    #[test]
    fn un_trousseau_vide_ou_illisible_n_ouvre_rien() {
        let poste = Poste::nouveau();
        assert_eq!(poste.etat().etat, Etat::Absente);
        for contenu in [
            &b"pas du json"[..],
            br#"{"v":2,"instance":"https://a.example","jeton":"j","verificateur":"x","echecs":0,"verrouille":false}"#,
            br#"{"v":1,"instance":"https://a.example"}"#,
        ] {
            poste.coffre.poser(Compte::Session, contenu);
            assert_eq!(poste.etat().etat, Etat::Illisible);
        }
        poste.coffre.lecture_refusee.store(true, Ordering::SeqCst);
        assert_eq!(poste.etat().etat, Etat::Illisible);
    }

    #[tokio::test]
    async fn une_entree_trop_longue_est_refusee() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        let mut entree = poste.entree();
        entree.jeton = "x".repeat(TAILLE_MAX_ENTREE);
        assert_eq!(
            ecrire_entree(poste.coffre.as_ref(), &entree),
            Err(Refus::EntreeTropLongue)
        );
        assert_ne!(poste.entree().jeton, entree.jeton);
    }

    #[test]
    fn l_adresse_est_comparable() {
        for (saisie, attendue) in [
            ("https://Cabinet.Example/", "https://cabinet.example"),
            (" HTTPS://cabinet.example:443 ", "https://cabinet.example"),
            ("http://127.0.0.1:8080", "http://127.0.0.1:8080"),
        ] {
            assert_eq!(normaliser_instance(saisie), Ok(attendue.to_owned()));
        }
        for saisie in [
            "",
            "cabinet.example",
            "file:///c:/x",
            "https://a:b@cabinet.example",
            "https://cabinet.example/?x=1",
        ] {
            assert_eq!(
                normaliser_instance(saisie),
                Err(Refus::InstanceInvalide),
                "{saisie}"
            );
        }
    }

    // --- Ouverture -------------------------------------------------------------------------------------------------

    #[tokio::test]
    async fn champs_vides_refuses_sans_requete() {
        let poste = Poste::nouveau();
        let instance = Instance::delivrant("x");
        assert_eq!(
            poste.ouvrir(&instance.adresse, "").await,
            Err(Refus::ChampVide)
        );
        let coffre: Arc<dyn Coffre> = poste.coffre.clone();
        let sans_secret = ouvrir(
            poste.lieux.clone(),
            coffre,
            &instance.adresse,
            "j".to_owned(),
            String::new(),
        )
        .await;
        assert_eq!(sans_secret, Err(Refus::ChampVide));
        assert!(instance.recues().is_empty());
    }

    #[tokio::test]
    async fn une_session_existante_ne_se_rouvre_pas_par_dessus() {
        let (poste, instance) = Poste::connecte(ALICE).await;
        verrouiller(poste.coffre.as_ref()).expect("verrou");
        assert!(matches!(
            poste.deverrouiller("faux"),
            Ok(Deverrouillage::Refus { restants: 4 })
        ));
        let avant = poste.coffre.brut(Compte::Session);
        let recues = instance.recues().len();
        // Jeton aux bons identifiants, présenté sans passer par l'écran verrouillé.
        let forge = jeton_de(CABINET, ALICE, "forge");
        assert_eq!(
            poste.ouvrir(&instance.adresse, &forge).await,
            Err(Refus::SessionExistante)
        );
        assert_eq!(poste.coffre.brut(Compte::Session), avant);
        assert_eq!(instance.recues().len(), recues, "aucune requête");
        assert_eq!(poste.etat().etat, Etat::Verrouillee);
    }

    #[tokio::test]
    async fn un_jeton_que_l_instance_ne_reconnait_pas_n_ecrit_rien() {
        let cas = [
            ("401 Unauthorized", String::new(), Refus::JetonRefuse),
            ("403 Forbidden", String::new(), Refus::Indisponible),
            (
                "503 Service Unavailable",
                String::new(),
                Refus::Indisponible,
            ),
            (
                "200 OK",
                r#"{"access_token":"illisible"}"#.to_owned(),
                Refus::Indisponible,
            ),
            (
                "200 OK",
                serde_json::json!({ "access_token": jeton_de(CABINET, BRUNO, "a") }).to_string(),
                Refus::JetonRefuse,
            ),
        ];
        for (statut, corps, attendu) in cas {
            let poste = Poste::nouveau();
            let instance = Instance::repondant(statut, "", &corps);
            let jeton = jeton_de(CABINET, ALICE, "r");
            assert_eq!(
                poste.ouvrir(&instance.adresse, &jeton).await,
                Err(attendu),
                "{statut} {corps}"
            );
            assert!(poste.sans_entree(), "{statut}");
            assert!(!poste.lieux.identite().exists(), "{statut}");
        }
    }

    #[tokio::test]
    async fn l_ouverture_ne_suit_aucune_redirection() {
        let ailleurs = Instance::delivrant(&jeton_de(CABINET, ALICE, "vol"));
        let entete = format!("location: {}/vol\r\n", ailleurs.adresse);
        let instance = Instance::repondant("307 Temporary Redirect", &entete, "");
        let poste = Poste::nouveau();
        let jeton = jeton_de(CABINET, ALICE, "r");
        assert_eq!(
            poste.ouvrir(&instance.adresse, &jeton).await,
            Err(Refus::Indisponible)
        );
        assert!(ailleurs.recues().is_empty());
        assert!(poste.sans_entree());
    }

    // --- Identité --------------------------------------------------------------------------------------------------

    #[tokio::test]
    async fn le_meme_compte_retrouve_sa_base() {
        let (poste, instance) = Poste::connecte(ALICE).await;
        fermer(poste.coffre.as_ref()).expect("fermeture");
        assert_eq!(poste.etat().etat, Etat::Absente);
        assert!(poste.etat().base_presente);
        let jeton = jeton_de(CABINET, ALICE, "second");
        assert_eq!(
            poste
                .ouvrir(&format!("{}/", instance.adresse), &jeton)
                .await,
            Ok(Ouverture::Ouverte)
        );
        assert_eq!(poste.etat().etat, Etat::Ouverte);
    }

    #[tokio::test]
    async fn un_autre_compte_est_refuse_sans_rien_ranger() {
        const AUTRE_CABINET: &str = "0190aaaa-0000-7000-8000-000000000002";
        // Troisième cas : même cabinet et même utilisateur, à une autre adresse.
        for (cabinet, utilisateur) in [(CABINET, BRUNO), (AUTRE_CABINET, ALICE), (CABINET, ALICE)] {
            let (poste, _premiere) = Poste::connecte(ALICE).await;
            fermer(poste.coffre.as_ref()).expect("fermeture");
            let versions = [("d", 1, "aa"), ("d", 2, "bb")];
            drop(base_du_sdk(&poste.lieux.base(), &versions));
            let identite = std::fs::read(poste.lieux.identite()).expect("identité");
            let seconde = Instance::delivrant(&jeton_de(cabinet, utilisateur, "a"));
            let jeton = jeton_de(cabinet, utilisateur, "r");
            assert_eq!(
                poste.ouvrir(&seconde.adresse, &jeton).await,
                Ok(Ouverture::AutreCompte {
                    connu: true,
                    non_envoyees: Some(2)
                })
            );
            assert!(poste.sans_entree());
            assert_eq!(
                std::fs::read(poste.lieux.identite()).expect("identité"),
                identite
            );
        }
    }

    #[tokio::test]
    async fn des_donnees_sans_identite_lisible_sont_d_un_compte_inconnu() {
        for identite in [None, Some(&b"{"[..])] {
            let (poste, instance) = Poste::connecte(ALICE).await;
            fermer(poste.coffre.as_ref()).expect("fermeture");
            std::fs::remove_file(poste.lieux.identite()).expect("retrait");
            if let Some(contenu) = identite {
                ecrire(&poste.lieux.identite(), contenu);
            }
            let jeton = jeton_de(CABINET, ALICE, "r");
            assert_eq!(
                poste.ouvrir(&instance.adresse, &jeton).await,
                Ok(Ouverture::AutreCompte {
                    connu: false,
                    non_envoyees: Some(0)
                })
            );
            assert!(poste.sans_entree());
        }
    }

    #[tokio::test]
    async fn une_file_illisible_n_est_pas_annoncee_vide() {
        let (poste, _premiere) = Poste::connecte(ALICE).await;
        fermer(poste.coffre.as_ref()).expect("fermeture");
        // Sans son journal, sinon SQLite y retrouve toute la base.
        for fichier in poste.lieux.fichiers_base() {
            let _ = std::fs::remove_file(fichier);
        }
        ecrire(&poste.lieux.base(), &[0x5A; 4096]);
        let instance = Instance::delivrant(&jeton_de(CABINET, BRUNO, "a"));
        let jeton = jeton_de(CABINET, BRUNO, "r");
        assert_eq!(
            poste.ouvrir(&instance.adresse, &jeton).await,
            Ok(Ouverture::AutreCompte {
                connu: true,
                non_envoyees: None
            })
        );
    }

    #[tokio::test]
    async fn sans_donnees_locales_l_identite_change_de_compte() {
        let (poste, _premiere) = Poste::connecte(ALICE).await;
        fermer(poste.coffre.as_ref()).expect("fermeture");
        for fichier in poste.lieux.fichiers_base() {
            let _ = std::fs::remove_file(fichier);
        }
        let instance = Instance::delivrant(&jeton_de(CABINET, BRUNO, "a"));
        let jeton = jeton_de(CABINET, BRUNO, "r");
        assert_eq!(
            poste.ouvrir(&instance.adresse, &jeton).await,
            Ok(Ouverture::Ouverte)
        );
        assert_eq!(poste.etat().utilisateur_id.as_deref(), Some(BRUNO));
    }

    /// Base restaurée ou identité changée à la main : la session se ferme, les données restent.
    #[tokio::test]
    async fn une_identite_qui_ne_correspond_plus_ferme_la_session() {
        let (bruno, _instance) = Poste::connecte(BRUNO).await;
        let identite_de_bruno = std::fs::read(bruno.lieux.identite()).expect("identité");
        for remplacement in [None, Some(&identite_de_bruno[..]), Some(&b"{}"[..])] {
            let (poste, _instance) = Poste::connecte(ALICE).await;
            std::fs::remove_file(poste.lieux.identite()).expect("retrait");
            if let Some(contenu) = remplacement {
                ecrire(&poste.lieux.identite(), contenu);
            }
            assert_eq!(poste.renouveler().await, Err(Refus::SessionFermee));
            let etat = poste.etat();
            assert_eq!(etat.etat, Etat::Absente);
            assert_eq!(etat.motif, Some(Motif::IdentiteDifferente));
            assert_eq!(etat.utilisateur_id, None);
            assert!(etat.base_presente);
            assert!(poste.sans_entree());
        }
    }

    #[tokio::test]
    async fn l_ancien_jeton_sans_adresse_est_supprime() {
        let poste = Poste::nouveau();
        poste.coffre.poser(Compte::Refresh, b"ancien");
        drop(base_du_sdk(&poste.lieux.base(), &[]));
        assert_eq!(poste.etat().etat, Etat::Absente);
        assert_eq!(poste.coffre.brut(Compte::Refresh), None);
        assert!(poste.lieux.base().exists());
    }

    // --- Verrou ----------------------------------------------------------------------------------------------------

    #[tokio::test]
    async fn le_verrou_exige_le_bon_mot_de_passe_sans_reseau() {
        let (poste, instance) = Poste::connecte(ALICE).await;
        let recues = instance.recues().len();
        verrouiller(poste.coffre.as_ref()).expect("verrou");
        assert_eq!(poste.etat().etat, Etat::Verrouillee);
        assert_eq!(poste.deverrouiller(""), Ok(Deverrouillage::Vide));
        assert_eq!(poste.entree().echecs, 0, "champ vide non compté");
        assert_eq!(
            poste.deverrouiller("faux"),
            Ok(Deverrouillage::Refus { restants: 4 })
        );
        assert_eq!(poste.etat().etat, Etat::Verrouillee);
        assert_eq!(poste.deverrouiller(SECRET), Ok(Deverrouillage::Ouverte));
        assert_eq!(poste.etat().etat, Etat::Ouverte);
        assert_eq!(poste.entree().echecs, 0);
        assert_eq!(instance.recues().len(), recues, "aucune requête");
    }

    #[tokio::test]
    async fn cinq_echecs_ferment_la_session_meme_repartis() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        verrouiller(poste.coffre.as_ref()).expect("verrou");
        for restants in [4, 3, 2] {
            assert_eq!(
                poste.deverrouiller("faux"),
                Ok(Deverrouillage::Refus { restants })
            );
        }
        // Verrouiller de nouveau, comme au redémarrage, ne rend aucun essai.
        verrouiller(poste.coffre.as_ref()).expect("verrou");
        assert_eq!(poste.entree().echecs, 3);
        assert_eq!(
            poste.deverrouiller("faux"),
            Ok(Deverrouillage::Refus { restants: 1 })
        );
        assert_eq!(poste.deverrouiller("faux"), Ok(Deverrouillage::Fermee));
        assert!(poste.sans_entree());
        assert_eq!(poste.deverrouiller(SECRET), Ok(Deverrouillage::Fermee));
        assert!(poste.lieux.base().exists(), "les données restent");
    }

    #[tokio::test]
    async fn cinq_echecs_ferment_meme_si_la_suppression_echoue() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        poste.coffre.effacement_refuse.store(true, Ordering::SeqCst);
        for _ in 0..4 {
            assert!(matches!(
                poste.deverrouiller("faux"),
                Ok(Deverrouillage::Refus { .. })
            ));
        }
        assert_eq!(poste.deverrouiller("faux"), Ok(Deverrouillage::Fermee));
        assert_eq!(poste.entree().echecs, ECHECS_MAX);
        assert_eq!(poste.deverrouiller(SECRET), Err(Refus::Trousseau));
        assert_eq!(poste.renouveler().await, Err(Refus::SessionFermee));
        let etat = poste.etat();
        assert_eq!(etat.etat, Etat::Absente);
        assert_eq!(etat.motif, Some(Motif::TropDEchecs));
    }

    #[tokio::test]
    async fn sans_ecriture_du_compteur_aucune_verification() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        verrouiller(poste.coffre.as_ref()).expect("verrou");
        poste.coffre.ecriture_refusee.store(true, Ordering::SeqCst);
        assert_eq!(poste.deverrouiller(SECRET), Err(Refus::Trousseau));
        assert_eq!(poste.etat().etat, Etat::Verrouillee);
    }

    /// Au moment où le mot de passe est comparé, l'essai est déjà compté au trousseau.
    #[tokio::test]
    async fn l_essai_est_ecrit_avant_la_verification() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        verrouiller(poste.coffre.as_ref()).expect("verrou");
        for (juste, attendu) in [
            (false, Deverrouillage::Refus { restants: 4 }),
            (true, Deverrouillage::Ouverte),
        ] {
            let deja = poste.entree().echecs;
            let mut vus = None;
            let resultat = deverrouiller_avec(&poste.lieux, poste.coffre.as_ref(), "x", |_, _| {
                vus = Some(poste.entree().echecs);
                juste
            });
            assert_eq!(resultat, Ok(attendu));
            assert_eq!(vus, Some(deja + 1), "essai compté avant la comparaison");
        }
        assert_eq!(poste.entree().echecs, 0);

        verrouiller(poste.coffre.as_ref()).expect("verrou");
        poste.coffre.ecriture_refusee.store(true, Ordering::SeqCst);
        let mut compare = false;
        let resultat = deverrouiller_avec(&poste.lieux, poste.coffre.as_ref(), "x", |_, _| {
            compare = true;
            true
        });
        assert_eq!(resultat, Err(Refus::Trousseau));
        assert!(!compare, "essai non compté : rien n'est comparé");
    }

    #[tokio::test]
    async fn une_lecture_attend_la_fin_d_un_effacement() {
        let operation = OPERATION.lock().await;
        let mut lecture = Box::pin(hors_effacement(|| 1));
        let delai = std::time::Duration::from_millis(100);
        assert!(tokio::time::timeout(delai, &mut lecture).await.is_err());
        drop(operation);
        assert_eq!(lecture.await, Ok(1));
    }

    #[test]
    fn verrouiller_sans_session_le_dit() {
        let poste = Poste::nouveau();
        assert_eq!(
            verrouiller(poste.coffre.as_ref()),
            Err(Refus::SessionFermee)
        );
        assert_eq!(poste.deverrouiller(SECRET), Ok(Deverrouillage::Fermee));
    }

    // --- Renouvellement --------------------------------------------------------------------------------------------

    #[tokio::test]
    async fn le_renouvellement_va_a_la_seule_adresse_rangee() {
        let (poste, instance) = Poste::connecte(ALICE).await;
        assert_eq!(
            poste.renouveler().await,
            Ok(jeton_de(CABINET, ALICE, "acces"))
        );
        let recues = instance.recues();
        assert_eq!(recues.len(), 2);
        assert!(recues[1].contains(&poste.entree().jeton));
    }

    #[tokio::test]
    async fn une_session_verrouillee_ou_fermee_ne_renouvelle_rien() {
        let (poste, instance) = Poste::connecte(ALICE).await;
        let recues = instance.recues().len();
        verrouiller(poste.coffre.as_ref()).expect("verrou");
        assert_eq!(poste.renouveler().await, Err(Refus::SessionVerrouillee));
        fermer(poste.coffre.as_ref()).expect("fermeture");
        assert_eq!(poste.renouveler().await, Err(Refus::SessionFermee));
        assert_eq!(instance.recues().len(), recues, "aucune requête");
    }

    #[tokio::test]
    async fn la_synchro_n_a_d_adresse_que_pour_la_session_du_compte_de_la_base() {
        let (poste, instance) = Poste::connecte(ALICE).await;
        let coffre: Arc<dyn Coffre> = poste.coffre.clone();
        let adresse = || instance_active(poste.lieux.clone(), Arc::clone(&coffre));
        assert_eq!(adresse().await, Ok(instance.adresse.clone()));

        let identite = std::fs::read(poste.lieux.identite()).expect("identité");
        let autre = String::from_utf8_lossy(&identite).replace(ALICE, BRUNO);
        ecrire(&poste.lieux.identite(), autre.as_bytes());
        assert_eq!(adresse().await, Err(Refus::SessionFermee), "autre compte");
        std::fs::remove_file(poste.lieux.identite()).expect("suppression");
        assert_eq!(adresse().await, Err(Refus::SessionFermee), "sans identité");
        ecrire(&poste.lieux.identite(), &identite);

        verrouiller(poste.coffre.as_ref()).expect("verrou");
        assert_eq!(adresse().await, Err(Refus::SessionVerrouillee));
        fermer(poste.coffre.as_ref()).expect("fermeture");
        assert_eq!(adresse().await, Err(Refus::SessionFermee));
    }

    /// Fait pointer la session du poste vers une autre instance locale.
    fn deplacer_vers(poste: &Poste, instance: &Instance) {
        let mut entree = poste.entree();
        entree.instance.clone_from(&instance.adresse);
        ecrire_entree(poste.coffre.as_ref(), &entree).expect("entrée");
        let identite = Identite {
            v: VERSION,
            instance: instance.adresse.clone(),
            cabinet_id: CABINET.to_owned(),
            utilisateur_id: ALICE.to_owned(),
        };
        ecrire(
            &poste.lieux.identite(),
            &serde_json::to_vec(&identite).expect("json"),
        );
    }

    #[tokio::test]
    async fn seul_un_401_ferme_la_session() {
        for statut in ["403 Forbidden", "500 Internal Server Error"] {
            let (poste, _instance) = Poste::connecte(ALICE).await;
            deplacer_vers(&poste, &Instance::repondant(statut, "", "{}"));
            assert_eq!(poste.renouveler().await, Err(Refus::Indisponible));
            assert_eq!(poste.etat().etat, Etat::Ouverte, "{statut}");
        }
        let (poste, _instance) = Poste::connecte(ALICE).await;
        deplacer_vers(&poste, &Instance::repondant("401 Unauthorized", "", "{}"));
        assert_eq!(poste.renouveler().await, Err(Refus::JetonRefuse));
        assert_eq!(poste.etat().etat, Etat::Absente);
        assert!(poste.lieux.base().exists(), "la file reste");
    }

    /// Poste révoqué dont le trousseau refuse la suppression : la session se ferme quand même, et le reste au redémarrage.
    #[tokio::test]
    async fn un_jeton_refuse_ferme_meme_si_la_suppression_echoue() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        poste.coffre.effacement_refuse.store(true, Ordering::SeqCst);
        deplacer_vers(&poste, &Instance::repondant("401 Unauthorized", "", "{}"));
        assert_eq!(poste.renouveler().await, Err(Refus::JetonRefuse));
        assert!(poste.entree().refuse, "marquée au trousseau");
        let etat = poste.etat();
        assert_eq!(etat.etat, Etat::Absente);
        assert_eq!(etat.motif, Some(Motif::JetonRefuse));
        assert_eq!(poste.renouveler().await, Err(Refus::SessionFermee));
        assert_eq!(poste.deverrouiller(SECRET), Err(Refus::Trousseau));
        assert!(poste.lieux.base().exists(), "la file reste");
    }

    #[tokio::test]
    async fn un_jeton_refuse_ferme_meme_si_le_trousseau_refuse_tout() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        deplacer_vers(&poste, &Instance::repondant("401 Unauthorized", "", "{}"));
        let mut entree = poste.entree();
        // Jeton propre à cet essai : le refus en mémoire vaut pour tout le processus.
        entree.jeton = jeton_de(CABINET, ALICE, "refuse-en-memoire");
        ecrire_entree(poste.coffre.as_ref(), &entree).expect("entrée");
        poste.coffre.effacement_refuse.store(true, Ordering::SeqCst);
        poste.coffre.ecriture_refusee.store(true, Ordering::SeqCst);
        assert_eq!(poste.renouveler().await, Err(Refus::JetonRefuse));
        assert!(!poste.entree().refuse);
        assert_eq!(poste.etat().motif, Some(Motif::JetonRefuse));
        assert_eq!(poste.renouveler().await, Err(Refus::SessionFermee));
    }

    #[test]
    fn une_entree_d_avant_le_refus_se_lit_et_le_refus_ne_s_ecrit_que_vrai() {
        let ancienne = r#"{"v":1,"instance":"https://a.example","jeton":"j","verificateur":"x","echecs":0,"verrouille":false}"#;
        let mut entree: Entree = serde_json::from_str(ancienne).expect("entrée");
        assert!(!entree.refuse);
        assert_eq!(serde_json::to_string(&entree).expect("json"), ancienne);
        entree.refuse = true;
        let relue = serde_json::to_string(&entree).expect("json");
        assert!(relue.contains(r#""refuse":true"#));
    }

    /// L'utilisateur se reconnecte pendant qu'un ancien renouvellement attend son refus.
    #[tokio::test]
    async fn un_refus_tardif_ne_ferme_pas_la_nouvelle_session() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        let nouveau = jeton_de(CABINET, ALICE, "nouveau");
        let (coffre, jeton) = (Arc::clone(&poste.coffre), nouveau.clone());
        let instance = Instance::avec_effet("401 Unauthorized", "", "{}", move || {
            if let Lecture::Presente(mut entree) = lire_entree(coffre.as_ref()) {
                entree.jeton.clone_from(&jeton);
                let _ = ecrire_entree(coffre.as_ref(), &entree);
            }
        });
        deplacer_vers(&poste, &instance);
        assert_eq!(poste.renouveler().await, Err(Refus::Indisponible));
        assert_eq!(poste.etat().etat, Etat::Ouverte);
        assert!(poste.entree().jeton == nouveau);
    }

    #[tokio::test]
    async fn un_acces_arrive_apres_le_verrou_n_est_pas_rendu() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        let coffre = Arc::clone(&poste.coffre);
        let instance =
            Instance::avec_effet("200 OK", "", r#"{"access_token":"tardif"}"#, move || {
                let _ = verrouiller(coffre.as_ref());
            });
        deplacer_vers(&poste, &instance);
        assert_eq!(poste.renouveler().await, Err(Refus::SessionVerrouillee));
    }

    #[tokio::test]
    async fn le_reste_d_un_effacement_n_emporte_pas_la_nouvelle_session() {
        let (poste, instance) = Poste::connecte(ALICE).await;
        for fichier in poste.lieux.fichiers_base() {
            let _ = std::fs::remove_file(fichier);
        }
        // Poste effacé dont le trousseau a gardé l'entrée.
        ecrire(&poste.lieux.a_effacer().join("VALIDE"), b"");
        let jeton = jeton_de(CABINET, ALICE, "neuf");
        assert_eq!(
            poste.ouvrir(&instance.adresse, &jeton).await,
            Ok(Ouverture::Ouverte)
        );
        assert!(!poste.lieux.a_effacer().exists());
        assert!(poste.entree().jeton == jeton);
    }

    /// Données effacées, entrée du trousseau restée : l'état le dit, au lieu d'annoncer des données conservées.
    #[tokio::test]
    async fn un_effacement_retenu_par_le_trousseau_a_son_motif() {
        let (poste, _instance) = Poste::connecte(ALICE).await;
        poste.coffre.effacement_refuse.store(true, Ordering::SeqCst);
        for element in poste.lieux.elements() {
            let _ = std::fs::remove_file(element);
        }
        let lu = poste.etat();
        assert_eq!(lu.motif, Some(Motif::IdentiteDifferente));
        let retenu = Err(effacement::Reste::du_trousseau("verrouillé"));
        let rendu = etat_apres_reprise(lu.clone(), &retenu);
        assert_eq!(rendu.etat, Etat::Absente);
        assert_eq!(rendu.motif, Some(Motif::EffacementResteTrousseau));
        let message = rendu.message.expect("message");
        assert!(message.contains("sont effacées") && message.contains("verrouillé"));
        assert!(effacement_acheve(&retenu));

        assert_eq!(etat_apres_reprise(lu.clone(), &Ok(false)), lu);
        assert!(!effacement_acheve(&Ok(false)));
        let acheve = etat_apres_reprise(lu, &Ok(true));
        assert_eq!(acheve.motif, Some(Motif::EffacementAcheve));
        assert!(effacement_acheve(&Ok(true)));
    }

    #[test]
    fn l_ouverture_dit_si_la_page_est_a_recharger() {
        let reponse = |ouverture, effacement_acheve| {
            serde_json::to_value(ReponseOuverture {
                ouverture,
                effacement_acheve,
            })
            .expect("json")
        };
        assert_eq!(
            reponse(Ouverture::Ouverte, true),
            serde_json::json!({ "resultat": "ouverte", "effacement_acheve": true })
        );
        let autre = Ouverture::AutreCompte {
            connu: false,
            non_envoyees: None,
        };
        assert_eq!(
            reponse(autre, false),
            serde_json::json!({
                "resultat": "autre_compte", "connu": false, "non_envoyees": null, "effacement_acheve": false
            })
        );
    }

    #[test]
    fn duree_du_verificateur() {
        let debut = std::time::Instant::now();
        let verificateur = calculer_verificateur(SECRET).expect("calcul");
        let calcul = debut.elapsed();
        assert!(verifier(SECRET, &verificateur));
        assert!(!verifier("autre", &verificateur));
        assert!(!verifier(SECRET, "illisible"));
        println!("Argon2id : {calcul:?}");
        assert!(calcul < std::time::Duration::from_secs(5), "{calcul:?}");
    }
}
