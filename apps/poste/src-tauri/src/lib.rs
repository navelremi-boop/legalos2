// Feature `test-webdriver` : WebDriver embarqué réservé aux builds CI (§ 22-tauri).

mod depot_stockage;
mod document_cache;
mod effacement;
mod import_depot;
mod jeton;
mod journal_erreurs;
mod lieux;
mod non_envoyees;
mod oauth_boucle;
mod powersync_connect;
mod references;
mod session;
mod trousseau;

/// Commande de recette (feature `test-webdriver` seulement) : lève `STATUS_HEAP_CORRUPTION`
/// après un délai, pour éprouver le filet de cliché. Absente du build distribué.
#[cfg(feature = "test-webdriver")]
fn armer_corruption_de_recette() {
    const ARGUMENT: &str = "--lever-corruption-tas";
    if std::env::args().any(|arg| arg == ARGUMENT) {
        std::thread::spawn(|| {
            // Le filet attache cdb après le démarrage : laisser ce délai avant l'exception.
            std::thread::sleep(std::time::Duration::from_secs(15));
            lever_status_heap_corruption();
        });
    }
}

/// `RaiseException` est dans `kernel32`. Le lien n'existe que sous Windows : le job
/// `webdriver-macos` compile cette feature, et un `-lkernel32` y fait échouer `ld`.
#[cfg(all(feature = "test-webdriver", windows))]
fn lever_status_heap_corruption() -> ! {
    #[link(name = "kernel32")]
    extern "system" {
        fn RaiseException(code: u32, flags: u32, nombre: u32, arguments: *const usize);
    }
    // Exception non continuable. Le débogueur attaché la voit ; sans lui, le processus se termine.
    unsafe {
        RaiseException(0xC000_0374, 1, 0, std::ptr::null());
    }
    std::process::abort();
}

#[cfg(all(feature = "test-webdriver", not(windows)))]
fn lever_status_heap_corruption() -> ! {
    std::process::abort();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[allow(clippy::expect_used)]
pub fn run() {
    #[cfg(feature = "test-webdriver")]
    armer_corruption_de_recette();
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_powersync::init())
        .manage(document_cache::SurveillanceDocuments::default())
        .manage(document_cache::OrigineStockage::default())
        .manage(effacement::FermetureBase::default())
        .manage(import_depot::EtatDepots::default())
        .manage(oauth_boucle::EtatBouclage::default())
        .manage(powersync_connect::EtatSynchro::default())
        .on_webview_event(|webview, event| {
            import_depot::accrocher_ecoute_webview(webview, event);
        })
        .invoke_handler(tauri::generate_handler![
            powersync_connect::connect_powersync,
            powersync_connect::arreter_synchro,
            powersync_connect::recette_compteurs_synchro,
            powersync_connect::recette_remettre_compteurs_synchro,
            trousseau::assurer_repertoire_poste,
            trousseau::poste_isolation_id,
            session::relancer_application,
            session::etat_session,
            session::ouvrir_session,
            session::verrouiller_session,
            session::deverrouiller_session,
            session::fermer_session,
            session::rafraichir_acces,
            session::compter_non_envoyees,
            effacement::effacer_poste,
            effacement::accuser_base_fermee,
            document_cache::ecrire_cache_document,
            document_cache::telecharger_vers_cache,
            document_cache::marquer_document_scelle,
            document_cache::noter_envoi_document,
            document_cache::documents_non_renvoyes,
            document_cache::fichiers_annexes,
            document_cache::documents_recus,
            document_cache::retirer_document_cache,
            document_cache::chemin_cache_document,
            document_cache::ouvrir_document_cache,
            document_cache::lire_octets_cache,
            document_cache::ecrire_octets_cache,
            depot_stockage::deposer_octets_url,
            depot_stockage::empreinte_document_cache,
            depot_stockage::deposer_document_cache,
            document_cache::surveiller_cache_document,
            document_cache::arreter_surveillance_document,
            import_depot::fixer_limite_taille_document,
            #[cfg(debug_assertions)]
            import_depot::enregistrer_depot_chemins,
            import_depot::abandonner_depot,
            import_depot::importer_depot,
            oauth_boucle::oauth_ecouter_bouclage,
            oauth_boucle::oauth_attendre_retour,
            oauth_boucle::oauth_annuler_bouclage,
            journal_erreurs::journaliser_erreur_js
        ])
        // Journal d'erreurs du poste (D4) : répertoire de données de l'app, démarré avant toute fenêtre pour que
        // l'arrêt d'une session soit consigné même si l'interface ne charge jamais.
        .setup(|app| {
            use tauri::Manager;
            let dossier = app.path().app_data_dir()?.join("journal-erreurs");
            let journal = std::sync::Arc::new(journal_erreurs::Journal::nouveau(dossier));
            journal_erreurs::demarrer(&journal);
            app.manage(journal);
            Ok(())
        });

    #[cfg(feature = "test-webdriver")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());

    // La sortie normale retire le marqueur de session : sans elle, la session est tenue pour morte (`fin_anormale`).
    builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, evenement| {
            if let tauri::RunEvent::Exit = evenement {
                use tauri::Manager;
                if let Some(journal) = app.try_state::<std::sync::Arc<journal_erreurs::Journal>>() {
                    journal.terminer_session();
                }
            }
        });
}
