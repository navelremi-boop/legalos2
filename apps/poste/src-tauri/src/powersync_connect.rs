use std::error::Error;
use std::fmt;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures_lite::future::Boxed;
use futures_lite::StreamExt;
use powersync::error::PowerSyncError;
use powersync::{
    BackendConnector, CrudEntry, PowerSyncCredentials, PowerSyncDatabase, SyncOptions, UpdateType,
};
use reqwest::StatusCode;
use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, Runtime, State};
use tauri_plugin_powersync::PowerSyncExt;
use tokio::sync::{Mutex as AsyncMutex, MutexGuard as AsyncMutexGuard};

use crate::jeton::{self, client_envoi};
use crate::session::{self, Refus};

type Renouveler = Arc<dyn Fn() -> Boxed<Result<String, Refus>> + Send + Sync>;

#[derive(Clone)]
struct SessionSync {
    /// Adresse rangée au trousseau avec le jeton, jamais reçue de l'interface.
    instance_url: String,
    /// Vide jusqu'au premier renouvellement.
    access_token: String,
    renouveler: Renouveler,
    /// Prévient l'interface que la session n'existe plus.
    fermee: Arc<dyn Fn() + Send + Sync>,
}

/// Refus de connecter la synchro : code de session, ou message du SDK.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum EchecConnexion {
    Session(Refus),
    Synchro(String),
}

impl From<Refus> for EchecConnexion {
    fn from(refus: Refus) -> Self {
        Self::Session(refus)
    }
}

#[derive(Debug)]
struct UploadMessage(String);

impl fmt::Display for UploadMessage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl Error for UploadMessage {}

fn upload_err(message: impl Into<String>) -> PowerSyncError {
    PowerSyncError::upload_error(UploadMessage(message.into()))
}

struct CabinetConnector {
    db: PowerSyncDatabase,
    session: Arc<Mutex<SessionSync>>,
}

struct SynchroActive {
    handle: usize,
    db: PowerSyncDatabase,
    session: Arc<Mutex<SessionSync>>,
}

struct InterieurSynchro {
    actif: Option<SynchroActive>,
    clients_actifs: u32,
    connexions: u32,
    deconnexions: u32,
}

/// Garde d'une seule synchro PowerSync par processus (état géré par Tauri).
pub struct EtatSynchro {
    inner: AsyncMutex<InterieurSynchro>,
}

impl Default for EtatSynchro {
    fn default() -> Self {
        Self {
            inner: AsyncMutex::new(InterieurSynchro {
                actif: None,
                clients_actifs: 0,
                connexions: 0,
                deconnexions: 0,
            }),
        }
    }
}

#[derive(Serialize)]
pub struct CompteursSynchro {
    pub clients_actifs: u32,
    pub connexions: u32,
    pub deconnexions: u32,
}

fn mode_recette() -> bool {
    matches!(
        std::env::var("VITE_LEGALOS_RECETTE_HOOKS").ok().as_deref(),
        Some("1")
    ) || matches!(std::env::var("LEGALOS_RECETTE").ok().as_deref(), Some("1"))
}

async fn arreter_interne(inner: &mut InterieurSynchro) {
    if let Some(actif) = inner.actif.take() {
        actif.db.disconnect().await;
        inner.deconnexions = inner.deconnexions.saturating_add(1);
        inner.clients_actifs = 0;
        drop(actif);
    }
}

/// Prend le verrou de la synchro, puis lit la session. Une fermeture ou un verrouillage qui l'a précédé est vu : la
/// synchro ne peut pas repartir derrière eux.
async fn verrouiller_puis_lire<T, F: std::future::Future<Output = Result<T, Refus>>>(
    etat: &EtatSynchro,
    lire: impl FnOnce() -> F,
) -> Result<(AsyncMutexGuard<'_, InterieurSynchro>, T), Refus> {
    let inner = etat.inner.lock().await;
    let lue = lire().await?;
    Ok((inner, lue))
}

/// Connecte la base ouverte par l'interface. L'adresse et le jeton viennent du trousseau ; rien n'est envoyé ni reçu
/// si la session n'est pas active ou n'est pas celle du compte de la base.
#[tauri::command]
pub async fn connect_powersync<R: Runtime>(
    app: AppHandle<R>,
    etat: State<'_, EtatSynchro>,
    handle: usize,
) -> Result<(), EchecConnexion> {
    let (mut inner, instance_url) =
        verrouiller_puis_lire(etat.inner(), || session::instance_du_poste(&app)).await?;
    if let Some(origine) = app.try_state::<crate::document_cache::OrigineStockage>() {
        origine.fixer_instance(&instance_url);
    }
    if let Some(actif) = inner.actif.as_ref() {
        if actif.handle == handle {
            if let Ok(mut session) = actif.session.lock() {
                session.instance_url = instance_url;
            }
            return Ok(());
        }
        arreter_interne(&mut inner).await;
    }
    let ps = app.powersync();
    let database = ps
        .database_from_javascript_handle(handle)
        .map_err(|err| EchecConnexion::Synchro(err.to_string()))?;
    let (app_jeton, app_fermee) = (app.clone(), app.clone());
    let session = Arc::new(Mutex::new(SessionSync {
        instance_url,
        access_token: String::new(),
        renouveler: Arc::new(move || {
            let app = app_jeton.clone();
            Box::pin(async move { session::renouveler_du_poste(&app).await })
        }),
        fermee: Arc::new(move || session::signaler_session_fermee(&app_fermee)),
    }));
    database
        .connect(SyncOptions::new(CabinetConnector {
            db: database.clone(),
            session: Arc::clone(&session),
        }))
        .await;
    inner.connexions = inner.connexions.saturating_add(1);
    inner.clients_actifs = 1;
    inner.actif = Some(SynchroActive {
        handle,
        db: database,
        session,
    });
    Ok(())
}

#[tauri::command]
pub async fn arreter_synchro(etat: State<'_, EtatSynchro>) -> Result<(), String> {
    let mut inner = etat.inner.lock().await;
    arreter_interne(&mut inner).await;
    Ok(())
}

/// Arrête la synchro si `condition` est vraie une fois le verrou de la synchro pris : une connexion en cours se
/// termine d'abord, puis est arrêtée.
pub(crate) async fn arreter_si<F: std::future::Future<Output = bool>>(
    etat: &EtatSynchro,
    condition: impl FnOnce() -> F,
) {
    let mut inner = etat.inner.lock().await;
    if condition().await {
        arreter_interne(&mut inner).await;
    }
}

#[tauri::command]
pub async fn recette_compteurs_synchro(
    etat: State<'_, EtatSynchro>,
) -> Result<CompteursSynchro, String> {
    if !mode_recette() {
        return Err("compteurs de synchro réservés au mode recette".into());
    }
    let inner = etat.inner.lock().await;
    Ok(CompteursSynchro {
        clients_actifs: inner.clients_actifs,
        connexions: inner.connexions,
        deconnexions: inner.deconnexions,
    })
}

#[tauri::command]
pub async fn recette_remettre_compteurs_synchro(
    etat: State<'_, EtatSynchro>,
) -> Result<(), String> {
    if !mode_recette() {
        return Err("compteurs de synchro réservés au mode recette".into());
    }
    let mut inner = etat.inner.lock().await;
    inner.connexions = 0;
    inner.deconnexions = 0;
    Ok(())
}

#[async_trait]
impl BackendConnector for CabinetConnector {
    async fn fetch_credentials(&self) -> Result<PowerSyncCredentials, PowerSyncError> {
        let (url, token) = jeton_pour_envoi(&self.session, false).await?;
        // `Url::join("sync/stream")` remplace le dernier segment s'il n'y a pas de barre finale.
        // Avec `/sync/`, la requête est `/sync/sync/stream` ; Caddy retire un préfixe et le service reçoit `/sync/stream`.
        let endpoint = format!("{}/sync/", url.trim_end_matches('/'));
        Ok(PowerSyncCredentials { endpoint, token })
    }

    async fn upload_data(&self) -> Result<(), PowerSyncError> {
        let mut transactions = self.db.crud_transactions();
        while let Some(mut tx) = transactions.try_next().await? {
            let crud = std::mem::take(&mut tx.crud);
            for entry in &crud {
                // Un refus (400/403/404/409, table inconnue, DELETE) est consigné et la file avance.
                // Seules les erreurs transitoires (réseau, 5xx) bloquent pour réessai.
                traiter_entree(&self.session, &self.db, entry).await?;
            }
            tx.complete().await?;
        }
        Ok(())
    }
}

async fn jeton_pour_envoi(
    session: &Arc<Mutex<SessionSync>>,
    forcer: bool,
) -> Result<(String, String), PowerSyncError> {
    let SessionSync {
        instance_url: url,
        access_token: token,
        renouveler,
        fermee,
    } = session
        .lock()
        .map_err(|_| upload_err("session sync verrouillée"))?
        .clone();
    let maintenant = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if !forcer && !token.is_empty() && !jeton::jeton_expire_bientot(&token, maintenant) {
        return Ok((url, token));
    }
    match renouveler().await {
        Ok(neuf) => {
            if let Ok(mut session) = session.lock() {
                session.access_token = neuf.clone();
            }
            Ok((url, neuf))
        }
        Err(refus) => {
            if matches!(refus, Refus::JetonRefuse | Refus::SessionFermee) {
                fermee();
            }
            // La file reste intacte : le SDK réessaie, ou l'interface arrête la synchro.
            Err(upload_err(format!(
                "renouvellement du jeton impossible ({refus:?})"
            )))
        }
    }
}

async fn traiter_entree(
    session: &Arc<Mutex<SessionSync>>,
    db: &PowerSyncDatabase,
    entry: &CrudEntry,
) -> Result<(), PowerSyncError> {
    match &entry.update_type {
        UpdateType::Delete => {
            // Intercalaires personnalisés et rattachements : retrait explicite (API DELETE).
            // Les autres tables : refus consigné, file non bloquée (docs/conflits.md § 5).
            if let Some(suppression) = ressource_suppression(&entry.table) {
                return envoyer_delete(session, db, suppression, entry).await;
            }
            consign_refus(
                db,
                &entry.table,
                &entry.id,
                "DELETE",
                None,
                "Les suppressions ne sont pas autorisées.",
            )
            .await?;
            return Ok(());
        }
        UpdateType::Put | UpdateType::Patch => {}
    }

    // Brouillons de message : écriture partielle rejouable (PUT API), sans révision de base.
    if entry.table == TABLE_BROUILLONS_MESSAGE {
        return envoyer_brouillon(session, db, entry).await;
    }

    // États du capital : catégories imbriquées lues en local (une seule création API).
    if entry.table == "capital_etats" && matches!(entry.update_type, UpdateType::Put) {
        return envoyer_capital_etat(session, db, entry).await;
    }
    // Catégories : portées par l'upload de capital_etats ; avancer la file.
    if entry.table == "categories_titres" {
        return Ok(());
    }

    // Corbeille / restauration (soft-delete) : POST dédiés, pas un PATCH métier.
    if matches!(entry.update_type, UpdateType::Patch)
        && (entry.table == "repertoires" || entry.table == "documents")
    {
        if let Some(action) = action_corbeille_depuis_data(entry.data.as_ref()) {
            return envoyer_corbeille_ou_restaurer(session, db, &entry.table, &entry.id, action)
                .await;
        }
    }

    let Some(ressource) = ressource_connue(&entry.table) else {
        consign_refus(
            db,
            &entry.table,
            &entry.id,
            op_label(&entry.update_type),
            None,
            &format!("Table inconnue : {}.", entry.table),
        )
        .await?;
        return Ok(());
    };

    match &entry.update_type {
        UpdateType::Put => envoyer_put(session, db, ressource, entry).await,
        UpdateType::Patch => envoyer_patch(session, db, ressource, entry).await,
        UpdateType::Delete => Ok(()),
    }
}

struct Ressource {
    table: &'static str,
    patch_chemin: fn(&str) -> String,
    put_chemin: fn(&Map<String, Value>) -> Result<String, String>,
    champs_modifiables: &'static [&'static str],
    /// Champs numériques envoyés en entier JSON.
    champs_entiers: &'static [&'static str],
    /// Champs booléens (SQLite stocke 0/1).
    champs_booleens: &'static [&'static str],
}

fn ressource_connue(table: &str) -> Option<&'static Ressource> {
    static CABINETS: Ressource = Ressource {
        table: "cabinets",
        patch_chemin: |id| format!("/api/cabinets/{id}"),
        put_chemin: |_| Err("création de cabinet non prise en charge depuis le poste".into()),
        champs_modifiables: &["nom", "slug"],
        champs_entiers: &[],
        champs_booleens: &[],
    };
    static DOSSIERS: Ressource = Ressource {
        table: "dossiers",
        patch_chemin: |id| format!("/api/dossiers/{id}"),
        put_chemin: |_| Ok("/api/dossiers".into()),
        champs_modifiables: &[
            "nom",
            "chemise",
            "juridiction",
            "numero_rg",
            "type_dossier",
            "etape",
        ],
        champs_entiers: &[],
        champs_booleens: &["restreint"],
    };
    static PARTIES: Ressource = Ressource {
        table: "parties",
        patch_chemin: |id| format!("/api/parties/{id}"),
        put_chemin: |data| {
            let dossier_id = json_text(data.get("dossier_id"))
                .ok_or_else(|| "dossier de la partie absent".to_string())?;
            Ok(format!("/api/dossiers/{dossier_id}/parties"))
        },
        champs_modifiables: &["role", "nom"],
        champs_entiers: &[],
        champs_booleens: &[],
    };
    static TEMPS: Ressource = Ressource {
        table: "temps_saisis",
        patch_chemin: |id| format!("/api/temps/{id}"),
        put_chemin: |_| Ok("/api/temps".into()),
        champs_modifiables: &["minutes", "libelle", "taux_centimes_heure"],
        champs_entiers: &["minutes", "taux_centimes_heure"],
        champs_booleens: &[],
    };
    static DILIGENCES: Ressource = Ressource {
        table: "diligences",
        patch_chemin: |id| format!("/api/diligences/{id}"),
        put_chemin: |_| Ok("/api/diligences".into()),
        champs_modifiables: &[
            "description",
            "type_id",
            "quantite_milli",
            "prix_unitaire_centimes",
            "facturable",
        ],
        champs_entiers: &["quantite_milli", "prix_unitaire_centimes"],
        champs_booleens: &["facturable"],
    };
    static CONVENTIONS: Ressource = Ressource {
        table: "conventions_honoraires",
        patch_chemin: |id| format!("/api/conventions/{id}"),
        put_chemin: |_| Ok("/api/conventions".into()),
        champs_modifiables: &[
            "statut",
            "mode",
            "document_id",
            "signe_nom",
            "motif_levee",
            "levee_le",
            "date_hors_application",
        ],
        champs_entiers: &[],
        champs_booleens: &[],
    };
    static BROUILLONS: Ressource = Ressource {
        table: "brouillons_facture",
        patch_chemin: |id| format!("/api/brouillons-facture/{id}"),
        put_chemin: |_| Ok("/api/brouillons-facture".into()),
        champs_modifiables: &["libelle", "taux_centimes_heure"],
        champs_entiers: &["taux_centimes_heure", "ht_centimes"],
        champs_booleens: &[],
    };
    static TAUX: Ressource = Ressource {
        table: "taux_horaires",
        patch_chemin: |id| format!("/api/taux-horaires/{id}"),
        put_chemin: |_| Ok("/api/taux-horaires".into()),
        champs_modifiables: &["centimes_par_heure"],
        champs_entiers: &["centimes_par_heure"],
        champs_booleens: &[],
    };
    static INTERCALAIRES: Ressource = Ressource {
        table: "intercalaires_personnalises",
        patch_chemin: |id| format!("/api/intercalaires/{id}"),
        put_chemin: |data| {
            let dossier_id = json_text(data.get("dossier_id"))
                .ok_or_else(|| "dossier de l'intercalaire absent".to_string())?;
            Ok(format!("/api/dossiers/{dossier_id}/intercalaires"))
        },
        champs_modifiables: &["nom"],
        champs_entiers: &[],
        champs_booleens: &["restreint"],
    };
    static INTERCALAIRE_ELEMENTS: Ressource = Ressource {
        table: "intercalaire_elements",
        // Pas de PATCH métier (création / détachement seulement).
        patch_chemin: |id| format!("/api/intercalaire-elements/{id}"),
        put_chemin: |data| {
            let intercalaire_id = json_text(data.get("intercalaire_id"))
                .ok_or_else(|| "intercalaire du rattachement absent".to_string())?;
            Ok(format!("/api/intercalaires/{intercalaire_id}/elements"))
        },
        champs_modifiables: &[],
        champs_entiers: &[],
        champs_booleens: &["restreint"],
    };
    static CONTACTS: Ressource = Ressource {
        table: "contacts",
        patch_chemin: |id| format!("/api/contacts/{id}"),
        put_chemin: |_| Ok("/api/contacts".into()),
        champs_modifiables: &[
            "nom",
            "siren",
            "numero_tva",
            "type_client",
            "civilite",
            "accord",
            "prenoms",
            "nom_naissance",
            "date_naissance",
            "lieu_naissance",
            "nationalite",
            "profession",
            "forme",
            "monnaie",
            "greffe_rcs",
            "activite",
            "profession_reglementee",
            "barreau",
            "toque",
            "specialite",
            "cour_appel",
            "situation_familiale",
        ],
        champs_entiers: &["capital_centimes"],
        champs_booleens: &[],
    };
    static COORDONNEES: Ressource = Ressource {
        table: "contact_coordonnees",
        patch_chemin: |id| format!("/api/coordonnees/{id}"),
        put_chemin: |data| {
            let contact_id = json_text(data.get("contact_id"))
                .ok_or_else(|| "contact de la coordonnée absent".to_string())?;
            Ok(format!("/api/contacts/{contact_id}/coordonnees"))
        },
        champs_modifiables: &["genre", "usage", "valeur", "pays"],
        champs_entiers: &[],
        champs_booleens: &["principale"],
    };
    static LIENS_CONTACT: Ressource = Ressource {
        table: "contact_liens",
        patch_chemin: |id| format!("/api/contact-liens/{id}"),
        put_chemin: |data| {
            let source = json_text(data.get("contact_source_id"))
                .ok_or_else(|| "contact source du lien absent".to_string())?;
            Ok(format!("/api/contacts/{source}/liens"))
        },
        champs_modifiables: &[
            "type_lien",
            "fonction",
            "libelle",
            "pour_le_compte_de",
            "debut",
            "fin",
            "source",
            "note",
        ],
        champs_entiers: &[],
        champs_booleens: &["represente_societe"],
    };
    static NOTES_CONTACT: Ressource = Ressource {
        table: "contact_notes",
        patch_chemin: |id| format!("/api/contact-notes/{id}"),
        put_chemin: |data| {
            let contact_id = json_text(data.get("contact_id"))
                .ok_or_else(|| "contact de la note absent".to_string())?;
            Ok(format!("/api/contacts/{contact_id}/notes"))
        },
        champs_modifiables: &["texte"],
        champs_entiers: &[],
        champs_booleens: &[],
    };
    static INTERVENANTS: Ressource = Ressource {
        table: "dossier_intervenants",
        patch_chemin: |id| format!("/api/intervenants/{id}"),
        put_chemin: |data| {
            let dossier_id = json_text(data.get("dossier_id"))
                .ok_or_else(|| "dossier de l'intervenant absent".to_string())?;
            Ok(format!("/api/dossiers/{dossier_id}/intervenants"))
        },
        champs_modifiables: &["note"],
        champs_entiers: &[],
        champs_booleens: &[],
    };
    static DOSSIER_LIENS: Ressource = Ressource {
        table: "dossier_liens",
        patch_chemin: |id| format!("/api/dossier-liens/{id}"),
        put_chemin: |data| {
            let dossier_id = json_text(data.get("dossier_id"))
                .ok_or_else(|| "dossier du lien absent".to_string())?;
            Ok(format!("/api/dossiers/{dossier_id}/liens"))
        },
        champs_modifiables: &[],
        champs_entiers: &[],
        champs_booleens: &["restreint"],
    };
    static AGENDA: Ressource = Ressource {
        table: "agenda_elements",
        patch_chemin: |id| format!("/api/agenda/{id}"),
        put_chemin: |data| {
            let dossier_id = json_text(data.get("dossier_id"))
                .ok_or_else(|| "dossier de l'agenda absent".to_string())?;
            Ok(format!("/api/dossiers/{dossier_id}/agenda"))
        },
        champs_modifiables: &[
            "titre",
            "debut",
            "rappel_le",
            "origine_calcul",
            "augmentation_mois",
            "date_expedition_calcul",
            "date_remise_calcul",
            "fait_le",
            "debut_manuel",
            "type_element",
            "note",
        ],
        champs_entiers: &["augmentation_mois"],
        champs_booleens: &["restreint", "debut_manuel"],
    };
    static PARTICIPATION_GROUPES: Ressource = Ressource {
        table: "participation_groupes",
        patch_chemin: |id| format!("/api/participation-groupes/{id}"),
        put_chemin: |data| {
            let societe_id = json_text(data.get("societe_id"))
                .ok_or_else(|| "société du groupe absente".to_string())?;
            Ok(format!("/api/contacts/{societe_id}/participation-groupes"))
        },
        champs_modifiables: &["genre", "nombre_titres", "categorie_libelle"],
        champs_entiers: &["nombre_titres"],
        champs_booleens: &[],
    };
    static PARTICIPATIONS: Ressource = Ressource {
        table: "participations",
        patch_chemin: |id| format!("/api/participations/{id}"),
        put_chemin: |data| {
            let societe_id = json_text(data.get("societe_id"))
                .ok_or_else(|| "société de la participation absente".to_string())?;
            Ok(format!("/api/contacts/{societe_id}/participations"))
        },
        champs_modifiables: &[
            "detenteur_id",
            "categorie_libelle",
            "nombre_titres",
            "mode",
            "groupe_id",
            "date_entree",
            "date_sortie",
            "origine",
            "source",
            "note",
        ],
        champs_entiers: &["nombre_titres"],
        champs_booleens: &[],
    };
    static REPERTOIRES: Ressource = Ressource {
        table: "repertoires",
        patch_chemin: |id| format!("/api/repertoires/{id}"),
        put_chemin: |_| Ok("/api/repertoires".into()),
        champs_modifiables: &["nom", "parent_id", "ordre"],
        champs_entiers: &["ordre"],
        champs_booleens: &[],
    };
    static DOCUMENTS: Ressource = Ressource {
        table: "documents",
        patch_chemin: |id| format!("/api/documents/{id}"),
        put_chemin: |_| {
            Err("création de document hors dépôt non prise en charge depuis le poste".into())
        },
        champs_modifiables: &["nom", "repertoire_id"],
        champs_entiers: &[],
        champs_booleens: &[],
    };
    match table {
        "cabinets" => Some(&CABINETS),
        "dossiers" => Some(&DOSSIERS),
        "parties" => Some(&PARTIES),
        "temps_saisis" => Some(&TEMPS),
        "diligences" => Some(&DILIGENCES),
        "conventions_honoraires" => Some(&CONVENTIONS),
        "brouillons_facture" => Some(&BROUILLONS),
        "taux_horaires" => Some(&TAUX),
        "intercalaires_personnalises" => Some(&INTERCALAIRES),
        "intercalaire_elements" => Some(&INTERCALAIRE_ELEMENTS),
        "contacts" => Some(&CONTACTS),
        "contact_coordonnees" => Some(&COORDONNEES),
        "contact_liens" => Some(&LIENS_CONTACT),
        "contact_notes" => Some(&NOTES_CONTACT),
        "dossier_intervenants" => Some(&INTERVENANTS),
        "dossier_liens" => Some(&DOSSIER_LIENS),
        "agenda_elements" => Some(&AGENDA),
        "participation_groupes" => Some(&PARTICIPATION_GROUPES),
        "participations" => Some(&PARTICIPATIONS),
        "repertoires" => Some(&REPERTOIRES),
        "documents" => Some(&DOCUMENTS),
        _ => None,
    }
}

struct Suppression {
    table: &'static str,
    chemin: fn(&str) -> String,
}

fn ressource_suppression(table: &str) -> Option<&'static Suppression> {
    static INTERCALAIRES: Suppression = Suppression {
        table: "intercalaires_personnalises",
        chemin: |id| format!("/api/intercalaires/{id}"),
    };
    static ELEMENTS: Suppression = Suppression {
        table: "intercalaire_elements",
        chemin: |id| format!("/api/intercalaire-elements/{id}"),
    };
    static AGENDA: Suppression = Suppression {
        table: "agenda_elements",
        chemin: |id| format!("/api/agenda/{id}"),
    };
    static BROUILLONS_MESSAGE: Suppression = Suppression {
        table: TABLE_BROUILLONS_MESSAGE,
        chemin: |id| format!("/api/messagerie/brouillons/{id}"),
    };
    match table {
        "intercalaires_personnalises" => Some(&INTERCALAIRES),
        "intercalaire_elements" => Some(&ELEMENTS),
        "agenda_elements" => Some(&AGENDA),
        "brouillons_message" => Some(&BROUILLONS_MESSAGE),
        _ => None,
    }
}

async fn envoyer_delete(
    session: &Arc<Mutex<SessionSync>>,
    db: &PowerSyncDatabase,
    suppression: &Suppression,
    entry: &CrudEntry,
) -> Result<(), PowerSyncError> {
    let mut body = Map::new();
    body.insert(
        "idempotence_cle".into(),
        json!(format!("{}:{}:delete", entry.id, suppression.table)),
    );
    if suppression.table == "agenda_elements" {
        body.insert("confirmer".into(), json!(true));
    }
    let chemin = (suppression.chemin)(&entry.id);
    envoyer_http(
        session,
        db,
        suppression.table,
        &entry.id,
        "DELETE",
        &chemin,
        &body,
    )
    .await
}

/// Table des brouillons de message (J11) : propre à son auteur, écrite par le poste (hors ligne comprise).
const TABLE_BROUILLONS_MESSAGE: &str = "brouillons_message";

/// Opération interne : écriture partielle d'un brouillon, envoyée en HTTP PUT sur son identifiant.
const OPERATION_PUT_API: &str = "PUT_API";

/// Valeur texte non vide d'une colonne, sinon rien.
fn texte_non_vide<'a>(data: &'a Map<String, Value>, colonne: &str) -> Option<&'a str> {
    data.get(colonne)
        .and_then(Value::as_str)
        .filter(|texte| !texte.is_empty())
}

/// Lignes d'une colonne texte « une valeur par ligne » : vides retirées, espaces autour retirés.
fn lignes_de_colonne(valeur: &Value) -> Vec<Value> {
    valeur
        .as_str()
        .unwrap_or_default()
        .split('\n')
        .map(str::trim)
        .filter(|ligne| !ligne.is_empty())
        .map(|ligne| json!(ligne))
        .collect()
}

/// Corps de l'écriture partielle d'un brouillon (`PUT /messagerie/brouillons/{id}`) depuis les colonnes
/// locales que l'entrée de la file porte. Seules les colonnes présentes partent (une mise à jour locale d'un
/// champ reste une écriture d'un champ). Les colonnes que le serveur pose (cabinet, auteur, pièces,
/// révision, dates) ne partent jamais. `dossier_id` vide détache le brouillon, `en_reponse_a` vide efface le fil.
fn corps_brouillon(data: &Map<String, Value>) -> Map<String, Value> {
    let mut corps = Map::new();
    for colonne in ["compte_id", "genre", "origine_message_id"] {
        if let Some(valeur) = texte_non_vide(data, colonne) {
            corps.insert(colonne.to_string(), json!(valeur));
        }
    }
    for colonne in ["objet", "corps_html", "corps"] {
        if let Some(valeur) = data.get(colonne).and_then(Value::as_str) {
            corps.insert(colonne.to_string(), json!(valeur));
        }
    }
    if data.contains_key("dossier_id") {
        let valeur = match texte_non_vide(data, "dossier_id") {
            Some(id) => json!(id),
            None => Value::Null,
        };
        corps.insert("dossier_id".to_string(), valeur);
    }
    if data.contains_key("en_reponse_a") {
        let valeur = data
            .get("en_reponse_a")
            .and_then(Value::as_str)
            .unwrap_or_default();
        corps.insert("en_reponse_a".to_string(), json!(valeur));
    }
    for (colonne, champ) in [
        ("a", "a"),
        ("cc", "cc"),
        ("cci", "cci"),
        ("references_texte", "references"),
    ] {
        if let Some(valeur) = data.get(colonne) {
            corps.insert(champ.to_string(), Value::Array(lignes_de_colonne(valeur)));
        }
    }
    corps
}

async fn envoyer_brouillon(
    session: &Arc<Mutex<SessionSync>>,
    db: &PowerSyncDatabase,
    entry: &CrudEntry,
) -> Result<(), PowerSyncError> {
    let data = entry.data.as_ref().cloned().unwrap_or_default();
    let corps = corps_brouillon(&data);
    let chemin = format!("/api/messagerie/brouillons/{}", entry.id);
    envoyer_http(
        session,
        db,
        TABLE_BROUILLONS_MESSAGE,
        &entry.id,
        OPERATION_PUT_API,
        &chemin,
        &corps,
    )
    .await
}

fn op_label(op: &UpdateType) -> &'static str {
    match op {
        UpdateType::Put => "PUT",
        UpdateType::Patch => "PATCH",
        UpdateType::Delete => "DELETE",
    }
}

async fn envoyer_patch(
    session: &Arc<Mutex<SessionSync>>,
    db: &PowerSyncDatabase,
    ressource: &Ressource,
    entry: &CrudEntry,
) -> Result<(), PowerSyncError> {
    let data = entry.data.as_ref().cloned().unwrap_or_default();
    let mut champs = Map::new();
    for nom in ressource.champs_modifiables {
        if let Some(valeur) = data.get(*nom) {
            champs.insert((*nom).to_string(), valeur.clone());
        }
    }
    // Une modification d'un seul champ part ; on n'exige aucun champ accompagnateur.
    // S'il n'y a aucun champ métier, on envoie quand même la révision pour ne pas retirer
    // silencieusement l'entrée : le serveur répondra 400 et le refus sera consigné.
    let base_revision = lire_revision(db, ressource.table, &entry.id).await?;
    let idempotence_cle = cle_idempotence(&entry.id, base_revision, &champs);
    let mut body = Map::new();
    body.insert("base_revision".into(), json!(base_revision));
    body.insert("idempotence_cle".into(), json!(idempotence_cle));
    for (k, v) in champs {
        let normalisee = normaliser_valeur(ressource, &k, v);
        body.insert(k, normalisee);
    }
    let chemin = (ressource.patch_chemin)(&entry.id);
    envoyer_http(
        session,
        db,
        ressource.table,
        &entry.id,
        "PATCH",
        &chemin,
        &body,
    )
    .await
}

async fn envoyer_put(
    session: &Arc<Mutex<SessionSync>>,
    db: &PowerSyncDatabase,
    ressource: &Ressource,
    entry: &CrudEntry,
) -> Result<(), PowerSyncError> {
    let data = entry.data.as_ref().cloned().unwrap_or_default();
    let chemin = match (ressource.put_chemin)(&data) {
        Ok(c) => c,
        Err(message) => {
            consign_refus(db, ressource.table, &entry.id, "PUT", None, &message).await?;
            return Ok(());
        }
    };
    let body = corps_put(ressource, &entry.id, &data);
    envoyer_http(
        session,
        db,
        ressource.table,
        &entry.id,
        "PUT",
        &chemin,
        &body,
    )
    .await
}

/// Colonnes d'une création locale que l'API accepte, quand la ressource en limite la liste : seules celles-là
/// partent, tout le reste est posé par le serveur (cabinet, révision, dates, auteur). Les autres ressources
/// envoient toutes les colonnes présentes, comme avant.
fn champs_creation(table: &str) -> Option<&'static [&'static str]> {
    match table {
        // Le contact source est dans le chemin (`/contacts/{source}/liens`), jamais dans le corps.
        "contact_liens" => Some(&[
            "contact_cible_id",
            "type_lien",
            "fonction",
            "libelle",
            "represente_societe",
            "pour_le_compte_de",
            "debut",
            "fin",
            "source",
            "note",
        ]),
        // Le contact est dans le chemin ; l'auteur et les dates de la note sont posés par le serveur.
        "contact_notes" => Some(&["texte"]),
        "contacts" => Some(&[
            "nature",
            "nom",
            "type_client",
            "civilite",
            "accord",
            "prenoms",
            "nom_naissance",
            "date_naissance",
            "lieu_naissance",
            "nationalite",
            "profession",
            "profession_reglementee",
            "siren",
            "numero_tva",
            "forme",
            "capital_centimes",
            "monnaie",
            "greffe_rcs",
            "activite",
            "barreau",
            "toque",
            "specialite",
            "cour_appel",
            "situation_familiale",
        ]),
        // La société est dans le chemin.
        "participations" => Some(&[
            "detenteur_id",
            "categorie_libelle",
            "nombre_titres",
            "mode",
            "groupe_id",
            "date_entree",
            "date_sortie",
            "origine",
            "source",
            "note",
        ]),
        "participation_groupes" => Some(&["genre", "nombre_titres", "categorie_libelle"]),
        "diligences" => Some(&[
            "dossier_id",
            "date_diligence",
            "type_id",
            "quantite_milli",
            "prix_unitaire_centimes",
            "description",
            "facturable",
            "origine",
        ]),
        "conventions_honoraires" => Some(&[
            "dossier_id",
            "statut",
            "mode",
            "document_id",
            "signe_nom",
            "motif_levee",
            "levee_le",
            "date_hors_application",
        ]),
        "repertoires" => Some(&["dossier_id", "parent_id", "nom", "ordre"]),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ActionCorbeille {
    Mettre,
    Restaurer,
}

/// Détecte un soft-delete / une restauration d'après les colonnes locales changées.
fn action_corbeille_depuis_data(data: Option<&Map<String, Value>>) -> Option<ActionCorbeille> {
    let data = data?;
    let valeur = data.get("supprime_le")?;
    match valeur {
        Value::Null => Some(ActionCorbeille::Restaurer),
        Value::String(s) if s.trim().is_empty() => Some(ActionCorbeille::Restaurer),
        Value::String(_) => Some(ActionCorbeille::Mettre),
        _ => Some(ActionCorbeille::Mettre),
    }
}

async fn envoyer_corbeille_ou_restaurer(
    session: &Arc<Mutex<SessionSync>>,
    db: &PowerSyncDatabase,
    table: &str,
    id: &str,
    action: ActionCorbeille,
) -> Result<(), PowerSyncError> {
    let segment = if table == "documents" {
        "documents"
    } else {
        "repertoires"
    };
    let suffixe = match action {
        ActionCorbeille::Mettre => "corbeille",
        ActionCorbeille::Restaurer => "restaurer",
    };
    let chemin = format!("/api/{segment}/{id}/{suffixe}");
    let body = json!({
        "idempotence_cle": format!("{id}:{suffixe}"),
    });
    let etiquette = match action {
        ActionCorbeille::Mettre => "CORBEILLE",
        ActionCorbeille::Restaurer => "RESTAURER",
    };
    envoyer_http_post(session, db, table, id, etiquette, &chemin, &body).await
}

/// POST JSON (corbeille / restaurer) — même traitement des refus que `envoyer_http`.
async fn envoyer_http_post(
    session: &Arc<Mutex<SessionSync>>,
    db: &PowerSyncDatabase,
    table: &str,
    id: &str,
    operation: &str,
    chemin: &str,
    body: &impl Serialize,
) -> Result<(), PowerSyncError> {
    let mut dernier = None;
    for tentative in 0..2 {
        let (instance_url, token) = jeton_pour_envoi(session, tentative == 1).await?;
        let url = format!("{}{chemin}", instance_url.trim_end_matches('/'));
        let client = client_envoi()?;
        let response = client
            .post(&url)
            .bearer_auth(token)
            .json(body)
            .send()
            .await?;
        let status = response.status();
        let corps = response.text().await.unwrap_or_default();
        if status == StatusCode::OK || status == StatusCode::CREATED {
            return Ok(());
        }
        if status == StatusCode::UNAUTHORIZED && tentative == 0 {
            continue;
        }
        if status == StatusCode::UNAUTHORIZED {
            return Err(upload_err(format!("{operation} {table}/{id} → HTTP 401")));
        }
        if est_refus_definitif(status) {
            let message = message_refus(&corps, status);
            consign_refus(db, table, id, operation, Some(status.as_u16()), &message).await?;
            return Ok(());
        }
        dernier = Some(format!(
            "{operation} {table}/{id} → HTTP {} {}",
            status.as_u16(),
            corps.chars().take(160).collect::<String>()
        ));
        break;
    }
    Err(upload_err(dernier.unwrap_or_else(|| {
        format!("{operation} {table}/{id} : envoi impossible")
    })))
}

/// Création d'un état du capital hors ligne : lit les catégories locales et les envoie imbriquées.
async fn envoyer_capital_etat(
    session: &Arc<Mutex<SessionSync>>,
    db: &PowerSyncDatabase,
    entry: &CrudEntry,
) -> Result<(), PowerSyncError> {
    let data = entry.data.as_ref().cloned().unwrap_or_default();
    let societe_id = match json_text(data.get("societe_id")) {
        Some(id) => id,
        None => {
            consign_refus(
                db,
                "capital_etats",
                &entry.id,
                "PUT",
                None,
                "société de l'état absente",
            )
            .await?;
            return Ok(());
        }
    };
    let categories = {
        let conn = db.writer().await?;
        let mut stmt = conn
            .prepare(
                "SELECT id, libelle, nombre_titres, voix_par_titre FROM categories_titres WHERE capital_etat_id = ?1",
            )
            .map_err(|err| upload_err(format!("catégories capital : {err}")))?;
        let lignes = stmt
            .query_map(rusqlite::params![entry.id.as_str()], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "libelle": row.get::<_, String>(1)?,
                    "nombre_titres": row.get::<_, i64>(2)?,
                    "voix_par_titre": row.get::<_, i64>(3)?,
                }))
            })
            .map_err(|err| upload_err(format!("lecture catégories : {err}")))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| upload_err(format!("catégories : {err}")))?;
        lignes
    };
    if categories.is_empty() {
        consign_refus(
            db,
            "capital_etats",
            &entry.id,
            "PUT",
            None,
            "Au moins une catégorie de titres",
        )
        .await?;
        return Ok(());
    }
    let mut body = Map::new();
    body.insert("id".into(), json!(entry.id));
    body.insert(
        "idempotence_cle".into(),
        json!(format!("{}:capital_etats:put", entry.id)),
    );
    for cle in ["date_effet", "monnaie", "nature_titres", "source"] {
        if let Some(v) = data.get(cle) {
            body.insert(cle.into(), v.clone());
        }
    }
    if let Some(v) = data.get("montant_centimes") {
        body.insert(
            "montant_centimes".into(),
            match v {
                Value::Number(_) => v.clone(),
                Value::String(s) => s
                    .parse::<i64>()
                    .map(Value::from)
                    .unwrap_or_else(|_| v.clone()),
                _ => v.clone(),
            },
        );
    }
    if let Some(v) = data.get("capital_variable") {
        let bool_v = match v {
            Value::Bool(b) => *b,
            Value::Number(n) => n.as_i64().unwrap_or(0) != 0,
            Value::String(s) => s == "1" || s.eq_ignore_ascii_case("true"),
            _ => false,
        };
        body.insert("capital_variable".into(), Value::Bool(bool_v));
    }
    body.insert("categories".into(), Value::Array(categories));
    let chemin = format!("/api/contacts/{societe_id}/capital-etats");
    envoyer_http(
        session,
        db,
        "capital_etats",
        &entry.id,
        "PUT",
        &chemin,
        &body,
    )
    .await
}

/// Corps de la création (`POST`) d'une ligne écrite localement : l'identifiant du client, une clé d'idempotence
/// stable (un rejeu ne crée rien de plus) et les colonnes locales, les booléens et les entiers normalisés.
fn corps_put(ressource: &Ressource, id: &str, data: &Map<String, Value>) -> Map<String, Value> {
    let mut body = Map::new();
    body.insert("id".into(), json!(id));
    body.insert(
        "idempotence_cle".into(),
        json!(format!("{id}:{}:put", ressource.table)),
    );
    let retenues = champs_creation(ressource.table);
    for (k, v) in data {
        if k == "id" {
            continue;
        }
        if let Some(liste) = retenues {
            if !liste.contains(&k.as_str()) {
                continue;
            }
        }
        body.insert(k.clone(), normaliser_valeur(ressource, k, v.clone()));
    }
    // Une fiche née d'une proposition du registre porte sa marque d'import : l'API la pose elle-même
    // (`depuis_registre`), le poste n'envoie ni la source ni la date d'import.
    if ressource.table == "contacts" && texte_non_vide(data, "source_import").is_some() {
        body.insert("depuis_registre".into(), json!(true));
    }
    body
}

fn normaliser_valeur(ressource: &Ressource, cle: &str, valeur: Value) -> Value {
    if ressource.champs_booleens.contains(&cle) {
        return match &valeur {
            Value::Bool(_) => valeur,
            Value::Number(n) => Value::Bool(n.as_i64().unwrap_or(0) != 0),
            Value::String(s) => Value::Bool(s == "1" || s.eq_ignore_ascii_case("true")),
            _ => valeur,
        };
    }
    if ressource.champs_entiers.contains(&cle) {
        match &valeur {
            Value::Number(_) => valeur,
            Value::String(s) => s.parse::<i64>().map(Value::from).unwrap_or(valeur),
            Value::Bool(b) => Value::from(i64::from(*b)),
            _ => valeur,
        }
    } else {
        valeur
    }
}

fn cle_idempotence(id: &str, base_revision: i64, champs: &Map<String, Value>) -> String {
    let mut parties: Vec<String> = champs.iter().map(|(k, v)| format!("{k}={}", v)).collect();
    parties.sort();
    format!("{id}:{base_revision}:{}", parties.join("|"))
}

async fn envoyer_http(
    session: &Arc<Mutex<SessionSync>>,
    db: &PowerSyncDatabase,
    table: &str,
    id: &str,
    operation: &str,
    chemin: &str,
    body: &impl Serialize,
) -> Result<(), PowerSyncError> {
    for tentative in 0..2 {
        let (instance_url, token) = jeton_pour_envoi(session, tentative == 1).await?;
        let url = format!("{}{chemin}", instance_url.trim_end_matches('/'));
        let client = client_envoi()?;
        let request = match operation {
            "PATCH" => client.patch(&url),
            // PUT local → POST création côté API (idempotence_cle).
            "PUT" => client.post(&url),
            // DELETE local → DELETE API (corps idempotence_cle) pour intercalaires / rattachements.
            "DELETE" => client.delete(&url),
            // Brouillon de message : écriture partielle rejouable, dernière écriture gagnante.
            OPERATION_PUT_API => client.put(&url),
            other => {
                consign_refus(
                    db,
                    table,
                    id,
                    other,
                    None,
                    &format!("Opération non prise en charge : {other}."),
                )
                .await?;
                return Ok(());
            }
        };
        let response = request.bearer_auth(token).json(body).send().await?;
        let status = response.status();
        let corps = response.text().await.unwrap_or_default();
        if status == StatusCode::OK || status == StatusCode::CREATED {
            // Aligner la révision locale sur la réponse : le PATCH local ne touche pas
            // `revision`, et sans téléchargement immédiat la base_revision suivante serait périmée.
            if let Ok(valeur) = serde_json::from_str::<Value>(&corps) {
                if let Some(rev) = valeur.get("revision").and_then(Value::as_i64) {
                    let _ = appliquer_revision_locale(db, table, id, rev).await;
                }
            }
            return Ok(());
        }
        // Un brouillon supprimé ici avant d'avoir atteint le serveur n'y existe pas : rien à retirer, rien à signaler.
        if operation == "DELETE"
            && table == TABLE_BROUILLONS_MESSAGE
            && status == StatusCode::NOT_FOUND
        {
            return Ok(());
        }
        if status == StatusCode::UNAUTHORIZED && tentative == 0 {
            continue;
        }
        if status == StatusCode::UNAUTHORIZED {
            // 401 transitoire : la file reste intacte (pas de refus consigné).
            return Err(upload_err(format!("upload {table} rejeté (401)")));
        }
        if est_refus_definitif(status) {
            let message = message_refus(&corps, status);
            let etiquette = if operation == OPERATION_PUT_API {
                "PUT"
            } else {
                operation
            };
            consign_refus(db, table, id, etiquette, Some(status.as_u16()), &message).await?;
            return Ok(());
        }
        return Err(upload_err(format!(
            "upload {table} rejeté ({status}) {corps}"
        )));
    }
    Err(upload_err(format!("upload {table} : jeton non renouvelé")))
}

fn est_refus_definitif(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::BAD_REQUEST
            | StatusCode::FORBIDDEN
            | StatusCode::NOT_FOUND
            | StatusCode::CONFLICT
            | StatusCode::UNPROCESSABLE_ENTITY
    )
}

fn message_refus(corps: &str, status: StatusCode) -> String {
    if let Ok(valeur) = serde_json::from_str::<Value>(corps) {
        for cle in ["message", "erreur", "error", "detail"] {
            if let Some(texte) = valeur.get(cle).and_then(Value::as_str) {
                let t = texte.trim();
                if !t.is_empty() {
                    return t.to_string();
                }
            }
        }
    }
    let brut = corps.trim();
    if !brut.is_empty() {
        return brut.chars().take(400).collect();
    }
    format!("Modification refusée ({status}).")
}

async fn consign_refus(
    db: &PowerSyncDatabase,
    table: &str,
    enregistrement_id: &str,
    operation: &str,
    statut: Option<u16>,
    message: &str,
) -> Result<(), PowerSyncError> {
    let conn = db.writer().await?;
    // Table locale PowerSync (`localOnly` dans AppSchema) : ne pas recréer un DDL parallèle.
    // Id unique à chaque refus pour ne jamais bloquer la file (UNIQUE).
    let id = format!(
        "refus-{}-{}-{}-{}",
        table,
        enregistrement_id,
        chrono_compact(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0)
    );
    let cree_le = chrono_iso();
    conn.execute(
        "INSERT OR REPLACE INTO refus_sync (id, table_cible, enregistrement_id, operation, statut, message, cree_le)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            id,
            table,
            enregistrement_id,
            operation,
            statut.map(i64::from),
            message,
            cree_le,
        ],
    )
    .map_err(|err| upload_err(format!("écriture refus_sync : {err}")))?;
    eprintln!("refus sync: {table}/{enregistrement_id} {operation} → {message}");
    Ok(())
}

fn chrono_iso() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

fn chrono_compact() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis().to_string())
        .unwrap_or_else(|_| "0".into())
}

fn json_text(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|s| !s.is_empty())
}

async fn lire_revision(
    db: &PowerSyncDatabase,
    table: &str,
    id: &str,
) -> Result<i64, PowerSyncError> {
    let conn = db.reader().await?;
    let depuis_edition: i64 = conn
        .query_row(
            "SELECT revision FROM revision_edition WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    let sql = match table {
        "cabinets" => "SELECT revision FROM cabinets WHERE id = ?1",
        "dossiers" => "SELECT revision FROM dossiers WHERE id = ?1",
        "parties" => "SELECT revision FROM parties WHERE id = ?1",
        "temps_saisis" => "SELECT revision FROM temps_saisis WHERE id = ?1",
        "diligences" => "SELECT revision FROM diligences WHERE id = ?1",
        "conventions_honoraires" => "SELECT revision FROM conventions_honoraires WHERE id = ?1",
        "brouillons_facture" => "SELECT revision FROM brouillons_facture WHERE id = ?1",
        "taux_horaires" => "SELECT revision FROM taux_horaires WHERE id = ?1",
        "intercalaires_personnalises" => {
            "SELECT revision FROM intercalaires_personnalises WHERE id = ?1"
        }
        "intercalaire_elements" => "SELECT revision FROM intercalaire_elements WHERE id = ?1",
        "contacts" => "SELECT revision FROM contacts WHERE id = ?1",
        "contact_liens" => "SELECT revision FROM contact_liens WHERE id = ?1",
        "contact_notes" => "SELECT revision FROM contact_notes WHERE id = ?1",
        "dossier_liens" => "SELECT revision FROM dossier_liens WHERE id = ?1",
        "agenda_elements" => "SELECT revision FROM agenda_elements WHERE id = ?1",
        _ => return Ok(depuis_edition.max(1)),
    };
    let depuis_ligne: i64 = conn
        .query_row(sql, [id], |row| row.get::<_, i64>(0))
        .unwrap_or(0);
    // Même règle que `memoriserRevision` (poste) : la base est la révision vue
    // (ligne synchronisée ou édition locale après PATCH), jamais l'une seule.
    Ok(depuis_ligne.max(depuis_edition).max(1))
}

async fn appliquer_revision_locale(
    db: &PowerSyncDatabase,
    table: &str,
    id: &str,
    revision: i64,
) -> Result<(), PowerSyncError> {
    let _ = table;
    let conn = db.writer().await?;
    // Uniquement la table locale : un UPDATE sur la ligne synchronisée créerait un
    // PATCH sans champ métier → 400 « Aucun champ à appliquer » en boucle.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS revision_edition (id TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
        [],
    )
    .map_err(|err| upload_err(format!("revision_edition : {err}")))?;
    conn.execute(
        "INSERT INTO revision_edition (id, revision) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET revision = excluded.revision",
        rusqlite::params![id, revision],
    )
    .map_err(|err| upload_err(format!("revision_edition upsert : {err}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jeton::essais::{jeton_de, Instance};
    use crate::lieux::essais::Dossier;
    use crate::non_envoyees::essais::{base_aux_tables, base_du_sdk};
    use powersync::schema::{Column, Table};
    use serde_json::json;
    use std::sync::atomic::{AtomicU32, Ordering};

    /// Session de la synchro sans jeton : `reponse` est rendue à chaque renouvellement.
    struct Banc {
        session: Arc<Mutex<SessionSync>>,
        renouvellements: Arc<AtomicU32>,
        fermetures: Arc<AtomicU32>,
    }

    impl Banc {
        fn nouveau(instance_url: &str, reponse: Result<String, Refus>) -> Self {
            let renouvellements = Arc::new(AtomicU32::new(0));
            let fermetures = Arc::new(AtomicU32::new(0));
            let (compte, signale) = (Arc::clone(&renouvellements), Arc::clone(&fermetures));
            let session = SessionSync {
                instance_url: instance_url.to_owned(),
                access_token: String::new(),
                renouveler: Arc::new(move || {
                    compte.fetch_add(1, Ordering::SeqCst);
                    let reponse = reponse.clone();
                    Box::pin(async move { reponse })
                }),
                fermee: Arc::new(move || {
                    signale.fetch_add(1, Ordering::SeqCst);
                }),
            };
            Self {
                session: Arc::new(Mutex::new(session)),
                renouvellements,
                fermetures,
            }
        }
    }

    #[tokio::test]
    async fn le_jeton_est_renouvele_une_fois_puis_reutilise() {
        let acces = jeton_de("cab", "util", "a");
        let banc = Banc::nouveau("http://instance.example", Ok(acces.clone()));
        for _ in 0..2 {
            let (url, jeton) = jeton_pour_envoi(&banc.session, false).await.expect("jeton");
            assert_eq!((url.as_str(), &jeton), ("http://instance.example", &acces));
        }
        assert_eq!(banc.renouvellements.load(Ordering::SeqCst), 1);
        jeton_pour_envoi(&banc.session, true).await.expect("jeton");
        assert_eq!(banc.renouvellements.load(Ordering::SeqCst), 2);
        assert_eq!(banc.fermetures.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn seule_une_session_disparue_est_signalee() {
        for (refus, signale) in [
            (Refus::JetonRefuse, 1),
            (Refus::SessionFermee, 1),
            (Refus::SessionVerrouillee, 0),
            (Refus::Indisponible, 0),
            (Refus::Trousseau, 0),
        ] {
            let banc = Banc::nouveau("http://instance.example", Err(refus));
            assert!(jeton_pour_envoi(&banc.session, false).await.is_err());
            assert_eq!(banc.fermetures.load(Ordering::SeqCst), signale, "{refus:?}");
        }
    }

    #[tokio::test]
    async fn l_envoi_de_la_file_ne_suit_aucune_redirection() {
        let dossier = Dossier::nouveau();
        let base = base_du_sdk(&dossier.lieux("a").base(), &[]);
        for statut in [
            "307 Temporary Redirect",
            "308 Permanent Redirect",
            "302 Found",
        ] {
            let ailleurs = Instance::repondant("200 OK", "", "{}");
            let entete = format!("location: {}/vol\r\n", ailleurs.adresse);
            let instance = Instance::repondant(statut, &entete, "");
            let banc = Banc::nouveau(&instance.adresse, Ok(jeton_de("cab", "util", "a")));
            let corps = json!({ "nom": "Dossier fictif" });
            for operation in ["PATCH", "PUT", "DELETE", OPERATION_PUT_API] {
                let envoi = envoyer_http(
                    &banc.session,
                    &base,
                    "dossiers",
                    "id",
                    operation,
                    "/api/dossiers/id",
                    &corps,
                );
                assert!(envoi.await.is_err(), "{statut} {operation}");
            }
            let corbeille = envoyer_http_post(
                &banc.session,
                &base,
                "documents",
                "id",
                "CORBEILLE",
                "/api/documents/id/corbeille",
                &corps,
            );
            assert!(corbeille.await.is_err(), "{statut}");
            let recues = instance.recues();
            assert_eq!(recues.len(), 5, "{statut}");
            assert!(recues.iter().all(|r| r.contains("Dossier fictif")));
            assert!(ailleurs.recues().is_empty(), "{statut} : écriture partie");
        }
    }

    /// Corps JSON d'une requête reçue par l'instance d'essai.
    fn corps_recu(requete: &str) -> Value {
        let (_, corps) = requete.split_once("\r\n\r\n").expect("corps");
        serde_json::from_str(corps).expect("json")
    }

    #[tokio::test]
    async fn un_element_d_agenda_refuse_est_consigne_et_la_file_continue() {
        let dossier = Dossier::nouveau();
        let lieux = dossier.lieux("a");
        let base = base_aux_tables(
            &lieux.base(),
            vec![
                Table::create(
                    "agenda_elements",
                    vec![
                        Column::text("dossier_id"),
                        Column::text("debut"),
                        Column::text("rappel_le"),
                        Column::text("fait_le"),
                        Column::integer("debut_manuel"),
                        Column::text("type_element"),
                        Column::text("note"),
                        Column::integer("revision"),
                    ],
                    |_| {},
                ),
                Table::create(
                    "refus_sync",
                    vec![
                        Column::text("table_cible"),
                        Column::text("enregistrement_id"),
                        Column::text("operation"),
                        Column::integer("statut"),
                        Column::text("message"),
                        Column::text("cree_le"),
                    ],
                    |table| table.options.local_only = true,
                ),
            ],
        );
        let ecrire = |sql: &'static str| {
            let base = base.clone();
            async move {
                let ecrivain = base.writer().await.expect("écriture");
                ecrivain.execute(sql, []).expect(sql);
            }
        };
        let en_attente = || crate::non_envoyees::compter(&lieux).expect("file");

        ecrire("INSERT INTO agenda_elements (id, dossier_id, debut, revision) VALUES ('illisible', 'd', '30/12/2026 14 h', 1)").await;
        ecrire("INSERT INTO agenda_elements (id, dossier_id, debut, type_element, note, revision) VALUES ('suivant', 'd', '2026-12-30T13:00:00Z', 'echeance', 'Calendrier de procédure', 1)").await;
        assert_eq!(en_attente(), 2);
        let refus = r#"{"code":"bad_request","message":"Date de l'élément illisible"}"#;
        let instance = Instance::repondant("400 Bad Request", "", refus);
        let banc = Banc::nouveau(&instance.adresse, Ok(jeton_de("cab", "util", "a")));
        let connecteur = CabinetConnector {
            db: base.clone(),
            session: Arc::clone(&banc.session),
        };
        connecteur.upload_data().await.expect("file non bloquée");
        assert_eq!(en_attente(), 0);
        let recues = instance.recues();
        assert_eq!(
            recues.len(),
            2,
            "le refus du premier n'arrête pas le second"
        );
        let creation = corps_recu(&recues[1]);
        assert_eq!(creation["type_element"], "echeance");
        assert_eq!(creation["note"], "Calendrier de procédure");
        let consignes: Vec<(String, i64, String)> = {
            let lecteur = base.reader().await.expect("lecture");
            let mut requete = lecteur
                .prepare("SELECT enregistrement_id, statut, message FROM refus_sync ORDER BY enregistrement_id")
                .expect("requête");
            let lignes = requete
                .query_map([], |l| Ok((l.get(0)?, l.get(1)?, l.get(2)?)))
                .expect("refus");
            lignes.collect::<Result<_, _>>().expect("lignes")
        };
        let attendu = |id: &str| (id.to_owned(), 400, "Date de l'élément illisible".to_owned());
        assert_eq!(consignes, [attendu("illisible"), attendu("suivant")]);

        // Marquer fait puis remettre à faire : l'instance reçoit l'instant, un booléen, puis un `null` explicite.
        ecrire("UPDATE agenda_elements SET fait_le = '2026-12-29T08:30:00Z', debut_manuel = 1 WHERE id = 'suivant'").await;
        ecrire("UPDATE agenda_elements SET fait_le = NULL, debut_manuel = 0 WHERE id = 'suivant'")
            .await;
        let instance = Instance::repondant("200 OK", "", r#"{"revision":2}"#);
        banc.session.lock().expect("session").instance_url = instance.adresse.clone();
        connecteur.upload_data().await.expect("envoi");
        assert_eq!(en_attente(), 0);
        let corps: Vec<Value> = instance.recues().iter().map(|r| corps_recu(r)).collect();
        assert_eq!(corps.len(), 2);
        assert_eq!(corps[0]["fait_le"], "2026-12-29T08:30:00Z");
        assert_eq!(corps[0]["debut_manuel"], json!(true));
        assert_eq!(corps[1].get("fait_le"), Some(&Value::Null));
        assert_eq!(corps[1]["debut_manuel"], json!(false));

        // En faire une échéance avec sa note, puis enlever la note.
        ecrire("UPDATE agenda_elements SET type_element = 'echeance', note = 'Calendrier de procédure' WHERE id = 'illisible'").await;
        ecrire("UPDATE agenda_elements SET note = NULL WHERE id = 'illisible'").await;
        connecteur.upload_data().await.expect("envoi");
        assert_eq!(en_attente(), 0);
        let corps: Vec<Value> = instance.recues()[2..]
            .iter()
            .map(|r| corps_recu(r))
            .collect();
        assert_eq!(corps.len(), 2);
        assert_eq!(corps[0]["type_element"], "echeance");
        assert_eq!(corps[0]["note"], "Calendrier de procédure");
        assert_eq!(corps[1].get("note"), Some(&Value::Null));
        assert_eq!(corps[1].get("type_element"), None);
    }

    /// Une fermeture qui tient le verrou de la synchro finit d'abord : la session est lue après elle.
    #[tokio::test]
    async fn la_session_est_lue_apres_la_prise_du_verrou() {
        let etat = EtatSynchro::default();
        let lectures = AtomicU32::new(0);
        let fermeture = etat.inner.lock().await;
        let mut connexion = Box::pin(verrouiller_puis_lire(&etat, || async {
            lectures.fetch_add(1, Ordering::SeqCst);
            Err::<(), _>(Refus::SessionFermee)
        }));
        let delai = std::time::Duration::from_millis(100);
        assert!(tokio::time::timeout(delai, &mut connexion).await.is_err());
        assert_eq!(lectures.load(Ordering::SeqCst), 0, "lue trop tôt");
        drop(fermeture);
        assert_eq!(connexion.await.err(), Some(Refus::SessionFermee));
        assert_eq!(lectures.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn un_refus_de_session_garde_son_code() {
        let code = |echec: EchecConnexion| serde_json::to_value(echec).expect("json");
        assert_eq!(
            code(Refus::SessionVerrouillee.into()),
            json!("session_verrouillee")
        );
        assert_eq!(
            code(EchecConnexion::Synchro("poignée".into())),
            json!("poignée")
        );
    }

    #[test]
    fn ressource_par_table() {
        assert!(ressource_connue("cabinets").is_some());
        assert!(ressource_connue("taux_horaires").is_some());
        assert!(ressource_connue("intercalaires_personnalises").is_some());
        assert!(ressource_connue("intercalaire_elements").is_some());
        assert!(ressource_connue("contacts").is_some());
        assert!(ressource_connue("dossier_liens").is_some());
        assert!(ressource_connue("contact_liens").is_some());
        assert!(ressource_connue("contact_notes").is_some());
        assert!(ressource_connue("agenda_elements").is_some());
        assert!(ressource_connue("inconnue").is_none());
        assert!(ressource_suppression("intercalaires_personnalises").is_some());
        assert!(ressource_suppression("intercalaire_elements").is_some());
        assert!(ressource_suppression("agenda_elements").is_some());
        assert!(ressource_suppression("dossiers").is_none());
    }

    #[test]
    fn refus_http_definitifs() {
        assert!(est_refus_definitif(StatusCode::BAD_REQUEST));
        assert!(!est_refus_definitif(StatusCode::UNAUTHORIZED));
        assert!(est_refus_definitif(StatusCode::FORBIDDEN));
        assert!(est_refus_definitif(StatusCode::NOT_FOUND));
        assert!(est_refus_definitif(StatusCode::CONFLICT));
        assert!(est_refus_definitif(StatusCode::UNPROCESSABLE_ENTITY));
        assert!(!est_refus_definitif(StatusCode::INTERNAL_SERVER_ERROR));
        assert!(!est_refus_definitif(StatusCode::SERVICE_UNAVAILABLE));
    }

    #[test]
    fn cle_idempotence_stable() {
        let mut a = Map::new();
        a.insert("nom".into(), json!("A"));
        a.insert("slug".into(), json!("s"));
        let mut b = Map::new();
        b.insert("slug".into(), json!("s"));
        b.insert("nom".into(), json!("A"));
        assert_eq!(cle_idempotence("id", 3, &a), cle_idempotence("id", 3, &b));
    }

    #[test]
    fn brouillon_message_est_ecrit_et_supprime_par_l_api() {
        assert!(ressource_suppression("brouillons_message").is_some());
        assert!(ressource_connue("brouillons_message").is_none());
        let chemin = (ressource_suppression("brouillons_message").unwrap().chemin)("id-x");
        assert_eq!(chemin, "/api/messagerie/brouillons/id-x");
    }

    /// Même fixture que le miroir TypeScript (`apps/poste/src/sync/uploadBrouillon.ts`) : les deux côtés
    /// construisent le même corps pour les mêmes colonnes.
    #[test]
    fn corps_brouillon_suit_le_contrat_partage() {
        let cas: Vec<Value> = serde_json::from_str(include_str!(
            "../../../../tests/recette/fixtures/brouillon-upload.json"
        ))
        .unwrap();
        assert!(cas.len() >= 5);
        for cas in cas {
            let colonnes = cas["colonnes"].as_object().unwrap();
            let attendu = cas["corps"].clone();
            assert_eq!(
                Value::Object(corps_brouillon(colonnes)),
                attendu,
                "{}",
                cas["nom"]
            );
        }
    }

    fn colonnes(valeur: Value) -> Map<String, Value> {
        valeur.as_object().cloned().unwrap_or_default()
    }

    #[test]
    fn lien_de_contact_part_en_post_sur_le_contact_source() {
        let ressource = ressource_connue("contact_liens").expect("ressource des liens");
        let data = colonnes(json!({
            "cabinet_id": "cab",
            "contact_source_id": "dirigeant",
            "contact_cible_id": "societe",
            "type_lien": "mandat_social",
            "fonction": "gerant",
            "libelle": null,
            "represente_societe": 1,
            "pour_le_compte_de": null,
            "debut": "2020-01-01",
            "fin": null,
            "source": "Kbis",
            "note": null,
            "revision": 1,
            "cree_le": "2026-11-20T10:00:00.000Z"
        }));
        assert_eq!(
            (ressource.put_chemin)(&data).unwrap(),
            "/api/contacts/dirigeant/liens"
        );
        let corps = corps_put(ressource, "lien-1", &data);
        assert_eq!(corps["id"], json!("lien-1"));
        assert_eq!(corps["idempotence_cle"], json!("lien-1:contact_liens:put"));
        assert_eq!(corps["contact_cible_id"], json!("societe"));
        assert_eq!(corps["type_lien"], json!("mandat_social"));
        // La colonne locale est un entier 0/1 ; l'API attend un booléen.
        assert_eq!(corps["represente_societe"], json!(true));
        assert_eq!(corps["debut"], json!("2020-01-01"));
        assert_eq!(corps["fin"], Value::Null);
        // Le contact source est dans le chemin ; cabinet, révision et dates sont posés par le serveur.
        for absente in ["contact_source_id", "cabinet_id", "revision", "cree_le"] {
            assert!(!corps.contains_key(absente), "{absente} ne part pas");
        }
        let faux = colonnes(
            json!({ "contact_source_id": "d", "contact_cible_id": "s", "represente_societe": 0 }),
        );
        assert_eq!(
            corps_put(ressource, "lien-2", &faux)["represente_societe"],
            json!(false)
        );
    }

    #[test]
    fn lien_sans_contact_source_est_refuse_sans_envoi() {
        let ressource = ressource_connue("contact_liens").expect("ressource des liens");
        let data = colonnes(json!({ "contact_cible_id": "societe" }));
        assert!((ressource.put_chemin)(&data).is_err());
    }

    #[test]
    fn modification_d_un_lien_part_en_patch_sur_son_identifiant() {
        let ressource = ressource_connue("contact_liens").expect("ressource des liens");
        assert_eq!(
            (ressource.patch_chemin)("lien-1"),
            "/api/contact-liens/lien-1"
        );
        for champ in [
            "type_lien",
            "fonction",
            "libelle",
            "pour_le_compte_de",
            "debut",
            "fin",
            "source",
            "note",
        ] {
            assert!(ressource.champs_modifiables.contains(&champ), "{champ}");
        }
        // La cible ne change pas ; le booléen se normalise comme à la création.
        assert!(!ressource.champs_modifiables.contains(&"contact_cible_id"));
        assert_eq!(
            normaliser_valeur(ressource, "represente_societe", json!(1)),
            json!(true)
        );
    }

    #[test]
    fn note_de_contact_part_avec_son_seul_texte() {
        let ressource = ressource_connue("contact_notes").expect("ressource des notes");
        let data = colonnes(json!({
            "cabinet_id": "cab",
            "contact_id": "fiche",
            "texte": "Joignable le matin.",
            "auteur_id": "moi",
            "revision": 1,
            "cree_le": "2026-11-20T10:00:00.000Z",
            "modifie_le": "2026-11-20T10:00:00.000Z"
        }));
        assert_eq!(
            (ressource.put_chemin)(&data).unwrap(),
            "/api/contacts/fiche/notes"
        );
        let corps = corps_put(ressource, "note-1", &data);
        assert_eq!(corps["id"], json!("note-1"));
        assert_eq!(corps["texte"], json!("Joignable le matin."));
        // L'auteur et les dates sont posés par le serveur, jamais envoyés par le poste.
        for absente in [
            "auteur_id",
            "contact_id",
            "cabinet_id",
            "revision",
            "cree_le",
            "modifie_le",
        ] {
            assert!(!corps.contains_key(absente), "{absente} ne part pas");
        }
        assert_eq!(
            (ressource.patch_chemin)("note-1"),
            "/api/contact-notes/note-1"
        );
        assert_eq!(ressource.champs_modifiables, &["texte"]);
    }

    #[test]
    fn creation_de_contact_garde_l_identifiant_du_client_et_les_colonnes_de_la_fiche() {
        let ressource = ressource_connue("contacts").expect("ressource des contacts");
        let data = colonnes(json!({
            "cabinet_id": "cab",
            "nature": "physique",
            "nom": "Martin",
            "prenoms": "Camille",
            "type_client": "particulier",
            "capital_centimes": "1000000",
            "revision": 1,
            "cree_le": "2026-11-20T10:00:00.000Z"
        }));
        assert_eq!((ressource.put_chemin)(&data).unwrap(), "/api/contacts");
        let corps = corps_put(ressource, "contact-1", &data);
        assert_eq!(corps["id"], json!("contact-1"));
        assert_eq!(corps["idempotence_cle"], json!("contact-1:contacts:put"));
        assert_eq!(corps["nature"], json!("physique"));
        assert_eq!(corps["prenoms"], json!("Camille"));
        assert_eq!(corps["capital_centimes"], json!(1_000_000));
        for absente in ["cabinet_id", "revision", "cree_le"] {
            assert!(!corps.contains_key(absente), "{absente} ne part pas");
        }
        assert!(!corps.contains_key("depuis_registre"));
    }

    #[test]
    fn une_fiche_du_registre_est_creee_avec_sa_marque_d_import() {
        let ressource = ressource_connue("contacts").expect("ressource des contacts");
        let data = colonnes(json!({
            "nature": "physique",
            "nom": "Renard",
            "prenoms": "Paul",
            "type_client": "particulier",
            "source_import": "recherche-entreprises",
            "importe_le": "2026-11-20T10:00:00.000Z"
        }));
        let corps = corps_put(ressource, "dirigeant-1", &data);
        assert_eq!(corps["depuis_registre"], json!(true));
        assert!(!corps.contains_key("source_import"));
        assert!(!corps.contains_key("importe_le"));
    }

    #[test]
    fn une_ressource_sans_liste_de_creation_envoie_toutes_ses_colonnes() {
        let ressource = ressource_connue("parties").expect("ressource des parties");
        assert!(champs_creation("parties").is_none());
        let data = colonnes(json!({ "dossier_id": "d", "role": "client", "nom": "X" }));
        let corps = corps_put(ressource, "p1", &data);
        assert_eq!(corps["role"], json!("client"));
        assert_eq!(corps["dossier_id"], json!("d"));
    }

    #[test]
    fn message_depuis_json() {
        assert_eq!(
            message_refus(r#"{"message":"Donnée immuable."}"#, StatusCode::CONFLICT),
            "Donnée immuable."
        );
    }
}
