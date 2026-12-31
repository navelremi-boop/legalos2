use std::sync::Arc;

use axum::http::header::{HeaderName, HeaderValue, CONTENT_TYPE};
use axum::response::IntoResponse;
use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::conflits::{noter_historique, ContexteChamp};
use crate::droits::{exiger_dossier_visible, exiger_visible_pour};
use crate::error::ApiError;
use crate::facturation::{cii_en16931, tva_centimes, FactureCii, LigneCii, PartieCii};
use crate::file_plateforme::{inscrire_depot, inscrire_reglement, FilePlateforme};
use crate::identite_cabinet::IdentiteCabinet;
use crate::mentions_facture::{
    acheteur_depuis_fiche, charger_fiche_client, client_du_dossier, date_paris, echeance,
    vendeur_du_cabinet, Acheteur, MentionsFigees,
};
use crate::pdf_facturx::{self, LignePdf};
use crate::plateforme::{
    empreinte_et_base64, DepotFacture, ErreurPlateforme, HttpPlateformeAgreee, PartieDeclaree,
    PlateformeAgreee,
};
use crate::reglements::{date_reglement, part_debours, reste_du};
use crate::routes::relances::format_euros;
use crate::state::AppState;

fn err_annuaire(err: ErreurPlateforme) -> ApiError {
    match err {
        ErreurPlateforme::Absente => ApiError::internal("plateforme absente"),
        ErreurPlateforme::Indisponible
        | ErreurPlateforme::Identification
        | ErreurPlateforme::Conflit => ApiError::internal("plateforme indisponible"),
        ErreurPlateforme::Introuvable => {
            ApiError::not_found("SIREN inconnu de l'annuaire de la plateforme agréée")
        }
        ErreurPlateforme::Refus(motif) => ApiError::bad_request(format!(
            "La plateforme agréée a refusé la demande : {motif}"
        )),
    }
}

/// Date civile au format AAAA-MM-JJ.
pub(crate) fn iso(date: time::Date) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        date.month() as u8,
        date.day()
    )
}

/// Clé d'idempotence rognée. Elle part dans un en-tête HTTP vers la plateforme : ASCII imprimable seulement.
fn cle_nette(cle: &str) -> Result<&str, ApiError> {
    let cle = cle.trim();
    if cle.len() < 8 {
        return Err(ApiError::bad_request("Clé d'idempotence trop courte"));
    }
    if cle.len() > 200 || !cle.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(ApiError::bad_request(
            "Clé d'idempotence invalide (200 caractères ASCII au plus, sans espace)",
        ));
    }
    Ok(cle)
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct LigneFacture {
    pub libelle: String,
    pub nature: String,
    pub montant_ht_centimes: i64,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerFactureRequest {
    pub id: Uuid,
    pub dossier_id: Uuid,
    /// Ignoré s'il est fourni : le taux vient toujours de l'identité du cabinet (`GET /cabinet/identite`).
    /// Conservé au contrat pour ne pas casser les clients d'essai qui l'envoient encore.
    #[serde(default)]
    pub taux_tva_bp: Option<i32>,
    pub lignes: Vec<LigneFacture>,
    /// professionnel (dépôt PA), particulier ou etranger (e-reporting). Défaut : celui de la fiche du client si
    /// `contact_id` est donné (un type différent est refusé), sinon professionnel. À la validation, il doit être
    /// celui de la fiche du client.
    #[serde(default)]
    pub type_client: Option<String>,
    /// Fiche du client (annuaire du cabinet). Absente : le client du dossier (intervenant de qualité « client »)
    /// est retenu à la validation, s'il est unique.
    #[serde(default)]
    pub contact_id: Option<Uuid>,
    /// Objet de la facture, affiché sur le PDF (300 caractères au plus).
    #[serde(default)]
    pub objet: Option<String>,
    /// Facture d'acompte / provision (montant libre, sans diligence) ; CII type 386 (F17).
    #[serde(default)]
    pub acompte: bool,
}

const LONGUEUR_OBJET: usize = 300;

/// Texte rogné de l'objet ; vide devient absent ; trop long refusé.
fn objet_net(objet: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(objet) = objet.map(str::trim).filter(|o| !o.is_empty()) else {
        return Ok(None);
    };
    if objet.chars().count() > LONGUEUR_OBJET {
        return Err(ApiError::bad_request(
            "Objet trop long (300 caractères au plus)",
        ));
    }
    Ok(Some(objet.to_owned()))
}

#[derive(Debug, Serialize, ToSchema)]
pub struct FactureResponse {
    pub id: Uuid,
    pub statut: String,
    pub numero: Option<i64>,
    pub montant_ht_centimes: i64,
    pub montant_tva_centimes: i64,
    pub montant_ttc_centimes: i64,
    /// Objet de la facture, s'il a été saisi.
    pub objet: Option<String>,
    /// Date d'émission (AAAA-MM-JJ, heure de Paris), posée à la validation ; nulle sur un brouillon.
    pub date_emission: Option<String>,
    /// Échéance (AAAA-MM-JJ) : émission plus le délai de paiement du cabinet ; nulle sur un brouillon.
    pub date_echeance: Option<String>,
    /// Facture d'acompte / provision (F17).
    pub acompte: bool,
    /// Créance irrécouvrable (sortie de l'encours et des relances, sans avoir).
    pub irrecouvrable: bool,
    /// Motif de la pose ; nul si la créance n'est pas irrécouvrable.
    pub irrecouvrable_motif: Option<String>,
    /// Date de pose (AAAA-MM-JJ) ; nulle si la créance n'est pas irrécouvrable.
    pub irrecouvrable_le: Option<String>,
    /// Déjà payé figé à la validation (encaissements + provisions imputées) ; 0 sur un brouillon.
    pub deja_paye_centimes: i64,
    /// Plateforme agréée : `a_deposer` (demandé, pas encore reçu), `deposee` (reçue, sans avis), `acceptee`, `rejetee` ;
    /// nul si aucun dépôt n'a été demandé.
    pub statut_pa: Option<String>,
    /// Motif du rejet donné par la plateforme ; nul hors rejet, ou si elle n'en donne pas.
    pub statut_pa_motif: Option<String>,
    /// Date du statut (RFC 3339) ; nulle si elle n'a pas été enregistrée.
    pub statut_pa_le: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct EmettreRequest {
    /// 8 à 200 caractères ASCII sans espace.
    pub cle_idempotence: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct EncaisserRequest {
    pub montant_centimes: i64,
    /// Date du règlement (AAAA-MM-JJ), au plus tard aujourd'hui à Paris.
    #[serde(default)]
    #[schema(required = true, value_type = String)]
    pub date_reglement: Option<String>,
    /// 8 à 200 caractères ASCII sans espace.
    pub cle_idempotence: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct AvoirRequest {
    pub id: Uuid,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct IrrecouvrableRequest {
    /// Motif obligatoire (texte libre, 1 à 500 caractères).
    pub motif: String,
    /// Date de pose (AAAA-MM-JJ). Absente : date du jour à Paris.
    #[serde(default)]
    pub date: Option<String>,
}

fn date_aaaa_mm_jj(valeur: &str) -> bool {
    let b = valeur.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[8..].iter().all(u8::is_ascii_digit)
}

/// Contenu binaire d'un PDF (PDF/A-3b Factur-X), pour la description du contrat.
#[derive(ToSchema)]
#[schema(value_type = String, format = Binary)]
#[allow(dead_code)]
pub struct PdfFacturX(Vec<u8>);

#[utoipa::path(
    post,
    path = "/factures",
    tag = "factures",
    security(("bearer_auth" = [])),
    request_body = CreerFactureRequest,
    responses(
        (status = 200, description = "Brouillon de facture créé, ou déjà présent (rejeu du même identifiant) ; aucun numéro tant qu'il n'est pas validé ; `acompte: true` pour une provision (montant libre, sans diligence)", body = FactureResponse),
        (status = 400, description = "Type de client inconnu, lignes invalides, nature de ligne inconnue, débours sur une provision, ou taux de TVA du cabinet non renseigné", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable, d'un autre cabinet ou restreint hors accès (même réponse), ou identifiant déjà pris par une facture que l'utilisateur ne doit pas voir", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn creer_brouillon(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<CreerFactureRequest>,
) -> Result<Json<FactureResponse>, ApiError> {
    // La validation ne crée jamais de dossier : refus si absent.
    exiger_dossier_visible(&state.pool, claims.cabinet_id, claims.sub, body.dossier_id).await?;
    if let Some(type_client) = body.type_client.as_deref() {
        if !matches!(type_client, "professionnel" | "particulier" | "etranger") {
            return Err(ApiError::bad_request("type_client inconnu"));
        }
    }
    if body.acompte {
        for ligne in &body.lignes {
            if ligne.nature == "debours" {
                return Err(ApiError::bad_request(
                    "Une provision ne comporte pas de débours (honoraires ou frais seulement).",
                ));
            }
        }
    }
    let objet = objet_net(body.objet.as_deref())?;
    // Taux lu dans l'identité du cabinet (0 en franchise F16), jamais inventé ni repris du corps.
    let taux_tva_bp = IdentiteCabinet::lire(&state.pool, claims.cabinet_id)
        .await?
        .taux_facture_bp()?;
    let montants = montants(&body.lignes, taux_tva_bp)?;
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("transaction"))?;
    // Ni client ni type donnés : le client du dossier (intervenant de qualité « client ») s'il est unique, avec le type
    // de sa fiche. Sinon la facture reste sans client et le choix se fait à la validation.
    let contact_choisi = match (body.contact_id, body.type_client.as_deref()) {
        (None, None) => client_du_dossier(&mut tx, claims.cabinet_id, body.dossier_id)
            .await
            .ok(),
        (contact, _) => contact,
    };
    // Fiche du client donnée : elle existe dans ce cabinet, et son type est celui de la facture.
    let type_client = match contact_choisi {
        Some(contact_id) => {
            let type_fiche = sqlx::query_scalar::<_, String>(
                "SELECT type_client FROM contacts WHERE id = $1 AND cabinet_id = $2",
            )
            .bind(contact_id)
            .bind(claims.cabinet_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|_| ApiError::internal("lecture du client"))?
            .ok_or_else(|| ApiError::not_found("Contact introuvable"))?;
            if body.type_client.as_deref().is_some_and(|t| t != type_fiche) {
                return Err(ApiError::bad_request(
                    "Le type de client ne correspond pas à celui de la fiche du client",
                ));
            }
            type_fiche
        }
        None => body
            .type_client
            .clone()
            .unwrap_or_else(|| "professionnel".to_owned()),
    };
    sqlx::query(
        r#"
        INSERT INTO factures (
            id, cabinet_id, dossier_id, type, statut, montant_ht_centimes,
            montant_tva_centimes, montant_ttc_centimes, taux_tva_bp, type_client, contact_id, objet, acompte
        ) VALUES ($1, $2, $3, 'facture', 'brouillon', $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(body.dossier_id)
    .bind(montants.0)
    .bind(montants.1)
    .bind(montants.2)
    .bind(taux_tva_bp)
    .bind(&type_client)
    .bind(contact_choisi)
    .bind(objet.as_deref())
    .bind(body.acompte)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("brouillon"))?;
    // `ON CONFLICT DO NOTHING` laisse en place la facture qui porte déjà cet identifiant : elle n'est rendue que si
    // elle est à ce cabinet et dans le dossier demandé (déjà contrôlé visible). Sinon l'identifiant est celui d'une
    // facture que l'utilisateur ne doit pas voir : 404, sans montants (transaction abandonnée).
    let existante = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT cabinet_id, dossier_id FROM factures WHERE id = $1",
    )
    .bind(body.id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture brouillon"))?
    .ok_or_else(|| ApiError::internal("brouillon absent après insertion"))?;
    if existante.0 != claims.cabinet_id || existante.1 != body.dossier_id {
        return Err(ApiError::not_found("Facture introuvable"));
    }
    if sqlx::query_as::<_, (i64,)>("SELECT COUNT(*) FROM facture_lignes WHERE facture_id = $1")
        .bind(body.id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lignes"))?
        .0
        > 0
    {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("commit"))?;
        return charger(&state, claims.cabinet_id, body.id).await.map(Json);
    }
    for (rang, ligne) in body.lignes.iter().enumerate() {
        sqlx::query(
            "INSERT INTO facture_lignes (id, facture_id, libelle, nature, montant_ht_centimes, rang) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(body.id)
        .bind(ligne.libelle.trim())
        .bind(&ligne.nature)
        .bind(ligne.montant_ht_centimes)
        .bind(i32::try_from(rang).map_err(|_| ApiError::bad_request("Trop de lignes"))?)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("ligne"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("validation brouillon"))?;
    charger(&state, claims.cabinet_id, body.id).await.map(Json)
}

#[utoipa::path(
    post,
    path = "/factures/{id}/valider",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Identifiant de la facture")),
    responses(
        (status = 200, description = "Facture validée : numéro définitif attribué par le serveur, PDF Factur-X et CII figés ; rejeu sans effet sur une facture déjà validée", body = FactureResponse),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable, d'un autre cabinet ou d'un dossier restreint hors accès (même réponse)", body = crate::error::ApiErrorBody),
        (status = 409, description = "Temps saisi au formulaire déjà facturé ou réservé ailleurs, modifié depuis sa saisie, ou absent du registre des diligences", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne (numérotation, génération du PDF Factur-X)", body = crate::error::ApiErrorBody),
    )
)]
pub async fn valider(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> Result<Json<FactureResponse>, ApiError> {
    valider_a(
        &state,
        claims.cabinet_id,
        claims.sub,
        id,
        time::OffsetDateTime::now_utc(),
    )
    .await
    .map(Json)
}

/// Validation d'une facture à l'instant donné (l'horloge est un paramètre : les essais la fixent).
///
/// Dans une même transaction : contrôle de l'identité du cabinet et de la fiche du client (refus en 400 qui nomme
/// les champs manquants), numéro définitif, date d'émission (date civile à Paris), échéance, copie figée des deux
/// identités. Le PDF et le CII sont produits ensuite, à partir de ces seules copies.
pub async fn valider_a(
    state: &AppState,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    id: Uuid,
    instant: time::OffsetDateTime,
) -> Result<FactureResponse, ApiError> {
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("transaction"))?;
    let actuelle = sqlx::query_as::<_, (String, Option<i64>, Uuid, String, Option<Uuid>, bool, i64)>(
        "SELECT statut, numero, dossier_id, type_client, contact_id, acompte, montant_ttc_centimes FROM factures WHERE id = $1 AND cabinet_id = $2 FOR UPDATE",
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture facture"))?
    .ok_or_else(|| ApiError::not_found("Facture introuvable"))?;
    // Facture d'un dossier restreint hors `dossier_acces` : même réponse qu'une facture absente.
    exiger_visible_pour(
        &mut *tx,
        cabinet_id,
        utilisateur_id,
        actuelle.2,
        "Facture introuvable",
    )
    .await?;
    if actuelle.0 == "validee" {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("commit"))?;
        produire_artefacts(&state.pool, id).await?;
        return charger(state, cabinet_id, id).await;
    }
    controler_temps_de_la_facture(&mut tx, cabinet_id, actuelle.2, id).await?;
    // Les deux identités d'abord : un refus ne consomme aucun numéro.
    let vendeur = vendeur_du_cabinet(&mut tx, cabinet_id).await?;
    let contact_id = match actuelle.4 {
        Some(contact_id) => contact_id,
        None => client_du_dossier(&mut tx, cabinet_id, actuelle.2).await?,
    };
    let fiche = charger_fiche_client(&mut tx, cabinet_id, contact_id).await?;
    let acheteur = acheteur_depuis_fiche(&fiche, &actuelle.3)?;
    let date_emission = date_paris(&mut *tx, instant).await?;
    let date_echeance = echeance(date_emission, vendeur.delai_paiement_jours)?;
    let numero = sqlx::query_as::<_, (i64,)>(
        r#"
        INSERT INTO sequences_factures (cabinet_id, prochain) VALUES ($1, 2)
        ON CONFLICT (cabinet_id) DO UPDATE
            SET prochain = sequences_factures.prochain + 1
        RETURNING prochain - 1
        "#,
    )
    .bind(cabinet_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("numéro"))?
    .0;
    sqlx::query(
        "UPDATE factures SET statut = 'validee', numero = $2, date_emission = $3, date_echeance = $4, contact_id = $5 WHERE id = $1 AND statut = 'brouillon'",
    )
    .bind(id)
    .bind(numero)
    .bind(date_emission)
    .bind(date_echeance)
    .bind(contact_id)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("validation"))?;
    let mut deja_paye = sqlx::query_scalar::<_, i64>(
        "SELECT COALESCE(SUM(montant_centimes), 0)::bigint FROM facture_encaissements WHERE facture_id = $1",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("déjà payé"))?;
    // Facture finale : imputation des provisions encaissées du dossier (F17).
    if !actuelle.5 {
        let impute = imputer_provisions_dossier(
            &mut tx,
            cabinet_id,
            actuelle.2,
            id,
            actuelle.6.saturating_sub(deja_paye),
        )
        .await?;
        deja_paye = deja_paye.saturating_add(impute);
    }
    figer_mentions(
        &mut tx,
        cabinet_id,
        id,
        &MentionsFigees {
            vendeur,
            acheteur,
            deja_paye_centimes: deja_paye,
        },
    )
    .await?;
    // Numéro attribué uniquement à la validation ; copie sur le brouillon synchronisé.
    sqlx::query("UPDATE brouillons_facture SET numero = $2 WHERE id = $1 AND numero IS NULL")
        .bind(id)
        .bind(numero)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("numéro brouillon"))?;
    // Diligences de ce brouillon → facturées et immuables : celles qu'il réserve, et celle du temps saisi au
    // formulaire qu'il porte, restée libre (elle a l'identifiant du temps : le poste n'envoie pas d'autre lien).
    sqlx::query(
        r#"
        UPDATE diligences
        SET etat = 'facturee',
            facture_id = $1,
            brouillon_id = NULL,
            revision = revision + 1,
            modifie_le = NOW()
        WHERE cabinet_id = $2
          AND (
              (brouillon_id = $1 AND etat = 'reservee')
              OR (etat = 'libre' AND id IN (
                  SELECT temps_id FROM brouillons_facture WHERE id = $1 AND temps_id IS NOT NULL
              ))
          )
        "#,
    )
    .bind(id)
    .bind(cabinet_id)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("diligences facturées"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("commit validation"))?;
    // PDF + Factur-X figés après attribution du numéro (cahier § 3.7).
    produire_artefacts(&state.pool, id).await?;
    charger(state, cabinet_id, id).await
}

/// Facture tirée d'un temps saisi au formulaire (`brouillons_facture.temps_id`) : sa diligence, qui a l'identifiant du
/// temps, doit encore être celle que la facture reprend. Sinon ce temps serait facturé deux fois, ou facturé au client
/// d'un autre dossier, ou pour un montant corrigé depuis. La diligence reste verrouillée jusqu'à la fin de la validation.
async fn controler_temps_de_la_facture(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    facture_id: Uuid,
) -> Result<(), ApiError> {
    let temps = sqlx::query_as::<_, (Uuid, i64)>(
        "SELECT temps_id, ht_centimes FROM brouillons_facture WHERE id = $1 AND cabinet_id = $2 AND temps_id IS NOT NULL",
    )
    .bind(facture_id)
    .bind(cabinet_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("temps de la facture"))?;
    let Some((temps_id, ht_centimes)) = temps else {
        return Ok(());
    };
    let diligence = sqlx::query_as::<_, (String, Option<Uuid>, Uuid, i64, bool)>(
        r#"
        SELECT etat, brouillon_id, dossier_id, montant_ht_centimes, facturable
        FROM diligences WHERE id = $1 AND cabinet_id = $2 FOR UPDATE
        "#,
    )
    .bind(temps_id)
    .bind(cabinet_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("diligence du temps"))?
    .ok_or_else(|| {
        ApiError::conflict("Ce temps n'est pas au registre des diligences : il a été supprimé, ou n'est pas encore arrivé.")
    })?;
    let (etat, brouillon, dossier, montant, facturable) = diligence;
    if etat == "reservee" && brouillon == Some(facture_id) {
        return Ok(());
    }
    if etat != "libre" {
        return Err(ApiError::conflict(
            "Ce temps figure déjà sur une autre facture ou un autre brouillon.",
        ));
    }
    if dossier != dossier_id || montant != ht_centimes || !facturable {
        return Err(ApiError::conflict(
            "Ce temps a été modifié depuis sa saisie. Préparez la facture depuis les diligences du dossier.",
        ));
    }
    Ok(())
}

/// Enregistre la copie figée des identités (une seule fois par facture ; la base refuse toute modification).
async fn figer_mentions(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    facture_id: Uuid,
    mentions: &MentionsFigees,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO facture_mentions (facture_id, cabinet_id, vendeur, acheteur, deja_paye_centimes) VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(facture_id)
    .bind(cabinet_id)
    .bind(sqlx::types::Json(&mentions.vendeur))
    .bind(sqlx::types::Json(&mentions.acheteur))
    .bind(mentions.deja_paye_centimes)
    .execute(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("mentions de la facture"))?;
    Ok(())
}

/// Impute les provisions encaissées du dossier non encore liées (F17).
/// Retourne le total porté en déjà payé (plafonné à `plafond_centimes`).
async fn imputer_provisions_dossier(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    facture_finale_id: Uuid,
    plafond_centimes: i64,
) -> Result<i64, ApiError> {
    if plafond_centimes <= 0 {
        return Ok(0);
    }
    let candidates = sqlx::query_scalar::<_, Uuid>(
        r#"
        SELECT f.id
        FROM factures f
        WHERE f.cabinet_id = $1
          AND f.dossier_id = $2
          AND f.type = 'facture'
          AND f.acompte
          AND f.statut = 'validee'
          AND NOT EXISTS (
              SELECT 1 FROM facture_provisions_imputees i WHERE i.provision_id = f.id
          )
        ORDER BY f.numero ASC NULLS LAST, f.id
        FOR UPDATE OF f
        "#,
    )
    .bind(cabinet_id)
    .bind(dossier_id)
    .fetch_all(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("lecture des provisions"))?;

    let mut total = 0_i64;
    for provision_id in candidates {
        // Lu une fois la provision verrouillée : un règlement enregistré pendant l'attente du verrou compte.
        let encaisse = sqlx::query_scalar::<_, i64>(
            "SELECT COALESCE(SUM(montant_centimes), 0)::bigint FROM facture_encaissements WHERE facture_id = $1",
        )
        .bind(provision_id)
        .fetch_one(&mut **tx)
        .await
        .map_err(|_| ApiError::internal("règlements de la provision"))?;
        if encaisse <= 0 {
            continue;
        }
        let reste = plafond_centimes - total;
        if reste <= 0 {
            break;
        }
        let montant = encaisse.min(reste);
        sqlx::query(
            r#"
            INSERT INTO facture_provisions_imputees (
                provision_id, facture_finale_id, cabinet_id, montant_impute_centimes
            ) VALUES ($1, $2, $3, $4)
            "#,
        )
        .bind(provision_id)
        .bind(facture_finale_id)
        .bind(cabinet_id)
        .bind(montant)
        .execute(&mut **tx)
        .await
        .map_err(|_| ApiError::internal("imputation de provision"))?;
        total += montant;
    }
    Ok(total)
}

/// Copies figées à la validation, si la facture en a (les factures validées avant leur introduction n'en ont pas).
pub async fn charger_mentions(
    pool: &sqlx::PgPool,
    facture_id: Uuid,
) -> Result<Option<MentionsFigees>, ApiError> {
    let ligne = sqlx::query_as::<
        _,
        (
            sqlx::types::Json<crate::identite_cabinet::Vendeur>,
            sqlx::types::Json<Acheteur>,
            i64,
        ),
    >(
        "SELECT vendeur, acheteur, deja_paye_centimes FROM facture_mentions WHERE facture_id = $1",
    )
    .bind(facture_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture des mentions"))?;
    Ok(
        ligne.map(|(vendeur, acheteur, deja_paye_centimes)| MentionsFigees {
            vendeur: vendeur.0,
            acheteur: acheteur.0,
            deja_paye_centimes,
        }),
    )
}

fn cle_d_une_autre_facture() -> ApiError {
    ApiError::conflict("Cette clé d'idempotence a déjà servi pour une autre facture")
}

/// Rien de neuf à envoyer : la clé a déjà servi à cette facture, ou un dépôt est en cours ou abouti. Clé d'une autre
/// facture : 409. `envois_plateforme` garde les clés des dépôts faits avant la file.
async fn depot_deja_demande<'e>(
    executeur: impl sqlx::PgExecutor<'e>,
    facture_id: Uuid,
    cle: &str,
) -> Result<bool, ApiError> {
    let (ailleurs, deja) = sqlx::query_as::<_, (bool, bool)>(
        r#"
        WITH cles AS (
            SELECT facture_id FROM file_plateforme WHERE cle_idempotence = $2
            UNION ALL
            SELECT facture_id FROM envois_plateforme WHERE cle_idempotence = $2
        )
        SELECT EXISTS (SELECT 1 FROM cles WHERE facture_id <> $1),
               EXISTS (SELECT 1 FROM cles WHERE facture_id = $1)
               OR EXISTS (SELECT 1 FROM factures WHERE id = $1 AND statut_pa IN ('deposee', 'acceptee'))
               OR EXISTS (SELECT 1 FROM file_plateforme
                          WHERE facture_id = $1 AND genre <> 'reglement' AND etat <> 'refusee')
        "#,
    )
    .bind(facture_id)
    .bind(cle)
    .fetch_one(executeur)
    .await
    .map_err(|_| ApiError::internal("lecture envoi"))?;
    if ailleurs {
        return Err(cle_d_une_autre_facture());
    }
    Ok(deja)
}

#[utoipa::path(
    post,
    path = "/factures/{id}/emettre",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Identifiant de la facture validée")),
    request_body = EmettreRequest,
    responses(
        (status = 200, description = "Dépôt inscrit (PDF Factur-X figé à la validation, ou e-reporting pour un particulier ou un client étranger) et état de la facture après une première tentative : `a_deposer` si la plateforme est absente ou en panne (l'instance réessaie), `deposee`, ou `rejetee` avec son motif. Même clé, ou dépôt déjà en cours ou abouti : état courant, sans nouvel envoi. Une facture `rejetee` se redépose avec une clé nouvelle", body = FactureResponse),
        (status = 400, description = "Clé d'idempotence invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable, d'un autre cabinet ou d'un dossier restreint hors accès (même réponse)", body = crate::error::ApiErrorBody),
        (status = 409, description = "Facture visible mais pas encore validée, clé d'idempotence déjà prise par une autre facture, ou facture trop ancienne pour être régénérée", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn emettre(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
    Json(body): Json<EmettreRequest>,
) -> Result<Json<FactureResponse>, ApiError> {
    let facture = facture_validee(&state, claims.cabinet_id, claims.sub, id).await?;
    let cle = cle_nette(&body.cle_idempotence)?;
    if depot_deja_demande(&state.pool, id, cle).await? {
        return charger(&state, claims.cabinet_id, id).await.map(Json);
    }
    let genre = match facture.type_client.as_str() {
        "particulier" | "etranger" => "e_reporting",
        _ => {
            // Ce qui empêcherait de produire le dépôt se dit maintenant, pas dans la tâche de fond.
            depot_de(&state.pool, id).await?;
            "depot"
        }
    };
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("transaction"))?;
    sqlx::query("SELECT 1 FROM factures WHERE id = $1 FOR UPDATE")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lecture facture"))?;
    // Relu sous verrou : une autre demande a pu passer entre-temps.
    if depot_deja_demande(&mut *tx, id, cle).await? {
        drop(tx);
        return charger(&state, claims.cabinet_id, id).await.map(Json);
    }
    let envoi = inscrire_depot(&mut tx, claims.cabinet_id, id, genre, cle)
        .await
        .map_err(|_| ApiError::internal("inscription de l'envoi"))?
        .ok_or_else(cle_d_une_autre_facture)?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("commit"))?;
    FilePlateforme::new(state.pool.clone()).tenter(envoi).await;
    charger(&state, claims.cabinet_id, id).await.map(Json)
}

#[utoipa::path(
    post,
    path = "/factures/{id}/encaissements",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Identifiant de la facture validée")),
    request_body = EncaisserRequest,
    responses(
        (status = 200, description = "Règlement enregistré avec sa date (montant en centimes), et sa transmission à la plateforme agréée inscrite dans la même transaction : elle part une fois la facture déposée, et n'empêche jamais l'enregistrement. Même clé et même contenu : rien n'est ajouté", body = FactureResponse),
        (status = 400, description = "Montant nul ou négatif, date absente, invalide ou future, clé d'idempotence invalide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable, d'un autre cabinet ou d'un dossier restreint hors accès (même réponse)", body = crate::error::ApiErrorBody),
        (status = 409, description = "Facture visible mais pas encore validée, avoir, créance irrécouvrable, montant supérieur au reste dû (que le message donne), ou clé d'idempotence déjà prise par un autre règlement", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn encaisser(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
    Json(body): Json<EncaisserRequest>,
) -> Result<Json<FactureResponse>, ApiError> {
    let facture = facture_validee(&state, claims.cabinet_id, claims.sub, id).await?;
    if facture.type_document != "facture" {
        return Err(ApiError::conflict("Un avoir ne se règle pas"));
    }
    if body.montant_centimes <= 0 {
        return Err(ApiError::bad_request("Montant nul"));
    }
    let cle = cle_nette(&body.cle_idempotence)?;
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("transaction"))?;
    let aujourdhui = date_paris(&mut *tx, time::OffsetDateTime::now_utc()).await?;
    let date = date_reglement(body.date_reglement.as_deref(), aujourdhui)?;
    // Les règlements d'une facture passent un par un : chacun voit le reste dû que laisse le précédent.
    let (irrecouvrable, du) = sqlx::query_as::<_, (bool, i64)>(
        "SELECT irrecouvrable, montant_ttc_centimes - provisions_imputees_centimes FROM factures WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture facture"))?;
    let deja = sqlx::query_as::<_, (Uuid, i64, Option<time::Date>)>(
        "SELECT facture_id, montant_centimes, date_reglement FROM facture_encaissements WHERE cle_idempotence = $1",
    )
    .bind(cle)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture encaissement"))?;
    let cle_prise =
        || ApiError::conflict("Cette clé d'idempotence a déjà servi pour un autre règlement");
    if let Some(deja) = deja {
        if deja != (id, body.montant_centimes, Some(date)) {
            return Err(cle_prise());
        }
        drop(tx);
        return charger(&state, claims.cabinet_id, id).await.map(Json);
    }
    if irrecouvrable {
        return Err(ApiError::conflict(
            "Créance irrécouvrable : encaissement impossible tant qu'elle n'est pas levée.",
        ));
    }
    let reste = reste_du(&mut *tx, id).await?;
    if body.montant_centimes > reste {
        return Err(ApiError::conflict(format!(
            "Le règlement dépasse le reste dû, qui est de {}.",
            format_euros(reste)
        )));
    }
    let (debours, deja_regle) = sqlx::query_as::<_, (i64, i64)>(
        r#"
        SELECT (SELECT COALESCE(SUM(montant_ht_centimes), 0)::bigint FROM facture_lignes
                WHERE facture_id = $1 AND nature = 'debours'),
               (SELECT COALESCE(SUM(montant_centimes), 0)::bigint FROM facture_encaissements WHERE facture_id = $1)
        "#,
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("ventilation"))?;
    let encaissement_id = Uuid::now_v7();
    let insere = sqlx::query(
        "INSERT INTO facture_encaissements (id, facture_id, montant_centimes, cle_idempotence, date_reglement, debours_centimes, transmission) VALUES ($1, $2, $3, $4, $5, $6, 'a_transmettre') ON CONFLICT (cle_idempotence) DO NOTHING",
    )
    .bind(encaissement_id)
    .bind(id)
    .bind(body.montant_centimes)
    .bind(cle)
    .bind(date)
    .bind(part_debours(du, debours, deja_regle, body.montant_centimes))
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("encaissement"))?;
    if insere.rows_affected() == 0 {
        // Une autre facture vient de prendre la clé.
        return Err(cle_prise());
    }
    let envoi = inscrire_reglement(&mut tx, claims.cabinet_id, id, encaissement_id)
        .await
        .map_err(|_| ApiError::internal("inscription de l'envoi"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("commit"))?;
    FilePlateforme::new(state.pool.clone()).tenter(envoi).await;
    charger(&state, claims.cabinet_id, id).await.map(Json)
}

#[utoipa::path(
    post,
    path = "/factures/{id}/avoir",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Identifiant de la facture d'origine, validée")),
    request_body = AvoirRequest,
    responses(
        (status = 200, description = "Avoir créé et validé (nouveau numéro, mêmes montants que la facture d'origine) ; rejeu avec le même identifiant d'avoir sans effet", body = FactureResponse),
        (status = 400, description = "Un avoir ne corrige qu'une facture (la source est déjà un avoir)", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture d'origine introuvable, d'un autre cabinet ou d'un dossier restreint hors accès ; ou identifiant d'avoir déjà pris par une autre facture, un autre avoir ou un autre cabinet (même réponse)", body = crate::error::ApiErrorBody),
        (status = 409, description = "Facture d'origine visible mais pas encore validée", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn avoir(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(origine): axum::extract::Path<Uuid>,
    Json(body): Json<AvoirRequest>,
) -> Result<Json<FactureResponse>, ApiError> {
    let source = facture_validee(&state, claims.cabinet_id, claims.sub, origine).await?;
    if source.type_document != "facture" {
        return Err(ApiError::bad_request("Un avoir ne corrige qu'une facture"));
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("transaction"))?;
    // Rejeux concurrents du même avoir : sérialisés, le second voit le premier.
    crate::verrous::verrouiller_uuid(&mut tx, body.id)
        .await
        .map_err(|_| ApiError::internal("verrou avoir"))?;
    let deja = sqlx::query_as::<_, (Uuid, String, Option<Uuid>)>(
        "SELECT cabinet_id, type, facture_origine_id FROM factures WHERE id = $1",
    )
    .bind(body.id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture avoir"))?;
    if let Some((cabinet_id, type_document, origine_existante)) = deja {
        // Un identifiant déjà pris par une autre facture, un autre avoir ou un autre cabinet n'est pas à rendre.
        if cabinet_id != claims.cabinet_id
            || type_document != "avoir"
            || origine_existante != Some(origine)
        {
            return Err(ApiError::not_found("Facture introuvable"));
        }
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("commit"))?;
        produire_artefacts(&state.pool, body.id).await?;
        return charger(&state, claims.cabinet_id, body.id).await.map(Json);
    }
    // Les deux identités de l'avoir sont celles de la facture corrigée, telles qu'elles étaient à son émission
    // (F15). Une facture validée avant l'introduction des copies figées n'en a pas : l'avoir retombe alors sur
    // l'identité courante du cabinet et la fiche du client, avec les mêmes refus qu'une validation.
    let (contact_origine, objet_origine) = sqlx::query_as::<_, (Option<Uuid>, Option<String>)>(
        "SELECT contact_id, objet FROM factures WHERE id = $1",
    )
    .bind(origine)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture facture source"))?;
    let (mentions, contact_id) = match charger_mentions(&state.pool, origine).await? {
        Some(mentions) => (mentions, contact_origine),
        None => {
            let vendeur = vendeur_du_cabinet(&mut tx, claims.cabinet_id).await?;
            let contact = match contact_origine {
                Some(contact) => contact,
                None => client_du_dossier(&mut tx, claims.cabinet_id, source.dossier_id).await?,
            };
            let fiche = charger_fiche_client(&mut tx, claims.cabinet_id, contact).await?;
            let acheteur = acheteur_depuis_fiche(&fiche, &source.type_client)?;
            (
                MentionsFigees {
                    vendeur,
                    acheteur,
                    deja_paye_centimes: 0,
                },
                Some(contact),
            )
        }
    };
    // Brouillon d'abord : le déclencheur d'immutabilité refuse les lignes si déjà validée.
    sqlx::query(
        r#"
        INSERT INTO factures (
            id, cabinet_id, dossier_id, type, statut, facture_origine_id,
            montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, taux_tva_bp, type_client,
            contact_id, objet
        ) VALUES ($1, $2, $3, 'avoir', 'brouillon', $4, $5, $6, $7, $8, $9, $10, $11)
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(source.dossier_id)
    .bind(origine)
    .bind(source.montant_ht_centimes)
    .bind(source.montant_tva_centimes)
    .bind(source.montant_ttc_centimes)
    .bind(source.taux_tva_bp)
    .bind(&source.type_client)
    .bind(contact_id)
    .bind(objet_origine.as_deref())
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("création avoir"))?;
    let lignes = sqlx::query_as::<_, (String, String, i64)>(
        "SELECT libelle, nature, montant_ht_centimes FROM facture_lignes WHERE facture_id = $1 ORDER BY rang NULLS LAST, id",
    )
    .bind(origine)
    .fetch_all(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lignes source"))?;
    for (rang, (libelle, nature, montant)) in lignes.into_iter().enumerate() {
        // Logique avoir existante : mêmes montants, type document 381 (CII) ; pas d'invention fiscale.
        sqlx::query(
            "INSERT INTO facture_lignes (id, facture_id, libelle, nature, montant_ht_centimes, rang) VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(Uuid::now_v7())
        .bind(body.id)
        .bind(libelle)
        .bind(nature)
        .bind(montant)
        .bind(i32::try_from(rang).map_err(|_| ApiError::internal("rang de ligne"))?)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("ligne avoir"))?;
    }
    // Un avoir ne se règle pas : son échéance est sa date d'émission (F15).
    let date_emission = date_paris(&mut *tx, time::OffsetDateTime::now_utc()).await?;
    let numero = sqlx::query_as::<_, (i64,)>(
        r#"
        INSERT INTO sequences_factures (cabinet_id, prochain) VALUES ($1, 2)
        ON CONFLICT (cabinet_id) DO UPDATE
            SET prochain = sequences_factures.prochain + 1
        RETURNING prochain - 1
        "#,
    )
    .bind(claims.cabinet_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("numéro avoir"))?
    .0;
    sqlx::query(
        "UPDATE factures SET statut = 'validee', numero = $2, date_emission = $3, date_echeance = $3 WHERE id = $1 AND statut = 'brouillon'",
    )
    .bind(body.id)
    .bind(numero)
    .bind(date_emission)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("validation avoir"))?;
    figer_mentions(
        &mut tx,
        claims.cabinet_id,
        body.id,
        &MentionsFigees {
            deja_paye_centimes: 0,
            ..mentions
        },
    )
    .await?;
    // Cet endpoint crée un avoir aux montants de la facture (avoir total) :
    // les diligences facturées redeviennent libres, avec mention de l'avoir.
    // Un avoir partiel (montants différents) laisserait les diligences inchangées.
    let ht_avoir: i64 =
        sqlx::query_scalar("SELECT montant_ht_centimes FROM factures WHERE id = $1")
            .bind(body.id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| ApiError::internal("lecture montant avoir"))?;
    if ht_avoir == source.montant_ht_centimes {
        let mention = format!("Avoir n°{numero} ({})", body.id);
        sqlx::query(
            r#"
            UPDATE diligences
            SET etat = 'libre',
                facture_id = NULL,
                brouillon_id = NULL,
                historique = CASE
                    WHEN historique IS NULL OR historique = '' THEN $3
                    ELSE historique || E'\n' || $3
                END,
                revision = revision + 1,
                modifie_le = NOW()
            WHERE cabinet_id = $1
              AND facture_id = $2
              AND etat = 'facturee'
            "#,
        )
        .bind(claims.cabinet_id)
        .bind(origine)
        .bind(&mention)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("libération diligences avoir"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("commit avoir"))?;
    produire_artefacts(&state.pool, body.id).await?;
    charger(&state, claims.cabinet_id, body.id).await.map(Json)
}

struct FactureLue {
    dossier_id: Uuid,
    type_document: String,
    type_client: String,
    montant_ht_centimes: i64,
    montant_tva_centimes: i64,
    montant_ttc_centimes: i64,
    taux_tva_bp: i32,
    irrecouvrable: bool,
}

/// Facture validée du cabinet, dans un dossier que l'utilisateur voit. Absente, d'un autre cabinet ou d'un dossier
/// restreint hors `dossier_acces` : un seul 404 « Facture introuvable ». Visible mais pas encore validée : 409.
async fn facture_validee(
    state: &AppState,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    id: Uuid,
) -> Result<FactureLue, ApiError> {
    let row = sqlx::query_as::<_, (Uuid, String, String, String, Option<i64>, i64, i64, i64, i32, bool)>(
        "SELECT dossier_id, type, type_client, statut, numero, montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, taux_tva_bp, irrecouvrable FROM factures WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture facture"))?
    .ok_or_else(|| ApiError::not_found("Facture introuvable"))?;
    exiger_visible_pour(
        &state.pool,
        cabinet_id,
        utilisateur_id,
        row.0,
        "Facture introuvable",
    )
    .await?;
    if row.3 != "validee" {
        return Err(ApiError::conflict("Facture non validée"));
    }
    Ok(FactureLue {
        dossier_id: row.0,
        type_document: row.1,
        type_client: row.2,
        montant_ht_centimes: row.5,
        montant_tva_centimes: row.6,
        montant_ttc_centimes: row.7,
        taux_tva_bp: row.8,
        irrecouvrable: row.9,
    })
}

#[utoipa::path(
    post,
    path = "/factures/{id}/irrecouvrable",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Identifiant de la facture validée")),
    request_body = IrrecouvrableRequest,
    responses(
        (status = 200, description = "Créance posée irrécouvrable (sortie de l'encours et des relances, sans avoir) ; rejeu sans effet", body = FactureResponse),
        (status = 400, description = "Motif ou date invalide, ou avoir", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Facture non validée", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn poser_irrecouvrable(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
    Json(body): Json<IrrecouvrableRequest>,
) -> Result<Json<FactureResponse>, ApiError> {
    let facture = facture_validee(&state, claims.cabinet_id, claims.sub, id).await?;
    if facture.type_document != "facture" {
        return Err(ApiError::bad_request(
            "Un avoir ne peut pas être posé irrécouvrable",
        ));
    }
    let motif = body.motif.trim();
    if motif.is_empty() || motif.chars().count() > 500 {
        return Err(ApiError::bad_request(
            "Motif requis (500 caractères au plus)",
        ));
    }
    let date_opt = body
        .date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(d) = date_opt {
        if !date_aaaa_mm_jj(d) {
            return Err(ApiError::bad_request("Date invalide (AAAA-MM-JJ attendu)"));
        }
    }
    if facture.irrecouvrable {
        return charger(&state, claims.cabinet_id, id).await.map(Json);
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("transaction"))?;
    let date_pose = date_paris(&mut *tx, time::OffsetDateTime::now_utc()).await?;
    let date_appliquee = match date_opt {
        Some(d) => d.to_owned(),
        None => iso(date_pose),
    };
    sqlx::query(
        "UPDATE factures SET irrecouvrable = true, irrecouvrable_motif = $2, irrecouvrable_le = $3::date WHERE id = $1 AND statut = 'validee' AND irrecouvrable = false",
    )
    .bind(id)
    .bind(motif)
    .bind(&date_appliquee)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("pose irrécouvrable"))?;
    noter_historique(
        &mut tx,
        &ContexteChamp {
            cabinet_id: claims.cabinet_id,
            poste_id: claims.poste_id,
            auteur_id: claims.sub,
            base_revision: 1,
            enregistrement_id: id,
            table_cible: "factures",
            dossier_id: Some(facture.dossier_id),
        },
        "irrecouvrable",
        &format!("{date_appliquee}|{motif}"),
    )
    .await?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("commit"))?;
    charger(&state, claims.cabinet_id, id).await.map(Json)
}

#[utoipa::path(
    post,
    path = "/factures/{id}/irrecouvrable/lever",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Identifiant de la facture validée irrécouvrable")),
    responses(
        (status = 200, description = "Créance irrécouvrable levée (retour dans l'encours) ; rejeu sans effet", body = FactureResponse),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Facture non validée", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn lever_irrecouvrable(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> Result<Json<FactureResponse>, ApiError> {
    let facture = facture_validee(&state, claims.cabinet_id, claims.sub, id).await?;
    if !facture.irrecouvrable {
        return charger(&state, claims.cabinet_id, id).await.map(Json);
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("transaction"))?;
    sqlx::query(
        "UPDATE factures SET irrecouvrable = false, irrecouvrable_motif = NULL, irrecouvrable_le = NULL WHERE id = $1 AND statut = 'validee' AND irrecouvrable = true",
    )
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("levée irrécouvrable"))?;
    noter_historique(
        &mut tx,
        &ContexteChamp {
            cabinet_id: claims.cabinet_id,
            poste_id: claims.poste_id,
            auteur_id: claims.sub,
            base_revision: 1,
            enregistrement_id: id,
            table_cible: "factures",
            dossier_id: Some(facture.dossier_id),
        },
        "irrecouvrable",
        "leve",
    )
    .await?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("commit"))?;
    charger(&state, claims.cabinet_id, id).await.map(Json)
}

#[utoipa::path(
    get,
    path = "/factures/{id}/cii",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Identifiant de la facture validée")),
    responses(
        (status = 200, description = "XML CII profil EN 16931 de la facture (le même que celui joint au PDF Factur-X)", body = String, content_type = "application/xml"),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable, d'un autre cabinet ou d'un dossier restreint hors accès (même réponse)", body = crate::error::ApiErrorBody),
        (status = 409, description = "Facture visible mais pas encore validée", body = crate::error::ApiErrorBody),
        (status = 500, description = "Artefact absent ou erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn lire_cii(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> Result<axum::response::Response, ApiError> {
    let _facture = facture_validee(&state, claims.cabinet_id, claims.sub, id).await?;
    produire_artefacts(&state.pool, id).await?;
    let xml = sqlx::query_as::<_, (String,)>(
        "SELECT cii_xml FROM facture_artefacts WHERE facture_id = $1",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture CII"))?
    .map(|row| row.0)
    .ok_or_else(|| ApiError::internal("artefact CII absent"))?;
    Ok(([(CONTENT_TYPE, "application/xml; charset=utf-8")], xml).into_response())
}

#[utoipa::path(
    get,
    path = "/factures/{id}/pdf",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Identifiant de la facture validée")),
    responses(
        (status = 200, description = "PDF/A-3b Factur-X de la facture, servi en pièce jointe (facture.pdf)", body = PdfFacturX, content_type = "application/pdf"),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable, d'un autre cabinet ou d'un dossier restreint hors accès (même réponse)", body = crate::error::ApiErrorBody),
        (status = 409, description = "Facture visible mais pas encore validée", body = crate::error::ApiErrorBody),
        (status = 500, description = "Artefact absent ou erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn lire_pdf(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> Result<axum::response::Response, ApiError> {
    let _facture = facture_validee(&state, claims.cabinet_id, claims.sub, id).await?;
    produire_artefacts(&state.pool, id).await?;
    let pdf = sqlx::query_as::<_, (Vec<u8>,)>(
        "SELECT pdf_octets FROM facture_artefacts WHERE facture_id = $1",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture PDF"))?
    .map(|row| row.0)
    .ok_or_else(|| ApiError::internal("artefact PDF absent"))?;
    let mut reponse = pdf.into_response();
    reponse
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
    reponse.headers_mut().insert(
        HeaderName::from_static("content-disposition"),
        HeaderValue::from_static("attachment; filename=\"facture.pdf\""),
    );
    Ok(reponse)
}

#[utoipa::path(
    get,
    path = "/annuaire/{siren}",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("siren" = String, Path, description = "Numéro SIREN à interroger dans l'annuaire de la plateforme agréée")),
    responses(
        (status = 200, description = "Fiche d'annuaire renvoyée par la plateforme agréée (objet JSON)", body = Object),
        (status = 400, description = "SIREN invalide (clé de Luhn) ou refus de la plateforme agréée", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "SIREN inconnu de l'annuaire", body = crate::error::ApiErrorBody),
        (status = 500, description = "Plateforme agréée absente ou indisponible", body = crate::error::ApiErrorBody),
    )
)]
pub async fn annuaire(
    AuthAccess(_claims): AuthAccess,
    axum::extract::Path(siren): axum::extract::Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    crate::identifiants::verifier_siren_tva(Some(siren.trim()), None)?;
    let pa = HttpPlateformeAgreee::depuis_env().map_err(err_annuaire)?;
    let fiche = pa
        .interroger_annuaire(siren.trim())
        .await
        .map_err(err_annuaire)?;
    Ok(Json(fiche))
}

struct LigneLue {
    libelle: String,
    debours: bool,
    montant_ht_centimes: i64,
}

/// Tout ce qu'il faut pour écrire le CII et le PDF, lu en base : les montants et les lignes de la facture, ses dates
/// et les copies figées des identités. Rien n'est recalculé à partir de l'identité courante du cabinet ni de la
/// fiche du client, ni de l'horloge : une régénération produit le même fichier, à l'octet.
pub struct DonneesFacture {
    numero: i64,
    avoir: bool,
    acompte: bool,
    reference_origine: Option<i64>,
    objet: Option<String>,
    date_emission: time::Date,
    date_echeance: time::Date,
    lignes: Vec<LigneLue>,
    taux_bp: i32,
    tva_centimes: i64,
    ttc_centimes: i64,
    mentions: MentionsFigees,
}

/// Lit les données d'une facture validée. Une facture validée avant l'introduction des mentions figées n'a ni date
/// d'émission ni copies : son PDF et son CII ne peuvent plus être régénérés (409), rien n'est inventé.
pub async fn lire_donnees_facture(
    pool: &sqlx::PgPool,
    id: Uuid,
) -> Result<DonneesFacture, ApiError> {
    type Ligne = (
        String,
        Option<i64>,
        i32,
        i64,
        i64,
        Option<String>,
        Option<time::Date>,
        Option<time::Date>,
        Option<Uuid>,
        bool,
    );
    let ligne = sqlx::query_as::<_, Ligne>(
        "SELECT type, numero, taux_tva_bp, montant_tva_centimes, montant_ttc_centimes, objet, date_emission, date_echeance, facture_origine_id, acompte FROM factures WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture facture"))?
    .ok_or_else(|| ApiError::not_found("Facture introuvable"))?;
    let (
        type_document,
        numero,
        taux_bp,
        tva_centimes,
        ttc_centimes,
        objet,
        emission,
        echeance,
        origine,
        acompte,
    ) = ligne;
    let (Some(numero), Some(date_emission), Some(date_echeance), Some(mentions)) = (
        numero,
        emission,
        echeance,
        charger_mentions(pool, id).await?,
    ) else {
        return Err(ApiError::conflict(
            "Cette facture a été validée avant l'enregistrement de sa date d'émission et de ses mentions : son PDF et son CII ne peuvent plus être régénérés.",
        ));
    };
    let reference_origine = match origine {
        Some(origine) => {
            sqlx::query_scalar::<_, Option<i64>>("SELECT numero FROM factures WHERE id = $1")
                .bind(origine)
                .fetch_one(pool)
                .await
                .map_err(|_| ApiError::internal("lecture facture d'origine"))?
        }
        None => None,
    };
    let lignes = sqlx::query_as::<_, (String, String, i64)>(
        "SELECT libelle, nature, montant_ht_centimes FROM facture_lignes WHERE facture_id = $1 ORDER BY rang NULLS LAST, id",
    )
    .bind(id)
    .fetch_all(pool)
    .await
    .map_err(|_| ApiError::internal("lignes"))?
    .into_iter()
    .map(|(libelle, nature, montant_ht_centimes)| LigneLue {
        libelle,
        debours: nature == "debours",
        montant_ht_centimes,
    })
    .collect();
    Ok(DonneesFacture {
        numero,
        avoir: type_document == "avoir",
        acompte: acompte && type_document != "avoir",
        reference_origine,
        objet,
        date_emission,
        date_echeance,
        lignes,
        taux_bp,
        tva_centimes,
        ttc_centimes,
        mentions,
    })
}

/// CII de la facture d'après les seules données lues en base.
pub fn cii_depuis_donnees(donnees: &DonneesFacture) -> String {
    let lignes: Vec<LigneCii<'_>> = donnees
        .lignes
        .iter()
        .map(|l| LigneCii {
            libelle: &l.libelle,
            debours: l.debours,
            montant_ht_centimes: l.montant_ht_centimes,
        })
        .collect();
    let vendeur = &donnees.mentions.vendeur;
    let acheteur = &donnees.mentions.acheteur;
    cii_en16931(&FactureCii {
        numero: donnees.numero,
        avoir: donnees.avoir,
        acompte: donnees.acompte,
        reference_origine: donnees.reference_origine,
        date_emission: donnees.date_emission,
        date_echeance: donnees.date_echeance,
        lignes: &lignes,
        tva_centimes: donnees.tva_centimes,
        ttc_centimes: donnees.ttc_centimes,
        taux_bp: donnees.taux_bp,
        deja_paye_centimes: donnees.mentions.deja_paye_centimes,
        vendeur: PartieCii {
            nom: &vendeur.denomination,
            forme_juridique: Some(&vendeur.forme_juridique),
            siren: Some(&vendeur.siren),
            numero_tva: Some(&vendeur.numero_tva),
            adresse_ligne: &vendeur.adresse_ligne,
            code_postal: &vendeur.code_postal,
            ville: &vendeur.ville,
            pays: &vendeur.pays,
        },
        acheteur: PartieCii {
            nom: &acheteur.nom,
            forme_juridique: None,
            siren: acheteur.siren.as_deref(),
            numero_tva: acheteur.numero_tva.as_deref(),
            adresse_ligne: &acheteur.adresse.ligne,
            code_postal: &acheteur.adresse.code_postal,
            ville: &acheteur.adresse.ville,
            pays: &acheteur.adresse.pays,
        },
        iban: &vendeur.iban,
        bic: Some(&vendeur.bic),
        mentions_paiement: vendeur.mentions_paiement.as_deref(),
    })
}

/// PDF/A-3b de la facture, avec le CII joint, d'après les seules données lues en base.
pub fn pdf_depuis_donnees(donnees: &DonneesFacture, cii_xml: &str) -> Result<Vec<u8>, String> {
    let lignes: Vec<LignePdf<'_>> = donnees
        .lignes
        .iter()
        .map(|l| LignePdf {
            libelle: &l.libelle,
            debours: l.debours,
            montant_ht_centimes: l.montant_ht_centimes,
        })
        .collect();
    pdf_facturx::generer_pdf_a3b(&pdf_facturx::DonneesPdf {
        cii_xml,
        numero: donnees.numero,
        avoir: donnees.avoir,
        reference_origine: donnees.reference_origine,
        objet: donnees.objet.as_deref(),
        date_emission: donnees.date_emission,
        date_echeance: donnees.date_echeance,
        vendeur: &donnees.mentions.vendeur,
        acheteur: &donnees.mentions.acheteur,
        lignes: &lignes,
        taux_bp: donnees.taux_bp,
        tva_centimes: donnees.tva_centimes,
        ttc_centimes: donnees.ttc_centimes,
        deja_paye_centimes: donnees.mentions.deja_paye_centimes,
    })
}

/// PDF Factur-X tel qu'il a été figé à la validation (octets stockés, jamais régénérés).
async fn lire_pdf_fige(pool: &sqlx::PgPool, id: Uuid) -> Result<Vec<u8>, ApiError> {
    sqlx::query_scalar::<_, Vec<u8>>(
        "SELECT pdf_octets FROM facture_artefacts WHERE facture_id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture PDF"))?
    .ok_or_else(|| ApiError::internal("artefact PDF absent"))
}

/// Dépôt d'une facture validée : le PDF Factur-X figé à la validation (jamais un PDF régénéré pour l'occasion) et,
/// tirées de la base, les valeurs que la plateforme rapproche du CII joint (numéro, date, montants, vendeur, acheteur).
pub(crate) async fn depot_de(pool: &sqlx::PgPool, id: Uuid) -> Result<DepotFacture, ApiError> {
    produire_artefacts(pool, id).await?;
    let pdf = lire_pdf_fige(pool, id).await?;
    let donnees = lire_donnees_facture(pool, id).await?;
    let (pdf_sha256, pdf_facturx_base64) = empreinte_et_base64(&pdf);
    let vendeur = donnees.mentions.vendeur;
    let acheteur = donnees.mentions.acheteur;
    let type_document = if donnees.avoir {
        "avoir"
    } else if donnees.acompte {
        "acompte"
    } else {
        "facture"
    };
    Ok(DepotFacture {
        reference: id.to_string(),
        numero: Some(donnees.numero),
        montant_ttc_centimes: donnees.ttc_centimes,
        type_document: type_document.to_owned(),
        date_emission: iso(donnees.date_emission),
        montant_ht_centimes: donnees.ttc_centimes - donnees.tva_centimes,
        montant_tva_centimes: donnees.tva_centimes,
        vendeur: PartieDeclaree {
            nom: vendeur.denomination,
            siren: Some(vendeur.siren),
            numero_tva: Some(vendeur.numero_tva),
        },
        acheteur: PartieDeclaree {
            nom: acheteur.nom,
            siren: acheteur.siren,
            numero_tva: acheteur.numero_tva,
        },
        pdf_sha256,
        pdf_facturx_base64,
    })
}

/// Transaction déclarée pour un particulier ou un client étranger (F8).
pub(crate) async fn e_reporting_de(
    pool: &sqlx::PgPool,
    id: Uuid,
) -> Result<serde_json::Value, ApiError> {
    let (numero, montant_ttc_centimes, type_client) =
        sqlx::query_as::<_, (Option<i64>, i64, String)>(
            "SELECT numero, montant_ttc_centimes, type_client FROM factures WHERE id = $1",
        )
        .bind(id)
        .fetch_one(pool)
        .await
        .map_err(|_| ApiError::internal("lecture facture"))?;
    Ok(serde_json::json!({
        "reference": id.to_string(),
        "numero": numero,
        "montant_ttc_centimes": montant_ttc_centimes,
        "type_client": type_client,
    }))
}

/// CII d'une facture validée, régénéré depuis la base (sans toucher aux artefacts stockés).
pub async fn cii_depuis_base(pool: &sqlx::PgPool, id: Uuid) -> Result<String, ApiError> {
    Ok(cii_depuis_donnees(&lire_donnees_facture(pool, id).await?))
}

/// PDF d'une facture validée, régénéré depuis la base (sans toucher aux artefacts stockés).
pub async fn pdf_depuis_base(pool: &sqlx::PgPool, id: Uuid) -> Result<Vec<u8>, ApiError> {
    let donnees = lire_donnees_facture(pool, id).await?;
    tokio::task::spawn_blocking(move || {
        let xml = cii_depuis_donnees(&donnees);
        pdf_depuis_donnees(&donnees, &xml)
    })
    .await
    .map_err(|_| ApiError::internal("tâche PDF"))?
    .map_err(|err| ApiError::internal(format!("PDF Factur-X : {err}")))
}

/// PDF et CII figés de la facture, produits au premier besoin. L'appelant a contrôlé qu'elle est validée et visible.
async fn produire_artefacts(pool: &sqlx::PgPool, id: Uuid) -> Result<(), ApiError> {
    let existe =
        sqlx::query_as::<_, (i64,)>("SELECT COUNT(*) FROM facture_artefacts WHERE facture_id = $1")
            .bind(id)
            .fetch_one(pool)
            .await
            .map_err(|_| ApiError::internal("lecture artefacts"))?
            .0;
    if existe > 0 {
        return Ok(());
    }
    let donnees = lire_donnees_facture(pool, id).await?;
    let (xml, pdf) = tokio::task::spawn_blocking(move || {
        let xml = cii_depuis_donnees(&donnees);
        pdf_depuis_donnees(&donnees, &xml).map(|pdf| (xml, pdf))
    })
    .await
    .map_err(|_| ApiError::internal("tâche PDF"))?
    .map_err(|err| ApiError::internal(format!("PDF Factur-X : {err}")))?;
    sqlx::query(
        "INSERT INTO facture_artefacts (facture_id, cii_xml, pdf_octets) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(xml)
    .bind(pdf)
    .execute(pool)
    .await
    .map_err(|_| ApiError::internal("stockage artefacts"))?;
    Ok(())
}

fn montants(lignes: &[LigneFacture], taux_bp: i32) -> Result<(i64, i64, i64), ApiError> {
    if lignes.is_empty() || !(0..=10_000).contains(&taux_bp) {
        return Err(ApiError::bad_request("Lignes ou taux invalides"));
    }
    let mut ht = 0_i64;
    let mut taxable = 0_i64;
    for ligne in lignes {
        // Remise : montant négatif autorisé ; zéro refusé.
        if ligne.montant_ht_centimes == 0 || ligne.libelle.trim().is_empty() {
            return Err(ApiError::bad_request("Ligne invalide"));
        }
        if !matches!(ligne.nature.as_str(), "honoraires" | "debours" | "frais") {
            return Err(ApiError::bad_request("Nature inconnue"));
        }
        ht += ligne.montant_ht_centimes;
        if ligne.nature != "debours" {
            taxable += ligne.montant_ht_centimes;
        }
    }
    let tva = tva_centimes(taxable, taux_bp);
    Ok((ht, tva, ht + tva))
}

pub(crate) async fn charger(
    state: &AppState,
    cabinet_id: Uuid,
    id: Uuid,
) -> Result<FactureResponse, ApiError> {
    type Ligne = (
        String,
        Option<i64>,
        i64,
        i64,
        i64,
        Option<String>,
        Option<time::Date>,
        Option<time::Date>,
        bool,
        bool,
        Option<String>,
        Option<time::Date>,
        Option<String>,
        Option<String>,
        Option<time::OffsetDateTime>,
    );
    let row = sqlx::query_as::<_, Ligne>(
        "SELECT statut, numero, montant_ht_centimes, montant_tva_centimes, montant_ttc_centimes, objet, date_emission, date_echeance, acompte, irrecouvrable, irrecouvrable_motif, irrecouvrable_le, statut_pa, statut_pa_motif, statut_pa_le FROM factures WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture facture"))?
    .ok_or_else(|| ApiError::not_found("Facture introuvable"))?;
    let deja_paye = charger_mentions(&state.pool, id)
        .await?
        .map(|m| m.deja_paye_centimes)
        .unwrap_or(0);
    Ok(FactureResponse {
        id,
        statut: row.0,
        numero: row.1,
        montant_ht_centimes: row.2,
        montant_tva_centimes: row.3,
        montant_ttc_centimes: row.4,
        objet: row.5,
        date_emission: row.6.map(iso),
        date_echeance: row.7.map(iso),
        acompte: row.8,
        irrecouvrable: row.9,
        irrecouvrable_motif: row.10,
        irrecouvrable_le: row.11.map(iso),
        deja_paye_centimes: deja_paye,
        statut_pa: row.12,
        statut_pa_motif: row.13,
        statut_pa_le: row.14.and_then(|le| {
            le.format(&time::format_description::well_known::Rfc3339)
                .ok()
        }),
    })
}
