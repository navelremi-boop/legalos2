//! Référentiel DILA : synchronisation, recherche, reprise des instances, réglages.

use std::collections::HashSet;
use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use time::Date;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::auth::access::AuthAccess;
use crate::dila::{
    self, designation_proposee, fiche_dans_departements, normaliser_nom_rapprochement,
    FicheReferentiel, TYPES_ADMIN_DEFAUT, TYPES_JURIDICTION_PIVOT,
};
use crate::droits::dossier_ouvert;
use crate::error::ApiError;
use crate::routes::collaborateurs::exiger_administrateur;
use crate::state::AppState;

#[derive(Debug, Deserialize, ToSchema)]
pub struct PrefsReferentielBody {
    pub types_administration: Option<Vec<String>>,
    pub departements: Option<Vec<String>>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct PrefsReferentielResponse {
    pub types_administration: Vec<String>,
    pub departements: Vec<String>,
    pub revision: i64,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SyncReferentielResponse {
    pub crees: u32,
    pub mis_a_jour: u32,
    pub retires: u32,
}

#[derive(Debug, Deserialize)]
pub struct RechercheOrganismesQuery {
    pub q: Option<String>,
    #[serde(rename = "type")]
    pub type_organisme: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct RetenirOrganismeRequest {
    pub id: Uuid,
    pub idempotence_cle: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct OrganismeContactResponse {
    pub id: Uuid,
    pub referentiel_id: String,
    pub nom: String,
    pub nature_annuaire: String,
    pub organisme_genre: String,
    pub organisme_type: String,
    pub revision: i64,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct RepriseInstancesResponse {
    pub traitees: u32,
    pub rapprochees: u32,
    pub a_rapprocher: u32,
    pub ignorees: u32,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct InstanceARapprocher {
    pub instance_id: Uuid,
    pub dossier_id: Uuid,
    pub texte_origine_juridiction: Option<String>,
    pub numero_rg: Option<String>,
}

async fn lire_ou_creer_prefs(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
) -> Result<(Vec<String>, Vec<String>, i64), ApiError> {
    let row = sqlx::query(
        "SELECT types_administration, departements, revision FROM cabinet_referentiel_prefs WHERE cabinet_id = $1",
    )
    .bind(cabinet_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ApiError::internal("lecture prefs référentiel"))?;
    if let Some(row) = row {
        let types: Vec<String> = row
            .try_get("types_administration")
            .map_err(|_| ApiError::internal("prefs"))?;
        let deps: Vec<String> = row
            .try_get("departements")
            .map_err(|_| ApiError::internal("prefs"))?;
        let revision: i64 = row
            .try_get("revision")
            .map_err(|_| ApiError::internal("prefs"))?;
        return Ok((types, deps, revision));
    }
    let types: Vec<String> = TYPES_ADMIN_DEFAUT
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    sqlx::query(
        r#"
        INSERT INTO cabinet_referentiel_prefs (cabinet_id, types_administration, departements, revision)
        VALUES ($1, $2, ARRAY[]::TEXT[], 1)
        ON CONFLICT (cabinet_id) DO NOTHING
        "#,
    )
    .bind(cabinet_id)
    .bind(&types)
    .execute(pool)
    .await
    .map_err(|_| ApiError::internal("création prefs référentiel"))?;
    Ok((types, Vec::new(), 1))
}

#[utoipa::path(
    get,
    path = "/cabinet/referentiel/prefs",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Préférences du référentiel", body = PrefsReferentielResponse),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
    )
)]
pub async fn lire_prefs(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
) -> Result<Json<PrefsReferentielResponse>, ApiError> {
    let (types, deps, revision) = lire_ou_creer_prefs(&state.pool, claims.cabinet_id).await?;
    Ok(Json(PrefsReferentielResponse {
        types_administration: types,
        departements: deps,
        revision,
    }))
}

#[utoipa::path(
    patch,
    path = "/cabinet/referentiel/prefs",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    request_body = PrefsReferentielBody,
    responses(
        (status = 200, description = "Préférences enregistrées", body = PrefsReferentielResponse),
        (status = 403, description = "Réservé aux administrateurs", body = crate::error::ApiErrorBody),
    )
)]
pub async fn modifier_prefs(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<PrefsReferentielBody>,
) -> Result<Json<PrefsReferentielResponse>, ApiError> {
    exiger_administrateur(&state.pool, &claims).await?;
    let (types_actuels, deps_actuels, _) =
        lire_ou_creer_prefs(&state.pool, claims.cabinet_id).await?;
    let types = body.types_administration.unwrap_or(types_actuels);
    let deps = body.departements.unwrap_or(deps_actuels);
    let row = sqlx::query(
        r#"
        UPDATE cabinet_referentiel_prefs
        SET types_administration = $2, departements = $3, revision = revision + 1, maj_le = NOW()
        WHERE cabinet_id = $1
        RETURNING revision
        "#,
    )
    .bind(claims.cabinet_id)
    .bind(&types)
    .bind(&deps)
    .fetch_one(&state.pool)
    .await
    .map_err(|_| ApiError::internal("écriture prefs"))?;
    let revision: i64 = row
        .try_get("revision")
        .map_err(|_| ApiError::internal("prefs"))?;
    Ok(Json(PrefsReferentielResponse {
        types_administration: types,
        departements: deps,
        revision,
    }))
}

async fn collecter_fiches_sync(
    types_admin: &[String],
    departements: &[String],
) -> Result<Vec<FicheReferentiel>, ApiError> {
    let mut fiches = Vec::new();
    let mut vus = HashSet::new();
    for pivot in TYPES_JURIDICTION_PIVOT {
        for fiche in dila::interroger_type(pivot).await? {
            if vus.insert(fiche.referentiel_id.clone()) {
                fiches.push(fiche);
            }
        }
    }
    for fiche in dila::interroger_juridictions_par_nom().await? {
        if vus.insert(fiche.referentiel_id.clone()) {
            fiches.push(fiche);
        }
    }
    for pivot in types_admin {
        for fiche in dila::interroger_type(pivot).await? {
            if !fiche_dans_departements(&fiche, departements) {
                continue;
            }
            if vus.insert(fiche.referentiel_id.clone()) {
                fiches.push(fiche);
            }
        }
    }
    Ok(fiches)
}

async fn upsert_fiche(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
    fiche: &FicheReferentiel,
    aujourd_hui: Date,
) -> Result<&'static str, ApiError> {
    let existant = sqlx::query(
        r#"
        SELECT id, nom, revision FROM contacts
        WHERE cabinet_id = $1 AND referentiel_id = $2
        "#,
    )
    .bind(cabinet_id)
    .bind(&fiche.referentiel_id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("lecture organisme"))?;

    let codes_json = serde_json::to_value(&fiche.codes_insee_ressort)
        .map_err(|_| ApiError::internal("codes ressort"))?;
    let designation = if fiche.genre == "administration" {
        Some(designation_proposee(
            &fiche.organisme_type,
            &fiche.nom,
            fiche.adresse_normalisee.as_deref(),
        ))
    } else {
        None
    };

    if let Some(row) = existant {
        let id: Uuid = row.try_get("id").map_err(|_| ApiError::internal("id"))?;
        let ancien_nom: String = row.try_get("nom").map_err(|_| ApiError::internal("nom"))?;
        if ancien_nom != fiche.nom {
            sqlx::query(
                r#"
                INSERT INTO contact_noms_historiques (id, cabinet_id, contact_id, ancien_nom, jusqu_au)
                VALUES ($1, $2, $3, $4, $5)
                "#,
            )
            .bind(Uuid::new_v4())
            .bind(cabinet_id)
            .bind(id)
            .bind(&ancien_nom)
            .bind(aujourd_hui)
            .execute(&mut **tx)
            .await
            .map_err(|_| ApiError::internal("historique nom"))?;
        }
        sqlx::query(
            r#"
            UPDATE contacts SET
                nom = $3,
                nom_brut = $3,
                adresse_brute = $4,
                adresse_normalisee = $5,
                horaires_bruts = $6,
                horaires_phrase = $7,
                telephone_public = $8,
                email_public = $9,
                site_public = $10,
                code_insee_siege = $11,
                codes_insee_ressort = $12,
                statut_referentiel = 'actif',
                designation_proposee = COALESCE(designation_proposee, $13),
                revision = revision + 1
            WHERE id = $1 AND cabinet_id = $2
            "#,
        )
        .bind(id)
        .bind(cabinet_id)
        .bind(&fiche.nom)
        .bind(fiche.adresse_brute.as_deref())
        .bind(fiche.adresse_normalisee.as_deref())
        .bind(fiche.horaires_bruts.as_deref())
        .bind(fiche.horaires_phrase.as_deref())
        .bind(fiche.telephone_public.as_deref())
        .bind(fiche.email_public.as_deref())
        .bind(fiche.site_public.as_deref())
        .bind(fiche.code_insee_siege.as_deref())
        .bind(&codes_json)
        .bind(designation.as_deref())
        .execute(&mut **tx)
        .await
        .map_err(|_| ApiError::internal("maj organisme"))?;
        return Ok("maj");
    }

    let id = Uuid::new_v4();
    sqlx::query(
        r#"
        INSERT INTO contacts (
            id, cabinet_id, nature, nature_annuaire, nom, type_client,
            organisme_genre, organisme_type, referentiel_id,
            nom_brut, adresse_brute, adresse_normalisee,
            horaires_bruts, horaires_phrase, telephone_public, email_public, site_public,
            code_insee_siege, codes_insee_ressort, statut_referentiel,
            designation_proposee, designation_etat, revision
        ) VALUES (
            $1, $2, 'morale', 'organisme', $3, 'professionnel',
            $4, $5, $6,
            $3, $7, $8,
            $9, $10, $11, $12, $13,
            $14, $15, 'actif',
            $16, CASE WHEN $16 IS NULL THEN NULL ELSE 'proposee' END, 1
        )
        "#,
    )
    .bind(id)
    .bind(cabinet_id)
    .bind(&fiche.nom)
    .bind(&fiche.genre)
    .bind(&fiche.organisme_type)
    .bind(&fiche.referentiel_id)
    .bind(fiche.adresse_brute.as_deref())
    .bind(fiche.adresse_normalisee.as_deref())
    .bind(fiche.horaires_bruts.as_deref())
    .bind(fiche.horaires_phrase.as_deref())
    .bind(fiche.telephone_public.as_deref())
    .bind(fiche.email_public.as_deref())
    .bind(fiche.site_public.as_deref())
    .bind(fiche.code_insee_siege.as_deref())
    .bind(&codes_json)
    .bind(designation.as_deref())
    .execute(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("création organisme"))?;
    Ok("cree")
}

async fn poser_cours_appel(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cabinet_id: Uuid,
) -> Result<(), ApiError> {
    let cours = sqlx::query(
        r#"
        SELECT id, codes_insee_ressort
        FROM contacts
        WHERE cabinet_id = $1 AND nature_annuaire = 'organisme'
          AND organisme_type = 'cour_appel' AND statut_referentiel = 'actif'
        "#,
    )
    .bind(cabinet_id)
    .fetch_all(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("cours d'appel"))?;

    let juridictions = sqlx::query(
        r#"
        SELECT id, code_insee_siege
        FROM contacts
        WHERE cabinet_id = $1 AND nature_annuaire = 'organisme'
          AND organisme_genre = 'juridiction' AND organisme_type <> 'cour_appel'
          AND code_insee_siege IS NOT NULL
        "#,
    )
    .bind(cabinet_id)
    .fetch_all(&mut **tx)
    .await
    .map_err(|_| ApiError::internal("juridictions"))?;

    for jur in juridictions {
        let jur_id: Uuid = jur.try_get("id").map_err(|_| ApiError::internal("id"))?;
        let code: String = jur
            .try_get("code_insee_siege")
            .map_err(|_| ApiError::internal("code"))?;
        let mut match_ids = Vec::new();
        for ca in &cours {
            let ca_id: Uuid = ca.try_get("id").map_err(|_| ApiError::internal("ca"))?;
            let codes: serde_json::Value = ca
                .try_get("codes_insee_ressort")
                .unwrap_or(serde_json::json!([]));
            let liste = codes.as_array().cloned().unwrap_or_default();
            if liste.iter().any(|c| c.as_str() == Some(code.as_str())) {
                match_ids.push(ca_id);
            }
        }
        let cible = if match_ids.len() == 1 {
            Some(match_ids[0])
        } else {
            None
        };
        sqlx::query(
            "UPDATE contacts SET cour_appel_ressort_id = $2, revision = revision + 1 WHERE id = $1",
        )
        .bind(jur_id)
        .bind(cible)
        .execute(&mut **tx)
        .await
        .map_err(|_| ApiError::internal("cour d'appel ressort"))?;
    }
    Ok(())
}

#[utoipa::path(
    post,
    path = "/cabinet/referentiel/synchroniser",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Synchronisation effectuée", body = SyncReferentielResponse),
        (status = 503, description = "Référentiel indisponible", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs", body = crate::error::ApiErrorBody),
    )
)]
pub async fn synchroniser(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
) -> Result<Json<SyncReferentielResponse>, ApiError> {
    exiger_administrateur(&state.pool, &claims).await?;
    Ok(Json(
        synchroniser_cabinet(&state.pool, claims.cabinet_id).await?,
    ))
}

/// Synchronise le référentiel d'un cabinet (appel route ou balayage mensuel).
pub async fn synchroniser_cabinet(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
) -> Result<SyncReferentielResponse, ApiError> {
    let (types_admin, departements, _) = lire_ou_creer_prefs(pool, cabinet_id).await?;
    let fiches = collecter_fiches_sync(&types_admin, &departements).await?;
    let ids_ref: HashSet<String> = fiches.iter().map(|f| f.referentiel_id.clone()).collect();

    let mut tx = pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let aujourd_hui = time::OffsetDateTime::now_utc().date();
    let mut crees = 0u32;
    let mut mis_a_jour = 0u32;
    for fiche in &fiches {
        match upsert_fiche(&mut tx, cabinet_id, fiche, aujourd_hui).await? {
            "cree" => crees += 1,
            _ => mis_a_jour += 1,
        }
    }

    let existants = sqlx::query(
        r#"
        SELECT id, referentiel_id FROM contacts
        WHERE cabinet_id = $1 AND referentiel_id IS NOT NULL AND statut_referentiel IS DISTINCT FROM 'retire'
        "#,
    )
    .bind(cabinet_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("liste organismes"))?;

    let mut retires = 0u32;
    for row in existants {
        let ref_id: String = row
            .try_get("referentiel_id")
            .map_err(|_| ApiError::internal("ref"))?;
        if !ids_ref.contains(&ref_id) {
            let id: Uuid = row.try_get("id").map_err(|_| ApiError::internal("id"))?;
            sqlx::query(
                "UPDATE contacts SET statut_referentiel = 'retire', revision = revision + 1 WHERE id = $1",
            )
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::internal("retrait référentiel"))?;
            retires += 1;
        }
    }

    poser_cours_appel(&mut tx, cabinet_id).await?;
    sqlx::query("UPDATE cabinet_referentiel_prefs SET maj_le = NOW() WHERE cabinet_id = $1")
        .bind(cabinet_id)
        .execute(&mut *tx)
        .await
        .ok();
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(SyncReferentielResponse {
        crees,
        mis_a_jour,
        retires,
    })
}

#[utoipa::path(
    get,
    path = "/referentiel/organismes",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Résultats de recherche", body = Vec<FicheReferentiel>),
        (status = 503, description = "Référentiel indisponible", body = crate::error::ApiErrorBody),
    )
)]
pub async fn rechercher_organismes(
    State(_state): State<Arc<AppState>>,
    AuthAccess(_claims): AuthAccess,
    Query(q): Query<RechercheOrganismesQuery>,
) -> Result<Json<Vec<FicheReferentiel>>, ApiError> {
    let terme = q.q.as_deref().unwrap_or("").trim();
    if terme.is_empty() {
        return Err(ApiError::bad_request("Terme de recherche requis"));
    }
    let mut fiches = dila::interroger_recherche(terme).await?;
    if let Some(t) = q.type_organisme.as_deref() {
        fiches.retain(|f| f.organisme_type == t || f.genre == t);
    }
    Ok(Json(fiches))
}

#[utoipa::path(
    post,
    path = "/referentiel/organismes/{referentiel_id}/retenir",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    request_body = RetenirOrganismeRequest,
    responses(
        (status = 200, description = "Fiche créée ou déjà présente", body = OrganismeContactResponse),
    )
)]
pub async fn retenir_organisme(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(referentiel_id): Path<String>,
    Json(body): Json<RetenirOrganismeRequest>,
) -> Result<Json<OrganismeContactResponse>, ApiError> {
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    let fiche = dila::interroger_par_id(&referentiel_id).await?;

    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    let aujourd_hui = time::OffsetDateTime::now_utc().date();
    upsert_fiche(&mut tx, claims.cabinet_id, &fiche, aujourd_hui).await?;
    // Forcer l'id demandé si création fraîche et pas encore de ligne avec cet id.
    let row = sqlx::query(
        r#"
        SELECT id, referentiel_id, nom, nature_annuaire, organisme_genre, organisme_type, revision
        FROM contacts
        WHERE cabinet_id = $1 AND referentiel_id = $2
        "#,
    )
    .bind(claims.cabinet_id)
    .bind(&referentiel_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("lecture organisme retenu"))?;
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    Ok(Json(OrganismeContactResponse {
        id: row.try_get("id").map_err(|_| ApiError::internal("id"))?,
        referentiel_id: row
            .try_get("referentiel_id")
            .map_err(|_| ApiError::internal("ref"))?,
        nom: row.try_get("nom").map_err(|_| ApiError::internal("nom"))?,
        nature_annuaire: row
            .try_get("nature_annuaire")
            .map_err(|_| ApiError::internal("nature"))?,
        organisme_genre: row
            .try_get("organisme_genre")
            .map_err(|_| ApiError::internal("genre"))?,
        organisme_type: row
            .try_get("organisme_type")
            .map_err(|_| ApiError::internal("type"))?,
        revision: row
            .try_get("revision")
            .map_err(|_| ApiError::internal("revision"))?,
    }))
}

#[utoipa::path(
    post,
    path = "/cabinet/referentiel/reprise-instances",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Reprise idempotente", body = RepriseInstancesResponse),
        (status = 403, description = "Réservé aux administrateurs", body = crate::error::ApiErrorBody),
    )
)]
pub async fn reprise_instances(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
) -> Result<Json<RepriseInstancesResponse>, ApiError> {
    exiger_administrateur(&state.pool, &claims).await?;
    Ok(Json(
        reprise_instances_cabinet(&state.pool, claims.cabinet_id).await?,
    ))
}

/// Reprise idempotente des colonnes juridiction/RG vers `dossier_instances`.
pub async fn reprise_instances_cabinet(
    pool: &sqlx::PgPool,
    cabinet_id: Uuid,
) -> Result<RepriseInstancesResponse, ApiError> {
    let dossiers = sqlx::query(
        r#"
        SELECT d.id, d.juridiction, d.numero_rg, d.visibilite, d.restreint, d.groupe_acces
        FROM dossiers d
        WHERE d.cabinet_id = $1
          AND (NULLIF(trim(d.juridiction), '') IS NOT NULL OR NULLIF(trim(d.numero_rg), '') IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM dossier_instances i WHERE i.dossier_id = d.id)
        "#,
    )
    .bind(cabinet_id)
    .fetch_all(pool)
    .await
    .map_err(|_| ApiError::internal("dossiers reprise"))?;

    let organismes = sqlx::query(
        r#"
        SELECT id, nom FROM contacts
        WHERE cabinet_id = $1 AND nature_annuaire = 'organisme' AND organisme_genre = 'juridiction'
        "#,
    )
    .bind(cabinet_id)
    .fetch_all(pool)
    .await
    .map_err(|_| ApiError::internal("juridictions"))?;

    let index: Vec<(Uuid, String)> = organismes
        .into_iter()
        .filter_map(|r| {
            let id: Uuid = r.try_get("id").ok()?;
            let nom: String = r.try_get("nom").ok()?;
            Some((id, normaliser_nom_rapprochement(&nom)))
        })
        .collect();

    let mut traitees = 0u32;
    let mut rapprochees = 0u32;
    let mut a_rapprocher = 0u32;
    let ignorees = 0u32;

    let mut tx = pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;

    for d in dossiers {
        let dossier_id: Uuid = d.try_get("id").map_err(|_| ApiError::internal("id"))?;
        let juridiction: String = d
            .try_get::<Option<String>, _>("juridiction")
            .ok()
            .flatten()
            .unwrap_or_default();
        let numero_rg: Option<String> = d.try_get("numero_rg").ok();
        let visibilite: String = d
            .try_get("visibilite")
            .unwrap_or_else(|_| "public".to_string());
        let restreint: bool = d.try_get("restreint").unwrap_or(false);
        let cible = {
            let n = normaliser_nom_rapprochement(&juridiction);
            if n.is_empty() {
                None
            } else {
                let mut hits: Vec<Uuid> = index
                    .iter()
                    .filter(|(_, nom)| *nom == n)
                    .map(|(id, _)| *id)
                    .collect();
                hits.sort();
                hits.dedup();
                if hits.len() == 1 {
                    Some(hits[0])
                } else {
                    None
                }
            }
        };
        let a_rapp = cible.is_none() && !juridiction.trim().is_empty();
        sqlx::query(
            r#"
            INSERT INTO dossier_instances (
                id, cabinet_id, dossier_id, ordre, degre,
                juridiction_contact_id, numero_rg, a_rapprocher, texte_origine_juridiction,
                visibilite, restreint, revision
            ) VALUES (
                $1, $2, $3, 1, 'premiere_instance',
                $4, $5, $6, $7,
                $8, $9, 1
            )
            ON CONFLICT (dossier_id, ordre) DO NOTHING
            "#,
        )
        .bind(Uuid::new_v4())
        .bind(cabinet_id)
        .bind(dossier_id)
        .bind(cible)
        .bind(numero_rg)
        .bind(a_rapp)
        .bind(if a_rapp {
            Some(juridiction.as_str())
        } else {
            None
        })
        .bind(&visibilite)
        .bind(restreint)
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("création instance reprise"))?;
        traitees += 1;
        if a_rapp {
            a_rapprocher += 1;
        } else if cible.is_some() {
            rapprochees += 1;
        }
    }

    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    Ok(RepriseInstancesResponse {
        traitees,
        rapprochees,
        a_rapprocher,
        ignorees,
    })
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct ValiderDesignationRequest {
    pub base_revision: i64,
    /// Texte retenu ; si absent, conserve `designation_proposee`.
    pub designation: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct DesignationResponse {
    pub id: Uuid,
    pub designation_proposee: Option<String>,
    pub designation_etat: Option<String>,
    pub designation_auteur_id: Option<Uuid>,
    pub revision: i64,
}

#[utoipa::path(
    post,
    path = "/contacts/{contact_id}/designation",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    request_body = ValiderDesignationRequest,
    responses(
        (status = 200, description = "Désignation validée", body = DesignationResponse),
        (status = 400, description = "Pas une administration", body = crate::error::ApiErrorBody),
    )
)]
pub async fn valider_designation(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Path(contact_id): Path<Uuid>,
    Json(body): Json<ValiderDesignationRequest>,
) -> Result<Json<DesignationResponse>, ApiError> {
    if body.base_revision < 1 {
        return Err(ApiError::bad_request("Révision de base invalide"));
    }
    let row = sqlx::query(
        r#"
        SELECT revision, organisme_genre, designation_proposee, nature_annuaire
        FROM contacts WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(contact_id)
    .bind(claims.cabinet_id)
    .fetch_optional(&state.pool)
    .await
    .map_err(|_| ApiError::internal("lecture contact"))?
    .ok_or_else(|| ApiError::not_found("Contact introuvable"))?;
    let nature: String = row
        .try_get("nature_annuaire")
        .map_err(|_| ApiError::internal("nature"))?;
    let genre: Option<String> = row.try_get("organisme_genre").ok();
    if nature != "organisme" || genre.as_deref() != Some("administration") {
        return Err(ApiError::bad_request(
            "Seule une administration porte une désignation à valider",
        ));
    }
    let revision: i64 = row
        .try_get("revision")
        .map_err(|_| ApiError::internal("revision"))?;
    if revision != body.base_revision {
        return Err(ApiError::conflict("La fiche a été modifiée ailleurs"));
    }
    let proposee: Option<String> = row.try_get("designation_proposee").ok();
    let texte = body
        .designation
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or(proposee)
        .ok_or_else(|| ApiError::bad_request("Désignation vide"))?;
    let updated = sqlx::query(
        r#"
        UPDATE contacts SET
            designation_proposee = $3,
            designation_etat = 'validee',
            designation_auteur_id = $4,
            designation_le = NOW(),
            revision = revision + 1
        WHERE id = $1 AND cabinet_id = $2
        RETURNING designation_proposee, designation_etat, designation_auteur_id, revision
        "#,
    )
    .bind(contact_id)
    .bind(claims.cabinet_id)
    .bind(&texte)
    .bind(claims.sub)
    .fetch_one(&state.pool)
    .await
    .map_err(|_| ApiError::internal("validation désignation"))?;
    Ok(Json(DesignationResponse {
        id: contact_id,
        designation_proposee: updated.try_get("designation_proposee").ok(),
        designation_etat: updated.try_get("designation_etat").ok(),
        designation_auteur_id: updated.try_get("designation_auteur_id").ok(),
        revision: updated
            .try_get("revision")
            .map_err(|_| ApiError::internal("revision"))?,
    }))
}

#[utoipa::path(
    get,
    path = "/cabinet/referentiel/a-rapprocher",
    tag = "referentiel",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Instances à rapprocher", body = Vec<InstanceARapprocher>),
    )
)]
pub async fn lister_a_rapprocher(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
) -> Result<Json<Vec<InstanceARapprocher>>, ApiError> {
    let rows = sqlx::query(concat!(
        r#"
        SELECT id, dossier_id, texte_origine_juridiction, numero_rg
        FROM dossier_instances i
        WHERE cabinet_id = $1 AND a_rapprocher = TRUE AND "#,
        dossier_ouvert!("i.dossier_id", "$1", "$2"),
        " ORDER BY cree_le"
    ))
    .bind(claims.cabinet_id)
    .bind(claims.sub)
    .fetch_all(&state.pool)
    .await
    .map_err(|_| ApiError::internal("a rapprocher"))?;
    let mut out = Vec::new();
    for r in rows {
        out.push(InstanceARapprocher {
            instance_id: r.try_get("id").map_err(|_| ApiError::internal("id"))?,
            dossier_id: r
                .try_get("dossier_id")
                .map_err(|_| ApiError::internal("dossier"))?,
            texte_origine_juridiction: r.try_get("texte_origine_juridiction").ok(),
            numero_rg: r.try_get("numero_rg").ok(),
        });
    }
    Ok(Json(out))
}
