pub mod actions_messages;
pub mod agenda;
pub mod auth;
pub mod boites;
pub mod brouillons;
pub mod cabinets;
pub mod capital;
pub mod collaborateurs;
pub mod connexion_boites;
pub mod contact_notes;
pub mod contacts;
pub mod conventions;
pub mod destinataires;
pub mod diligences;
pub mod documents;
pub mod dossiers;
pub mod dossiers_imap;
pub mod factures;
pub mod file_envoi;
pub mod health;
pub mod identite;
pub mod identite_cabinet;
pub mod instances;
pub mod intercalaires;
pub mod invitations;
pub mod membres_dossier;
pub mod messagerie;
pub mod modeles_arborescence;
pub mod modeles_documents;
pub mod qualites;
pub mod recherche_messages;
pub mod redaction;
pub mod referentiel;
pub mod relances;
pub mod temps;
pub mod types_diligence;

use std::sync::Arc;

use axum::{
    extract::DefaultBodyLimit,
    routing::{delete, get, patch, post, put},
    Router,
};

use crate::state::AppState;

/// Routes de recette : montées en développement seulement, et hors du contrat OpenAPI (liste fermée de
/// `tests/contrat_routes.rs`). Hors développement, elles n'existent pas : 404.
pub fn routes_recette<S: Clone + Send + Sync + 'static>(developpement: bool) -> Router<S> {
    if !developpement {
        return Router::new();
    }
    Router::new()
        .route(
            "/recette/ecritures/{cle}",
            get(crate::recette_compteurs::lire),
        )
        .route(
            "/recette/ecritures-prefixe/{prefixe}",
            get(crate::recette_compteurs::lister_prefixe),
        )
        .route(
            "/recette/ecritures",
            delete(crate::recette_compteurs::remettre),
        )
}

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health::health))
        .route("/auth/connexion", post(auth::connexion))
        .route("/auth/totp/verifier", post(auth::totp_verifier))
        .route("/auth/totp/secours", post(auth::totp_secours))
        .route("/auth/codes-secours", post(auth::regenerer_codes_secours))
        .route("/auth/rafraichir", post(auth::rafraichir))
        .route("/auth/activation", post(auth::activation))
        .route(
            "/auth/activation/confirmer",
            post(auth::confirmer_activation),
        )
        .route("/auth/mot-de-passe", post(auth::changer_mot_de_passe))
        .route("/auth/jwks", get(auth::jwks))
        .route("/cabinets/me", get(cabinets::cabinet_me))
        .route("/cabinets/{cabinet_id}", patch(cabinets::patch_cabinet))
        .route(
            "/cabinets/{cabinet_id}/reference",
            get(cabinets::lire_reference).put(cabinets::ecrire_reference),
        )
        .route("/dossiers", post(dossiers::creer_dossier))
        .route("/dossiers/{dossier_id}", patch(dossiers::patch_dossier))
        .route(
            "/dossiers/{dossier_id}/appliquer-modele-arborescence",
            post(modeles_arborescence::appliquer_modele_arborescence),
        )
        .route(
            "/modeles-arborescence",
            get(modeles_arborescence::lister_modeles_arborescence),
        )
        .route(
            "/modeles-arborescence/{modele_id}",
            patch(modeles_arborescence::patch_modele_arborescence),
        )
        .route(
            "/dossiers/{dossier_id}/parties",
            post(dossiers::creer_partie),
        )
        .route("/parties/{partie_id}", patch(dossiers::patch_partie))
        .route("/contacts", post(contacts::creer_contact))
        .route(
            "/contacts/recherche-siren/{siren}",
            get(contacts::rechercher_siren),
        )
        .route(
            "/contacts/{contact_id}",
            patch(contacts::patch_contact).delete(contacts::retirer_fiche),
        )
        .route(
            "/contacts/{contact_id}/coordonnees",
            post(contacts::creer_coordonnee),
        )
        .route("/contacts/{contact_id}/liens", post(contacts::creer_lien))
        .route("/contact-liens/{lien_id}", patch(contacts::patch_lien))
        .route(
            "/contacts/{contact_id}/capital-etats",
            post(capital::creer_etat_capital),
        )
        .route(
            "/contacts/{contact_id}/participations",
            post(capital::creer_participation),
        )
        .route(
            "/contacts/{contact_id}/participation-groupes",
            post(capital::creer_groupe_participation),
        )
        .route(
            "/contacts/{contact_id}/notes",
            post(contact_notes::creer_note),
        )
        .route("/contact-notes/{note_id}", patch(contact_notes::patch_note))
        .route("/conventions", post(conventions::creer_convention))
        .route(
            "/conventions/{convention_id}",
            patch(conventions::patch_convention),
        )
        .route(
            "/moi/profil",
            get(identite::lire_mon_profil).patch(identite::modifier_mon_profil),
        )
        .route(
            "/cabinet/identite",
            get(identite_cabinet::lire_identite_cabinet)
                .patch(identite_cabinet::modifier_identite_cabinet),
        )
        .route("/utilisateurs", get(identite::lister_utilisateurs))
        .route(
            "/utilisateurs/{utilisateur_id}/profil",
            patch(identite::modifier_profil_membre),
        )
        .route(
            "/contacts/{contact_id}/import-siren",
            post(contacts::appliquer_import_siren),
        )
        .route(
            "/contacts/{contact_id}/doublons",
            get(contacts::doublons_contact),
        )
        .route(
            "/contacts/{contact_id}/fusion",
            post(contacts::fusionner_contact),
        )
        .route(
            "/contacts/{contact_id}/historique",
            get(contacts::historique_contact),
        )
        .route(
            "/cabinet/referentiel/prefs",
            get(referentiel::lire_prefs).patch(referentiel::modifier_prefs),
        )
        .route(
            "/cabinet/referentiel/synchroniser",
            post(referentiel::synchroniser),
        )
        .route(
            "/cabinet/referentiel/reprise-instances",
            post(referentiel::reprise_instances),
        )
        .route(
            "/cabinet/referentiel/a-rapprocher",
            get(referentiel::lister_a_rapprocher),
        )
        .route(
            "/referentiel/organismes",
            get(referentiel::rechercher_organismes),
        )
        .route(
            "/referentiel/organismes/{referentiel_id}/retenir",
            post(referentiel::retenir_organisme),
        )
        .route(
            "/contacts/{contact_id}/designation",
            post(referentiel::valider_designation),
        )
        .route(
            "/contacts/{contact_id}/chambres",
            post(instances::creer_chambre),
        )
        .route(
            "/contact-chambres/{chambre_id}",
            patch(instances::patch_chambre),
        )
        .route(
            "/contacts/{contact_id}/services",
            post(instances::creer_service),
        )
        .route(
            "/dossiers/{dossier_id}/membres",
            get(membres_dossier::lire_membres),
        )
        .route(
            "/dossiers/{dossier_id}/membres/{utilisateur_id}",
            put(membres_dossier::ajouter_membre).delete(membres_dossier::retirer_membre),
        )
        .route(
            "/dossiers/{dossier_id}/restreindre",
            post(membres_dossier::restreindre_dossier),
        )
        .route(
            "/dossiers/{dossier_id}/rouvrir",
            post(membres_dossier::rouvrir_dossier),
        )
        .route(
            "/dossiers/{dossier_id}/instances",
            post(instances::creer_instance),
        )
        .route(
            "/dossier-instances/{instance_id}",
            patch(instances::patch_instance),
        )
        .route(
            "/dossiers/{dossier_id}/intervenants",
            post(contacts::creer_intervenant),
        )
        .route(
            "/dossiers/{dossier_id}/liens",
            post(contacts::lier_dossiers),
        )
        .route("/qualites", post(qualites::creer_qualite))
        .route(
            "/qualites/{qualite_id}/retrait",
            post(qualites::retirer_qualite),
        )
        .route(
            "/types-diligence",
            post(types_diligence::creer_type_diligence),
        )
        .route(
            "/types-diligence/{type_id}",
            patch(types_diligence::patch_type_diligence),
        )
        .route("/dossiers/{dossier_id}/agenda", post(agenda::creer_element))
        .route(
            "/agenda/{element_id}",
            patch(agenda::patch_element).delete(agenda::retirer_element),
        )
        .route(
            "/dossiers/{dossier_id}/intercalaires",
            post(intercalaires::creer_intercalaire),
        )
        .route(
            "/intercalaires/{intercalaire_id}",
            patch(intercalaires::patch_intercalaire).delete(intercalaires::retirer_intercalaire),
        )
        .route(
            "/intercalaires/{intercalaire_id}/elements",
            post(intercalaires::rattacher_element),
        )
        .route(
            "/intercalaire-elements/{element_lien_id}",
            delete(intercalaires::detacher_element),
        )
        .route(
            "/collaborateurs",
            get(collaborateurs::lister_collaborateurs).post(collaborateurs::inviter_collaborateur),
        )
        .route(
            "/utilisateurs/{utilisateur_id}/reinviter",
            post(collaborateurs::reinviter_utilisateur),
        )
        .route(
            "/utilisateurs/{utilisateur_id}/reinitialiser",
            post(collaborateurs::reinitialiser_utilisateur),
        )
        .route(
            "/utilisateurs/{utilisateur_id}/desactiver",
            post(collaborateurs::desactiver_utilisateur),
        )
        .route(
            "/utilisateurs/{utilisateur_id}/reactiver",
            post(collaborateurs::reactiver_utilisateur),
        )
        .route(
            "/utilisateurs/{utilisateur_id}/role",
            patch(collaborateurs::changer_role_utilisateur),
        )
        .route("/repertoires", post(documents::creer_repertoire))
        .route(
            "/repertoires/{repertoire_id}",
            patch(documents::patch_repertoire),
        )
        .route(
            "/repertoires/{repertoire_id}/corbeille",
            post(documents::corbeille_repertoire),
        )
        .route(
            "/repertoires/{repertoire_id}/restaurer",
            post(documents::restaurer_repertoire),
        )
        .route("/documents", post(documents::creer_document))
        .route(
            "/modeles-documents/{genre}",
            put(modeles_documents::preparer_modele).get(modeles_documents::lire_modele),
        )
        .route(
            "/modeles-documents/{genre}/sceller",
            post(modeles_documents::sceller_modele),
        )
        .route("/documents/{document_id}", patch(documents::patch_document))
        .route(
            "/documents/{document_id}/corbeille",
            post(documents::corbeille_document),
        )
        .route(
            "/documents/{document_id}/restaurer",
            post(documents::restaurer_document),
        )
        .route(
            "/documents/{document_id}/versions",
            post(documents::preparer_version),
        )
        .route(
            "/documents/{document_id}/versions/{numero}/sceller",
            post(documents::sceller_version),
        )
        .route(
            "/documents/{document_id}/versions/{numero}",
            get(documents::lire_version),
        )
        .route("/factures", post(factures::creer_brouillon))
        .route(
            "/factures/{id}",
            axum::routing::delete(diligences::supprimer_brouillon_facture),
        )
        .route("/factures/{id}/valider", post(factures::valider))
        .route("/factures/{id}/emettre", post(factures::emettre))
        .route("/factures/{id}/encaissements", post(factures::encaisser))
        .route("/factures/{id}/avoir", post(factures::avoir))
        .route(
            "/factures/{id}/irrecouvrable",
            post(factures::poser_irrecouvrable),
        )
        .route(
            "/factures/{id}/irrecouvrable/lever",
            post(factures::lever_irrecouvrable),
        )
        .route(
            "/factures/{id}/relances/apercu",
            post(relances::apercu_relance),
        )
        .route(
            "/factures/{id}/relances",
            get(relances::lister_relances).post(relances::enregistrer_relance),
        )
        .route("/factures/{id}/cii", get(factures::lire_cii))
        .route("/factures/{id}/pdf", get(factures::lire_pdf))
        .route("/annuaire/{siren}", get(factures::annuaire))
        .route("/temps", post(temps::creer_temps))
        .route("/temps/{temps_id}", patch(temps::patch_temps))
        .route("/diligences", post(diligences::creer_diligence))
        .route(
            "/diligences/preparer-facture",
            post(diligences::preparer_facture),
        )
        .route(
            "/diligences/{diligence_id}",
            patch(diligences::patch_diligence).delete(diligences::supprimer_diligence),
        )
        .route(
            "/diligences/{diligence_id}/deplacer",
            post(diligences::deplacer_diligence),
        )
        .route(
            "/diligences/{diligence_id}/retirer-brouillon",
            post(diligences::retirer_du_brouillon),
        )
        .route("/brouillons-facture", post(temps::creer_brouillon_temps))
        .route(
            "/brouillons-facture/{brouillon_id}",
            patch(temps::patch_brouillon),
        )
        .route("/taux-horaires", post(temps::creer_taux))
        .route("/taux-horaires/{taux_id}", patch(temps::patch_taux))
        .route(
            "/messagerie/classement/relever",
            post(messagerie::relever_classement),
        )
        .route("/messagerie/messages", get(messagerie::lister_messages))
        .route(
            "/messagerie/messages/{message_id}/corps",
            post(messagerie::lire_corps_message),
        )
        .route(
            "/messagerie/messages/{message_id}/actions",
            post(actions_messages::creer_action),
        )
        .route("/messagerie/actions", get(actions_messages::lister_actions))
        .route(
            "/messagerie/actions/{action_id}",
            get(actions_messages::lire_action),
        )
        .route(
            "/messagerie/recherche",
            get(recherche_messages::rechercher_messages),
        )
        .route(
            "/messagerie/messages/{message_id}/accepter-suggestion",
            post(messagerie::accepter_suggestion),
        )
        .route(
            "/messagerie/messages/{message_id}/classer",
            post(messagerie::classer_message),
        )
        .route(
            "/dossiers/{dossier_id}/chrono-mails",
            get(messagerie::chrono_mails_dossier),
        )
        .route(
            "/messagerie/comptes",
            get(boites::lister_comptes).post(messagerie::creer_compte_nominatif),
        )
        .route(
            "/messagerie/comptes/{compte_id}/connexion",
            put(connexion_boites::modifier_connexion),
        )
        .route(
            "/messagerie/comptes/{compte_id}/dossiers",
            get(dossiers_imap::lister_dossiers_imap),
        )
        .route(
            "/messagerie/boites-partagees",
            post(boites::creer_boite_partagee),
        )
        .route(
            "/messagerie/boites-partagees/{compte_id}/membres",
            get(boites::lister_membres).put(boites::definir_membres),
        )
        .route("/messagerie/sante", get(boites::sante_boites))
        .route(
            "/messagerie/invitations",
            get(invitations::lister_invitations),
        )
        .route(
            "/messagerie/invitations/{id}/reponse",
            post(invitations::repondre_invitation),
        )
        .route("/messagerie/composition", post(redaction::composer))
        .route("/messagerie/brouillons", get(brouillons::lister_brouillons))
        .route(
            "/messagerie/brouillons/{id}",
            get(brouillons::lire_brouillon)
                .put(brouillons::ecrire_brouillon)
                .delete(brouillons::supprimer_brouillon),
        )
        // Seule route à dépasser la limite de corps par défaut : la pièce arrive en corps brut.
        .route(
            "/messagerie/brouillons/{id}/pieces",
            post(brouillons::ajouter_piece)
                .layer(DefaultBodyLimit::max(redaction::TAILLE_MAX_PIECES + 1024)),
        )
        .route(
            "/messagerie/brouillons/{id}/pieces/{piece_id}",
            delete(brouillons::retirer_piece),
        )
        .route(
            "/messagerie/brouillons/{id}/envoyer",
            post(brouillons::envoyer_brouillon),
        )
        .route(
            "/messagerie/destinataires",
            get(destinataires::completer_destinataires),
        )
        .route(
            "/messagerie/comptes/{compte_id}/signature",
            get(redaction::lire_signature).put(redaction::ecrire_signature),
        )
        .route(
            "/messagerie/modeles",
            get(redaction::lister_modeles).post(redaction::creer_modele),
        )
        .route(
            "/messagerie/modeles/{modele_id}",
            patch(redaction::patch_modele).delete(redaction::supprimer_modele),
        )
        .route(
            "/messagerie/oauth/fournisseurs",
            get(crate::oauth_mail::lister_fournisseurs),
        )
        .route(
            "/messagerie/oauth/application",
            get(crate::oauth_mail::lire_application).put(crate::oauth_mail::ecrire_application),
        )
        .route("/messagerie/oauth/debut", post(crate::oauth_mail::debut))
        .route(
            "/messagerie/oauth/echange",
            post(crate::oauth_mail::echange),
        )
        .route(
            "/messagerie/oauth/renouveler",
            post(crate::oauth_mail::renouveler),
        )
        .route("/messagerie/file-envoi", get(file_envoi::lister_file_envoi))
        .route("/messagerie/file-envoi", post(file_envoi::creer_envoi))
        .route(
            "/messagerie/file-envoi/{id}/mettre-en-attente",
            post(file_envoi::mettre_en_attente),
        )
        .route(
            "/messagerie/file-envoi/{id}/annuler",
            post(file_envoi::annuler_envoi),
        )
        .route(
            "/messagerie/file-envoi/{id}/traiter",
            post(file_envoi::traiter_envoi),
        )
        .merge(routes_recette(crate::config::mode_developpement()))
        .with_state(state)
}
