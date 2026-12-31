//! Création et modification de diligences (jalon Diligences).

use crate::auth::access::AuthAccess;
use crate::conflits::{
    appliquer_champ_i64, appliquer_champ_texte, cle_idempotence, reserver_idempotence,
    valider_base_revision, ContexteChamp,
};
use crate::droits::{exiger_dossier_visible, exiger_visible_pour};
use crate::error::ApiError;
use crate::facturation::{
    ht_hors_temps_centimes, ht_remise_centimes, ht_temps_centimes, resoudre_taux_horaire,
    EntreeTauxHoraire,
};
use crate::routes::membres_dossier::{verrouiller_droits_du_cabinet, Charge, GROUPES_PAR_PERSONNE};
use crate::routes::types_diligence::code_pour_diligence;
use crate::state::AppState;
use axum::http::StatusCode;
use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use sqlx::Acquire;
use std::sync::Arc;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Deserialize, ToSchema)]
pub struct CreerDiligenceRequest {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub date_diligence: String,
    pub type_id: Uuid,
    /// Millièmes : minutes × 1000 pour le temps passé ; sinon quantité × 1000.
    pub quantite_milli: i64,
    pub prix_unitaire_centimes: i64,
    pub description: Option<String>,
    pub facturable: Option<bool>,
    pub origine: Option<String>,
    pub idempotence_cle: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct DiligenceResponse {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub date_diligence: String,
    pub type_id: Uuid,
    pub quantite_milli: i64,
    pub prix_unitaire_centimes: i64,
    pub montant_ht_centimes: i64,
    pub facturable: bool,
    pub etat: String,
    pub revision: i64,
}

#[utoipa::path(
    post,
    path = "/diligences",
    tag = "factures",
    security(("bearer_auth" = [])),
    request_body = CreerDiligenceRequest,
    responses(
        (status = 200, description = "Diligence créée, ou déjà présente (rejeu)", body = DiligenceResponse),
        (status = 400, description = "Champs invalides", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier ou type introuvable", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn creer_diligence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<CreerDiligenceRequest>,
) -> Result<Json<DiligenceResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if !date_civile_ok(&body.date_diligence) {
        return Err(ApiError::bad_request("Date de diligence invalide"));
    }
    if body.quantite_milli == 0 {
        return Err(ApiError::bad_request("Quantité invalide"));
    }
    let origine = body.origine.as_deref().unwrap_or("saisie");
    if !matches!(origine, "saisie" | "chronometre" | "mail" | "reprise") {
        return Err(ApiError::bad_request("Origine invalide"));
    }
    exiger_dossier_visible(&state.pool, claims.cabinet_id, claims.sub, body.dossier_id).await?;

    let deja = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM diligences WHERE id = $1 AND cabinet_id = $2)",
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .fetch_one(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture diligence"))?;
    if deja {
        return charger_diligence(&state, claims.cabinet_id, claims.sub, body.id)
            .await
            .map(Json);
    }
    let code = code_pour_diligence(&state.pool, claims.cabinet_id, body.type_id).await?;
    let montant = calculer_montant(&code, body.quantite_milli, body.prix_unitaire_centimes)?;
    let facturable = body.facturable.unwrap_or(true);
    let description = body.description.clone().unwrap_or_default();
    let visibilite = sqlx::query_as::<_, (String,)>(
        "SELECT visibilite FROM dossiers WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(body.dossier_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("visibilité dossier"))?
    .ok_or_else(|| ApiError::not_found("Dossier introuvable"))?
    .0;

    sqlx::query(
        r#"
        INSERT INTO diligences (
            id, cabinet_id, dossier_id, date_diligence, intervenant_id, description,
            type_id, quantite_milli, prix_unitaire_centimes, montant_ht_centimes,
            facturable, etat, origine, auteur_id, visibilite, revision
        )
        VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9, $10,
            $11, 'libre', $12, $13, $14, 1
        )
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .bind(body.id)
    .bind(claims.cabinet_id)
    .bind(body.dossier_id)
    .bind(&body.date_diligence)
    .bind(claims.sub)
    .bind(&description)
    .bind(body.type_id)
    .bind(body.quantite_milli)
    .bind(body.prix_unitaire_centimes)
    .bind(montant)
    .bind(facturable)
    .bind(origine)
    .bind(claims.sub)
    .bind(visibilite)
    .execute(&state.pool)
    .await
    .map_err(|_| ApiError::internal("création diligence"))?;

    charger_diligence(&state, claims.cabinet_id, claims.sub, body.id)
        .await
        .map(Json)
}

async fn charger_diligence(
    state: &AppState,
    cabinet_id: Uuid,
    utilisateur_id: Uuid,
    id: Uuid,
) -> Result<DiligenceResponse, ApiError> {
    let row = sqlx::query_as::<_, (Uuid, Uuid, String, Uuid, i64, i64, i64, bool, String, i64)>(
        r#"
        SELECT id, dossier_id, date_diligence, type_id, quantite_milli, prix_unitaire_centimes,
               montant_ht_centimes, facturable, etat, revision
        FROM diligences WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(id)
    .bind(cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture diligence"))?
    .ok_or_else(|| ApiError::not_found("Diligence introuvable"))?;

    exiger_visible_pour(
        &state.pool,
        cabinet_id,
        utilisateur_id,
        row.1,
        "Diligence introuvable",
    )
    .await?;

    Ok(DiligenceResponse {
        id: row.0,
        dossier_id: row.1,
        date_diligence: row.2,
        type_id: row.3,
        quantite_milli: row.4,
        prix_unitaire_centimes: row.5,
        montant_ht_centimes: row.6,
        facturable: row.7,
        etat: row.8,
        revision: row.9,
    })
}

fn calculer_montant(code: &str, quantite_milli: i64, prix: i64) -> Result<i64, ApiError> {
    if code == "temps_passe" {
        if quantite_milli % 1_000 != 0 {
            return Err(ApiError::bad_request(
                "Pour le temps passé, la quantité doit être un nombre entier de minutes",
            ));
        }
        let minutes = i32::try_from(quantite_milli / 1_000)
            .map_err(|_| ApiError::bad_request("Minutes hors limites"))?;
        return ht_temps_centimes(minutes, prix)
            .ok_or_else(|| ApiError::bad_request("Minutes ou taux invalides"));
    }
    if code == "remise" {
        return ht_remise_centimes(quantite_milli, prix)
            .ok_or_else(|| ApiError::bad_request("Quantité ou prix invalides pour une remise"));
    }
    ht_hors_temps_centimes(quantite_milli, prix)
        .ok_or_else(|| ApiError::bad_request("Quantité ou prix invalides"))
}

fn date_civile_ok(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[8..10].iter().all(u8::is_ascii_digit)
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PatchDiligenceRequest {
    pub base_revision: i64,
    pub idempotence_cle: String,
    pub description: Option<String>,
    pub quantite_milli: Option<i64>,
    pub prix_unitaire_centimes: Option<i64>,
    pub facturable: Option<bool>,
    pub type_id: Option<Uuid>,
}

#[utoipa::path(
    patch,
    path = "/diligences/{diligence_id}",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("diligence_id" = Uuid, Path, description = "Identifiant de la diligence")),
    request_body = PatchDiligenceRequest,
    responses(
        (status = 200, description = "Diligence libre mise à jour ; montant recalculé", body = DiligenceResponse),
        (status = 400, description = "Champs invalides", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Diligence introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Diligence réservée ou facturée", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn patch_diligence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(diligence_id): axum::extract::Path<Uuid>,
    Json(body): Json<PatchDiligenceRequest>,
) -> Result<Json<DiligenceResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if body.description.is_none()
        && body.quantite_milli.is_none()
        && body.prix_unitaire_centimes.is_none()
        && body.facturable.is_none()
        && body.type_id.is_none()
    {
        return Err(ApiError::bad_request("Aucun champ à appliquer"));
    }

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return charger_diligence(&state, claims.cabinet_id, claims.sub, diligence_id)
            .await
            .map(Json);
    }

    let courant = sqlx::query_as::<
        _,
        (
            Uuid,
            Uuid,
            Uuid,
            String,
            i64,
            i64,
            i64,
            bool,
            String,
            i64,
            String,
        ),
    >(
        r#"
        SELECT cabinet_id, dossier_id, type_id, description, quantite_milli, prix_unitaire_centimes,
               montant_ht_centimes, facturable, etat, revision, date_diligence
        FROM diligences WHERE id = $1 FOR UPDATE
        "#,
    )
    .bind(diligence_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture diligence"))?
    .ok_or_else(|| ApiError::not_found("Diligence introuvable"))?;

    if courant.0 != claims.cabinet_id {
        return Err(ApiError::not_found("Diligence introuvable"));
    }
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        courant.1,
        "Diligence introuvable",
    )
    .await?;
    if courant.8 != "libre" {
        return Err(ApiError::conflict(
            "Cette diligence n'est plus libre et ne peut pas être modifiée.",
        ));
    }
    valider_base_revision(body.base_revision, courant.9)?;

    let mut revision = courant.9;
    let contexte = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: body.base_revision,
        enregistrement_id: diligence_id,
        table_cible: "diligences",
        dossier_id: Some(courant.1),
    };
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "description",
        body.description.as_deref(),
        &courant.3,
        &mut revision,
    )
    .await?;
    appliquer_champ_i64(
        &mut tx,
        &contexte,
        "quantite_milli",
        body.quantite_milli,
        courant.4,
        &mut revision,
    )
    .await?;
    appliquer_champ_i64(
        &mut tx,
        &contexte,
        "prix_unitaire_centimes",
        body.prix_unitaire_centimes,
        courant.5,
        &mut revision,
    )
    .await?;

    let type_actuel = courant.2.to_string();
    let type_nouveau = body.type_id.map(|id| id.to_string());
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "type_id",
        type_nouveau.as_deref(),
        &type_actuel,
        &mut revision,
    )
    .await?;

    let facturable_actuel = if courant.7 { "true" } else { "false" };
    let facturable_nouveau = body
        .facturable
        .map(|b| if b { "true" } else { "false" }.to_string());
    appliquer_champ_texte(
        &mut tx,
        &contexte,
        "facturable",
        facturable_nouveau.as_deref(),
        facturable_actuel,
        &mut revision,
    )
    .await?;

    let type_id = body.type_id.unwrap_or(courant.2);
    let quantite = body.quantite_milli.unwrap_or(courant.4);
    let prix = body.prix_unitaire_centimes.unwrap_or(courant.5);
    let description = body.description.as_deref().unwrap_or(&courant.3);
    let facturable = body.facturable.unwrap_or(courant.7);

    let code = code_pour_diligence(&mut *tx, claims.cabinet_id, type_id).await?;

    // Temps passé : le taux est figé à l'enregistrement (critère Diligences).
    if code == "temps_passe"
        && body.prix_unitaire_centimes.is_some()
        && body.prix_unitaire_centimes != Some(courant.5)
    {
        return Err(ApiError::bad_request(
            "Le taux d'une diligence de temps passé ne peut pas être modifié.",
        ));
    }

    let montant = calculer_montant(&code, quantite, prix)?;

    if revision != courant.9 {
        sqlx::query(
            r#"
            UPDATE diligences
            SET description = $1, type_id = $2, quantite_milli = $3, prix_unitaire_centimes = $4,
                montant_ht_centimes = $5, facturable = $6, revision = $7, modifie_le = NOW()
            WHERE id = $8
            "#,
        )
        .bind(description)
        .bind(type_id)
        .bind(quantite)
        .bind(prix)
        .bind(montant)
        .bind(facturable)
        .bind(revision)
        .bind(diligence_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("mise à jour diligence"))?;
    }

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    charger_diligence(&state, claims.cabinet_id, claims.sub, diligence_id)
        .await
        .map(Json)
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct PreparerFactureRequest {
    pub id: Uuid,
    pub dossier_id: Uuid,
    pub idempotence_cle: String,
    /// Absente : toutes les diligences libres et facturables du dossier.
    #[serde(default)]
    pub diligence_ids: Option<Vec<Uuid>>,
    /// Joint le relevé détaillé au PDF (stocké sur la facture ; génération à la validation).
    #[serde(default)]
    pub releve_detaille: Option<bool>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct PreparerFactureResponse {
    pub facture_id: Uuid,
    pub diligences_reservees: i64,
    pub non_facturables_ecartees: i64,
    pub montant_ht_centimes: i64,
    pub montant_tva_centimes: i64,
    pub montant_ttc_centimes: i64,
}

/// B16 — art. 10 de la loi du 31 décembre 1971 : honoraire de résultat seulement
/// en complément d'un honoraire principal (temps passé ou forfait).
pub fn message_resultat_sans_principal() -> &'static str {
    "Un honoraire de résultat n'est accepté qu'en complément d'un honoraire principal (temps passé ou forfait)."
}

/// B16 — la convention du dossier doit le prévoir (mode résultat, signée).
pub fn message_resultat_sans_convention() -> &'static str {
    "Un honoraire de résultat n'est accepté que si une convention d'honoraires du dossier le prévoit en mode résultat et est signée."
}

/// Contrôle B16 sur les codes des diligences retenues (libres facturables).
/// `convention_resultat_signee` : existence d'une convention `mode = resultat` et `statut = signee`.
pub fn controler_honoraire_resultat(
    codes_retenus: &[&str],
    convention_resultat_signee: bool,
) -> Result<(), &'static str> {
    if !codes_retenus.contains(&"resultat") {
        return Ok(());
    }
    let a_principal = codes_retenus.contains(&"temps_passe") || codes_retenus.contains(&"forfait");
    if !a_principal {
        return Err(message_resultat_sans_principal());
    }
    if !convention_resultat_signee {
        return Err(message_resultat_sans_convention());
    }
    Ok(())
}

#[utoipa::path(
    post,
    path = "/diligences/preparer-facture",
    tag = "factures",
    security(("bearer_auth" = [])),
    request_body = PreparerFactureRequest,
    responses(
        (status = 200, description = "Brouillon préparé ; diligences réservées", body = PreparerFactureResponse),
        (status = 400, description = "Aucune diligence facturable, taux TVA absent, ou honoraire de résultat refusé (B16)", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Dossier introuvable", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn preparer_facture(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<PreparerFactureRequest>,
) -> Result<Json<PreparerFactureResponse>, ApiError> {
    use crate::identite_cabinet::IdentiteCabinet;
    use crate::mentions_facture::client_du_dossier;
    use crate::routes::factures::LigneFacture;

    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    exiger_dossier_visible(&state.pool, claims.cabinet_id, claims.sub, body.dossier_id).await?;

    let taux_tva_bp = IdentiteCabinet::lire(&state.pool, claims.cabinet_id)
        .await?
        .taux_facture_bp()?;

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    // Identifiant déjà pris hors de ce dossier : ni ses montants ne sont rendus, ni des lignes ajoutées.
    let prise = sqlx::query_as::<_, (Uuid, Uuid)>(
        "SELECT cabinet_id, dossier_id FROM factures WHERE id = $1",
    )
    .bind(body.id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture facture"))?;
    if prise.is_some_and(|facture| facture != (claims.cabinet_id, body.dossier_id)) {
        return Err(ApiError::not_found("Facture introuvable"));
    }

    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        let f = crate::routes::factures::charger(&state, claims.cabinet_id, body.id).await?;
        let reservees = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*)::bigint FROM diligences WHERE brouillon_id = $1 AND cabinet_id = $2",
        )
        .bind(body.id)
        .bind(claims.cabinet_id)
        .fetch_one(&state.pool)
        .await
        .map_err(|_| ApiError::internal("comptage"))?;
        return Ok(Json(PreparerFactureResponse {
            facture_id: body.id,
            diligences_reservees: reservees,
            non_facturables_ecartees: 0,
            montant_ht_centimes: f.montant_ht_centimes,
            montant_tva_centimes: f.montant_tva_centimes,
            montant_ttc_centimes: f.montant_ttc_centimes,
        }));
    }

    type RowDil = (
        Uuid,
        String,
        String,
        String,
        i64,
        i64,
        i64,
        bool,
        String,
        String,
        String,
    );
    let rows: Vec<RowDil> = if let Some(ids) = body.diligence_ids.as_ref() {
        if ids.is_empty() {
            return Err(ApiError::bad_request("Sélection vide"));
        }
        sqlx::query_as(
            r#"
            SELECT d.id, t.code, t.libelle, t.categorie, d.quantite_milli, d.prix_unitaire_centimes,
                   d.montant_ht_centimes, d.facturable, d.etat,
                   COALESCE(NULLIF(trim(concat_ws(' ', u.prenom, u.nom)), ''), u.email) AS intervenant,
                   t.unite
            FROM diligences d
            JOIN types_diligence t ON t.id = d.type_id
            JOIN utilisateurs u ON u.id = d.intervenant_id
            WHERE d.cabinet_id = $1 AND d.dossier_id = $2 AND d.id = ANY($3)
            FOR UPDATE OF d
            "#,
        )
        .bind(claims.cabinet_id)
        .bind(body.dossier_id)
        .bind(ids)
        .fetch_all(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("lecture diligences"))?
    } else {
        sqlx::query_as(
            r#"
            SELECT d.id, t.code, t.libelle, t.categorie, d.quantite_milli, d.prix_unitaire_centimes,
                   d.montant_ht_centimes, d.facturable, d.etat,
                   COALESCE(NULLIF(trim(concat_ws(' ', u.prenom, u.nom)), ''), u.email) AS intervenant,
                   t.unite
            FROM diligences d
            JOIN types_diligence t ON t.id = d.type_id
            JOIN utilisateurs u ON u.id = d.intervenant_id
            WHERE d.cabinet_id = $1 AND d.dossier_id = $2 AND d.etat = 'libre' AND d.facturable
            FOR UPDATE OF d
            "#,
        )
        .bind(claims.cabinet_id)
        .bind(body.dossier_id)
        .fetch_all(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("lecture diligences"))?
    };

    let mut non_facturables = 0_i64;
    let mut a_reserver: Vec<Uuid> = Vec::new();
    let mut codes_retenus: Vec<&str> = Vec::new();
    // Accumulators: (cle → (nature, libelle builder state, montant))
    let mut groupes_temps: std::collections::BTreeMap<(String, i64), (i64, i64, String)> =
        std::collections::BTreeMap::new();
    struct GroupeType<'a> {
        categorie: &'a str,
        libelle: &'a str,
        unite: &'a str,
        quantite: i64,
        montant: i64,
    }
    let mut groupes_autres: std::collections::BTreeMap<(String, i64), GroupeType> =
        std::collections::BTreeMap::new();

    for row in &rows {
        let (
            id,
            code,
            libelle_type,
            categorie,
            quantite,
            prix,
            montant,
            facturable,
            etat,
            intervenant,
            unite,
        ) = row;
        if etat != "libre" {
            return Err(ApiError::conflict(
                "Une diligence sélectionnée n'est plus libre.",
            ));
        }
        if !*facturable {
            non_facturables += 1;
            continue;
        }
        a_reserver.push(*id);
        codes_retenus.push(code.as_str());
        if code == "temps_passe" {
            let minutes = quantite / 1_000;
            let cle = (intervenant.clone(), *prix);
            let g = groupes_temps
                .entry(cle)
                .or_insert((0, 0, intervenant.clone()));
            g.0 += minutes;
            g.1 += montant;
        } else {
            let cle = (code.clone(), *prix);
            let g = groupes_autres.entry(cle).or_insert(GroupeType {
                categorie,
                libelle: libelle_type,
                unite,
                quantite: 0,
                montant: 0,
            });
            g.quantite += quantite;
            g.montant += montant;
        }
    }

    if a_reserver.is_empty() {
        return Err(ApiError::bad_request(
            "Aucune diligence libre et facturable à facturer.",
        ));
    }

    // B16 — honoraire de résultat : complément d'un principal + convention mode résultat signée.
    if codes_retenus.contains(&"resultat") {
        let convention_resultat_signee = sqlx::query_scalar::<_, bool>(
            r#"
            SELECT EXISTS(
                SELECT 1 FROM conventions_honoraires
                WHERE cabinet_id = $1 AND dossier_id = $2
                  AND mode = 'resultat' AND statut = 'signee'
            )
            "#,
        )
        .bind(claims.cabinet_id)
        .bind(body.dossier_id)
        .fetch_one(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("lecture convention"))?;
        if let Err(message) =
            controler_honoraire_resultat(&codes_retenus, convention_resultat_signee)
        {
            return Err(ApiError::bad_request(message));
        }
    }

    fn euros(centimes: i64) -> String {
        let n = (centimes.abs() as f64) / 100.0;
        format!("{n:.2}").replace('.', ",") + "\u{00a0}€"
    }
    fn duree(minutes: i64) -> String {
        format!("{} h {:02}", minutes / 60, minutes % 60)
    }
    fn q_aff(milli: i64) -> String {
        if milli % 1_000 == 0 {
            (milli / 1_000).to_string()
        } else {
            format!("{}", milli as f64 / 1000.0).replace('.', ",")
        }
    }

    /// Même accord que `uniteFacturee` du poste, qui montre la ligne avant la facture.
    fn unite_facturee(unite: &str, milli: i64) -> &'static str {
        let pluriel = milli.abs() >= 2_000;
        match (unite, pluriel) {
            ("km", _) => "km",
            ("page", false) => "page",
            ("page", true) => "pages",
            ("envoi", false) => "envoi",
            ("envoi", true) => "envois",
            ("acte", false) => "acte",
            ("acte", true) => "actes",
            ("heure", false) => "heure",
            ("heure", true) => "heures",
            (_, false) => "unité",
            (_, true) => "unités",
        }
    }

    let mut lignes: Vec<LigneFacture> = Vec::new();
    for ((_, prix), (minutes, montant, nom)) in &groupes_temps {
        let me = if nom.starts_with("Me ") {
            nom.clone()
        } else {
            format!("Me {nom}")
        };
        lignes.push(LigneFacture {
            libelle: format!(
                "Temps passé, {me}, {} au taux de {}",
                duree(*minutes),
                euros(*prix)
            ),
            nature: "honoraires".into(),
            montant_ht_centimes: *montant,
        });
    }
    for ((_, prix), groupe) in &groupes_autres {
        let nature = match groupe.categorie {
            "frais" => "frais",
            "debours" => "debours",
            _ => "honoraires",
        };
        lignes.push(LigneFacture {
            libelle: format!(
                "{}, {} {} à {}",
                groupe.libelle,
                q_aff(groupe.quantite),
                unite_facturee(groupe.unite, groupe.quantite),
                euros(*prix)
            ),
            nature: nature.into(),
            montant_ht_centimes: groupe.montant,
        });
    }

    let montants = {
        // Aligné sur factures::montants, en autorisant les remises négatives.
        let mut ht = 0_i64;
        let mut taxable = 0_i64;
        for l in &lignes {
            if l.montant_ht_centimes == 0 || l.libelle.trim().is_empty() {
                return Err(ApiError::bad_request("Ligne invalide"));
            }
            ht += l.montant_ht_centimes;
            if l.nature != "debours" {
                taxable += l.montant_ht_centimes;
            }
        }
        let tva = crate::facturation::tva_centimes(taxable, taux_tva_bp);
        (ht, tva, ht + tva)
    };

    let contact_id = client_du_dossier(&mut tx, claims.cabinet_id, body.dossier_id)
        .await
        .ok();
    let type_client = if let Some(cid) = contact_id {
        sqlx::query_scalar::<_, String>(
            "SELECT type_client FROM contacts WHERE id = $1 AND cabinet_id = $2",
        )
        .bind(cid)
        .bind(claims.cabinet_id)
        .fetch_optional(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("lecture client"))?
        .unwrap_or_else(|| "professionnel".into())
    } else {
        "professionnel".into()
    };

    let releve = body.releve_detaille.unwrap_or(false);
    sqlx::query(
        r#"
        INSERT INTO factures (
            id, cabinet_id, dossier_id, type, statut, montant_ht_centimes,
            montant_tva_centimes, montant_ttc_centimes, taux_tva_bp, type_client, contact_id, objet
        ) VALUES ($1, $2, $3, 'facture', 'brouillon', $4, $5, $6, $7, $8, $9, NULL)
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
    .bind(contact_id)
    .execute(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("création brouillon"))?;

    let lignes_existantes = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*)::bigint FROM facture_lignes WHERE facture_id = $1",
    )
    .bind(body.id)
    .fetch_one(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lignes"))?;

    if lignes_existantes == 0 {
        for (rang, ligne) in lignes.iter().enumerate() {
            sqlx::query(
                "INSERT INTO facture_lignes (id, facture_id, libelle, nature, montant_ht_centimes, rang) VALUES ($1, $2, $3, $4, $5, $6)",
            )
            .bind(Uuid::now_v7())
            .bind(body.id)
            .bind(ligne.libelle.trim())
            .bind(&ligne.nature)
            .bind(ligne.montant_ht_centimes)
            .bind(i32::try_from(rang).map_err(|_| ApiError::bad_request("Trop de lignes"))?)
            .execute(
                tx.acquire()
                    .await
                    .map_err(|_| ApiError::internal("Transaction"))?,
            )
            .await
            .map_err(|_| ApiError::internal("ligne"))?;
        }
        let _ = releve; // option stockée ultérieurement (PDF à la validation)
        sqlx::query(
            r#"
            UPDATE diligences
            SET etat = 'reservee', brouillon_id = $1, revision = revision + 1, modifie_le = NOW()
            WHERE id = ANY($2) AND etat = 'libre'
            "#,
        )
        .bind(body.id)
        .bind(&a_reserver)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("réservation diligences"))?;
    }

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    Ok(Json(PreparerFactureResponse {
        facture_id: body.id,
        diligences_reservees: a_reserver.len() as i64,
        non_facturables_ecartees: non_facturables,
        montant_ht_centimes: montants.0,
        montant_tva_centimes: montants.1,
        montant_ttc_centimes: montants.2,
    }))
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct DeplacerDiligenceRequest {
    pub dossier_cible_id: Uuid,
    pub base_revision: i64,
    pub idempotence_cle: String,
}

#[utoipa::path(
    delete,
    path = "/diligences/{diligence_id}",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("diligence_id" = Uuid, Path, description = "Identifiant de la diligence")),
    responses(
        (status = 200, description = "Diligence libre supprimée"),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Diligence introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Diligence réservée ou facturée", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn supprimer_diligence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(diligence_id): axum::extract::Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    use crate::conflits::noter_historique;
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let row = sqlx::query_as::<_, (Uuid, Uuid, String, i64)>(
        "SELECT cabinet_id, dossier_id, etat, revision FROM diligences WHERE id = $1 FOR UPDATE",
    )
    .bind(diligence_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture diligence"))?
    .ok_or_else(|| ApiError::not_found("Diligence introuvable"))?;
    if row.0 != claims.cabinet_id {
        return Err(ApiError::not_found("Diligence introuvable"));
    }
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        row.1,
        "Diligence introuvable",
    )
    .await?;
    if row.2 != "libre" {
        return Err(ApiError::conflict(
            "Cette diligence n'est plus libre et ne peut pas être supprimée.",
        ));
    }
    let contexte = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: row.3,
        enregistrement_id: diligence_id,
        table_cible: "diligences",
        dossier_id: Some(row.1),
    };
    noter_historique(&mut tx, &contexte, "suppression", &diligence_id.to_string()).await?;
    sqlx::query("DELETE FROM diligences WHERE id = $1 AND etat = 'libre'")
        .bind(diligence_id)
        .execute(
            tx.acquire()
                .await
                .map_err(|_| ApiError::internal("Transaction"))?,
        )
        .await
        .map_err(|_| ApiError::internal("suppression diligence"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(StatusCode::OK)
}

#[utoipa::path(
    post,
    path = "/diligences/{diligence_id}/deplacer",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("diligence_id" = Uuid, Path, description = "Identifiant de la diligence")),
    request_body = DeplacerDiligenceRequest,
    responses(
        (status = 200, description = "Diligence déplacée ; F13 appliquée au temps passé", body = DiligenceResponse),
        (status = 400, description = "Champs invalides", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Diligence ou dossier introuvable", body = crate::error::ApiErrorBody),
        (status = 409, description = "Diligence réservée ou facturée, ou trop d'accès restreints différents pour l'un des membres communs", body = crate::error::ApiErrorBody),
        (status = 500, description = "Erreur interne", body = crate::error::ApiErrorBody),
    )
)]
pub async fn deplacer_diligence(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(diligence_id): axum::extract::Path<Uuid>,
    Json(body): Json<DeplacerDiligenceRequest>,
) -> Result<Json<DiligenceResponse>, ApiError> {
    use crate::conflits::noter_historique;
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return charger_diligence(&state, claims.cabinet_id, claims.sub, diligence_id)
            .await
            .map(Json);
    }
    // Avant la diligence : une restriction de son dossier prend les deux dans cet ordre.
    verrouiller_droits_du_cabinet(&mut tx, claims.cabinet_id).await?;
    let charge = Charge::lire(&mut tx, claims.cabinet_id, GROUPES_PAR_PERSONNE).await?;
    let courant = sqlx::query_as::<_, (Uuid, Uuid, Uuid, Uuid, i64, i64, String, i64)>(
        r#"
        SELECT cabinet_id, dossier_id, type_id, intervenant_id, quantite_milli,
               prix_unitaire_centimes, etat, revision
        FROM diligences WHERE id = $1 FOR UPDATE
        "#,
    )
    .bind(diligence_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture diligence"))?
    .ok_or_else(|| ApiError::not_found("Diligence introuvable"))?;
    if courant.0 != claims.cabinet_id {
        return Err(ApiError::not_found("Diligence introuvable"));
    }
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        courant.1,
        "Diligence introuvable",
    )
    .await?;
    exiger_dossier_visible(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        body.dossier_cible_id,
    )
    .await?;
    if courant.6 != "libre" {
        return Err(ApiError::conflict(
            "Cette diligence n'est plus libre et ne peut pas être déplacée.",
        ));
    }
    valider_base_revision(body.base_revision, courant.7)?;
    if body.dossier_cible_id == courant.1 {
        return Err(ApiError::bad_request(
            "Le dossier cible est déjà celui de la diligence.",
        ));
    }

    let code = sqlx::query_as::<_, (String,)>(
        "SELECT code FROM types_diligence WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(courant.2)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("lecture type"))?
    .ok_or_else(|| ApiError::not_found("Type de diligence introuvable"))?
    .0;

    let mut prix = courant.5;
    let mut montant = calculer_montant(&code, courant.4, prix)?;
    // F13 : temps passé → taux applicable au dossier d'arrivée (précédence à cinq niveaux).
    if code == "temps_passe" {
        if let Some(t) =
            taux_applicable_dossier(&mut tx, claims.cabinet_id, body.dossier_cible_id, courant.3)
                .await?
        {
            prix = t;
            montant = calculer_montant(&code, courant.4, prix)?;
        }
    }

    let contexte_source = ContexteChamp {
        cabinet_id: claims.cabinet_id,
        poste_id: claims.poste_id,
        auteur_id: claims.sub,
        base_revision: body.base_revision,
        enregistrement_id: diligence_id,
        table_cible: "diligences",
        dossier_id: Some(courant.1),
    };
    noter_historique(
        &mut tx,
        &contexte_source,
        "dossier_id",
        &body.dossier_cible_id.to_string(),
    )
    .await?;
    let contexte_cible = ContexteChamp {
        dossier_id: Some(body.dossier_cible_id),
        ..contexte_source
    };
    noter_historique(
        &mut tx,
        &contexte_cible,
        "dossier_id",
        &courant.1.to_string(),
    )
    .await?;
    charge.verifier(&mut tx).await?;

    let visibilite = sqlx::query_as::<_, (String,)>(
        "SELECT visibilite FROM dossiers WHERE id = $1 AND cabinet_id = $2",
    )
    .bind(body.dossier_cible_id)
    .bind(claims.cabinet_id)
    .fetch_optional(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("visibilité"))?
    .ok_or_else(|| ApiError::not_found("Dossier introuvable"))?
    .0;

    sqlx::query(
        r#"
        UPDATE diligences
        SET dossier_id = $1, prix_unitaire_centimes = $2, montant_ht_centimes = $3,
            visibilite = $4, revision = revision + 1, modifie_le = NOW()
        WHERE id = $5 AND etat = 'libre'
        "#,
    )
    .bind(body.dossier_cible_id)
    .bind(prix)
    .bind(montant)
    .bind(visibilite)
    .bind(diligence_id)
    .execute(
        tx.acquire()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?,
    )
    .await
    .map_err(|_| ApiError::internal("déplacement diligence"))?;

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    charger_diligence(&state, claims.cabinet_id, claims.sub, diligence_id)
        .await
        .map(Json)
}

#[utoipa::path(
    post,
    path = "/diligences/{diligence_id}/retirer-brouillon",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("diligence_id" = Uuid, Path, description = "Diligence réservée à libérer")),
    responses(
        (status = 200, description = "Diligence libre à nouveau", body = DiligenceResponse),
        (status = 400, description = "Diligence non réservée", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Diligence introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn retirer_du_brouillon(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(diligence_id): axum::extract::Path<Uuid>,
) -> Result<Json<DiligenceResponse>, ApiError> {
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let ligne: Option<(String, Uuid)> = sqlx::query_as(
        "SELECT etat, dossier_id FROM diligences WHERE id = $1 AND cabinet_id = $2 FOR UPDATE",
    )
    .bind(diligence_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture diligence"))?;
    let (etat, dossier_id) = ligne.ok_or_else(|| ApiError::not_found("Diligence introuvable"))?;
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        dossier_id,
        "Diligence introuvable",
    )
    .await?;
    if etat != "reservee" {
        return Err(ApiError::bad_request(
            "Seule une diligence réservée par un brouillon peut en être retirée",
        ));
    }
    sqlx::query(
        r#"
        UPDATE diligences
        SET etat = 'libre', brouillon_id = NULL, revision = revision + 1, modifie_le = NOW()
        WHERE id = $1 AND cabinet_id = $2 AND etat = 'reservee'
        "#,
    )
    .bind(diligence_id)
    .bind(claims.cabinet_id)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("retrait brouillon"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    charger_diligence(&state, claims.cabinet_id, claims.sub, diligence_id)
        .await
        .map(Json)
}

#[utoipa::path(
    delete,
    path = "/factures/{id}",
    tag = "factures",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "Brouillon de facture à supprimer")),
    responses(
        (status = 204, description = "Brouillon supprimé ; diligences libres"),
        (status = 400, description = "Facture déjà validée", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 404, description = "Facture introuvable", body = crate::error::ApiErrorBody),
    )
)]
pub async fn supprimer_brouillon_facture(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> Result<StatusCode, ApiError> {
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let row: Option<(String, Uuid)> = sqlx::query_as(
        "SELECT statut, dossier_id FROM factures WHERE id = $1 AND cabinet_id = $2 FOR UPDATE",
    )
    .bind(id)
    .bind(claims.cabinet_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture facture"))?;
    let (statut, dossier_id) = row.ok_or_else(|| ApiError::not_found("Facture introuvable"))?;
    exiger_visible_pour(
        &mut *tx,
        claims.cabinet_id,
        claims.sub,
        dossier_id,
        "Facture introuvable",
    )
    .await?;
    if statut != "brouillon" {
        return Err(ApiError::bad_request(
            "Seule une facture en brouillon peut être supprimée",
        ));
    }
    sqlx::query(
        r#"
        UPDATE diligences
        SET etat = 'libre', brouillon_id = NULL, revision = revision + 1, modifie_le = NOW()
        WHERE cabinet_id = $1 AND brouillon_id = $2 AND etat = 'reservee'
        "#,
    )
    .bind(claims.cabinet_id)
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("libération diligences"))?;
    sqlx::query("DELETE FROM facture_lignes WHERE facture_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("lignes brouillon"))?;
    sqlx::query("DELETE FROM facture_mentions WHERE facture_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("mentions brouillon"))?;
    sqlx::query("DELETE FROM facture_artefacts WHERE facture_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("artefacts brouillon"))?;
    sqlx::query("DELETE FROM factures WHERE id = $1 AND cabinet_id = $2 AND statut = 'brouillon'")
        .bind(id)
        .bind(claims.cabinet_id)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("suppression brouillon"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(StatusCode::NO_CONTENT)
}

/// Lit les cinq portées de `taux_horaires` pour un dossier et un intervenant, puis applique la précédence F0.
async fn taux_applicable_dossier(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    dossier_id: Uuid,
    intervenant_id: Uuid,
) -> Result<Option<i64>, ApiError> {
    let conn = tx
        .acquire()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    let intervenant_dossier = sqlx::query_as::<_, (i64,)>(
        r#"
        SELECT centimes_par_heure FROM taux_horaires
        WHERE cabinet_id = $1 AND dossier_id = $2 AND intervenant_id = $3
        ORDER BY cree_le DESC LIMIT 1
        "#,
    )
    .bind(cabinet_id)
    .bind(dossier_id)
    .bind(intervenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("taux intervenant-dossier"))?
    .map(|(c,)| c);

    let dossier = sqlx::query_as::<_, (i64,)>(
        r#"
        SELECT centimes_par_heure FROM taux_horaires
        WHERE cabinet_id = $1 AND dossier_id = $2
          AND intervenant_id IS NULL AND client_partie_id IS NULL
        ORDER BY cree_le DESC LIMIT 1
        "#,
    )
    .bind(cabinet_id)
    .bind(dossier_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("taux dossier"))?
    .map(|(c,)| c);

    let client = sqlx::query_as::<_, (i64,)>(
        r#"
        SELECT t.centimes_par_heure FROM taux_horaires t
        WHERE t.cabinet_id = $1
          AND t.dossier_id IS NULL AND t.intervenant_id IS NULL
          AND t.client_partie_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM parties p
            WHERE p.id = t.client_partie_id
              AND p.contact_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM dossier_intervenants i
                JOIN qualites q ON q.id = i.qualite_id AND q.code = 'client'
                WHERE i.dossier_id = $2 AND i.contact_id = p.contact_id
              )
          )
        ORDER BY t.cree_le DESC LIMIT 1
        "#,
    )
    .bind(cabinet_id)
    .bind(dossier_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("taux client"))?
    .map(|(c,)| c);

    let intervenant = sqlx::query_as::<_, (i64,)>(
        r#"
        SELECT centimes_par_heure FROM taux_horaires
        WHERE cabinet_id = $1 AND intervenant_id = $2
          AND dossier_id IS NULL AND client_partie_id IS NULL
        ORDER BY cree_le DESC LIMIT 1
        "#,
    )
    .bind(cabinet_id)
    .bind(intervenant_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("taux intervenant"))?
    .map(|(c,)| c);

    let cabinet = sqlx::query_as::<_, (i64,)>(
        r#"
        SELECT centimes_par_heure FROM taux_horaires
        WHERE cabinet_id = $1
          AND dossier_id IS NULL AND client_partie_id IS NULL AND intervenant_id IS NULL
        ORDER BY cree_le DESC LIMIT 1
        "#,
    )
    .bind(cabinet_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("taux cabinet"))?
    .map(|(c,)| c);

    Ok(resoudre_taux_horaire(&EntreeTauxHoraire {
        saisi: None,
        intervenant_dossier,
        dossier,
        client,
        intervenant,
        cabinet,
    })
    .map(|(centimes, _)| centimes))
}

#[cfg(test)]
mod tests {
    use super::{
        controler_honoraire_resultat, message_resultat_sans_convention,
        message_resultat_sans_principal,
    };

    #[test]
    fn sans_resultat_accepte() {
        assert!(controler_honoraire_resultat(&["temps_passe", "copies"], false).is_ok());
        assert!(controler_honoraire_resultat(&["forfait"], false).is_ok());
    }

    #[test]
    fn resultat_seul_refuse() {
        assert_eq!(
            controler_honoraire_resultat(&["resultat"], true),
            Err(message_resultat_sans_principal())
        );
    }

    #[test]
    fn resultat_avec_frais_seulement_refuse() {
        assert_eq!(
            controler_honoraire_resultat(&["resultat", "copies", "remise"], true),
            Err(message_resultat_sans_principal())
        );
    }

    #[test]
    fn resultat_et_temps_sans_convention_refuse() {
        assert_eq!(
            controler_honoraire_resultat(&["resultat", "temps_passe"], false),
            Err(message_resultat_sans_convention())
        );
    }

    #[test]
    fn resultat_et_forfait_avec_convention_accepte() {
        assert!(controler_honoraire_resultat(&["resultat", "forfait"], true).is_ok());
    }

    #[test]
    fn resultat_et_temps_avec_convention_accepte() {
        assert!(controler_honoraire_resultat(&["temps_passe", "resultat"], true).is_ok());
    }
}
