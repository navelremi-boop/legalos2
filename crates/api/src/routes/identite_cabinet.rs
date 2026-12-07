//! Identité du cabinet pour la facturation : dénomination, forme, SIREN, n° de TVA, adresse, IBAN, BIC, conditions
//! de paiement. C'est le vendeur du Factur-X et du PDF (docs/hypotheses-facturation.md, F14).
//!
//! Lecture par tout membre du cabinet ; écriture réservée au rôle administrateur, en ligne par l'API (jamais par la
//! file d'envoi PowerSync). Seuls la dénomination et l'indicateur « complète » descendent vers les postes : l'IBAN
//! et le BIC restent sur le serveur. Les modifications ne passent pas par `journal_modifications`, qui est
//! synchronisé vers tous les postes et y recopierait l'IBAN.

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::auth::access::AuthAccess;
use crate::conflits::{cle_idempotence, reserver_idempotence, valider_base_revision};
use crate::error::ApiError;
use crate::identite_cabinet::{compact_majuscules, libelle_champ, net, IdentiteCabinet};
use crate::routes::brouillons::double_option;
use crate::routes::collaborateurs::exiger_administrateur;
use crate::state::AppState;

/// Champ exigé encore absent.
#[derive(Debug, Serialize, ToSchema)]
pub struct ChampManquant {
    /// Nom du champ de l'API (`siren`, `iban`…).
    pub champ: String,
    /// Libellé français à afficher.
    pub libelle: String,
}

/// Identité du cabinet telle qu'enregistrée ; un champ non saisi est nul.
#[derive(Debug, Serialize, ToSchema)]
pub struct IdentiteCabinetResponse {
    pub denomination: Option<String>,
    pub forme_juridique: Option<String>,
    pub siren: Option<String>,
    pub numero_tva: Option<String>,
    pub adresse_ligne: Option<String>,
    pub code_postal: Option<String>,
    pub ville: Option<String>,
    /// Code pays à deux lettres (`FR`).
    pub pays: Option<String>,
    pub iban: Option<String>,
    pub bic: Option<String>,
    /// Délai de paiement en jours, entre 0 et 365 : l'échéance d'une facture est sa date d'émission plus ce délai.
    pub delai_paiement_jours: Option<i32>,
    /// Taux de TVA du cabinet en points de base (2 000 = 20,00 %), appliqué à chaque facture.
    pub taux_tva_bp: Option<i32>,
    /// `normal` ou `franchise` (art. 293 B du CGI, F16).
    pub regime_tva: String,
    /// Texte libre ajouté aux conditions de paiement (pénalités, escompte…).
    pub mentions_paiement: Option<String>,
    /// Vrai quand tous les champs exigés pour valider une facture sont renseignés (hors mentions de paiement).
    pub complete: bool,
    /// Champs exigés encore absents, dans l'ordre de l'écran.
    pub champs_manquants: Vec<ChampManquant>,
    pub revision: i64,
}

/// Modification partielle. Un champ absent reste tel quel ; `null` ou une chaîne vide l'efface. Les contrôles
/// (SIREN, n° de TVA, IBAN, BIC…) portent sur l'identité résultante.
#[derive(Debug, Deserialize, ToSchema)]
pub struct ModifierIdentiteCabinetRequest {
    pub base_revision: i64,
    pub idempotence_cle: String,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub denomination: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub forme_juridique: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub siren: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub numero_tva: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub adresse_ligne: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub code_postal: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub ville: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub pays: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub iban: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub bic: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<i32>)]
    pub delai_paiement_jours: Option<Option<i32>>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<i32>)]
    pub taux_tva_bp: Option<Option<i32>>,
    /// Absent : inchangé. Valeurs : `normal` ou `franchise`.
    #[serde(default)]
    pub regime_tva: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    #[schema(value_type = Option<String>)]
    pub mentions_paiement: Option<Option<String>>,
}

impl ModifierIdentiteCabinetRequest {
    fn vide(&self) -> bool {
        self.denomination.is_none()
            && self.forme_juridique.is_none()
            && self.siren.is_none()
            && self.numero_tva.is_none()
            && self.adresse_ligne.is_none()
            && self.code_postal.is_none()
            && self.ville.is_none()
            && self.pays.is_none()
            && self.iban.is_none()
            && self.bic.is_none()
            && self.delai_paiement_jours.is_none()
            && self.taux_tva_bp.is_none()
            && self.regime_tva.is_none()
            && self.mentions_paiement.is_none()
    }

    /// Identité résultante : les champs demandés remplacent les actuels, normalisés (rognés ; SIREN, TVA, pays,
    /// IBAN et BIC sans espaces et en capitales).
    fn appliquer(&self, actuelle: &IdentiteCabinet) -> IdentiteCabinet {
        let texte = |nouveau: &Option<Option<String>>, actuel: &Option<String>| match nouveau {
            Some(valeur) => valeur.as_deref().and_then(net),
            None => actuel.clone(),
        };
        let compact = |nouveau: &Option<Option<String>>, actuel: &Option<String>| match nouveau {
            Some(valeur) => valeur.as_deref().and_then(compact_majuscules),
            None => actuel.clone(),
        };
        IdentiteCabinet {
            denomination: texte(&self.denomination, &actuelle.denomination),
            forme_juridique: texte(&self.forme_juridique, &actuelle.forme_juridique),
            siren: compact(&self.siren, &actuelle.siren),
            numero_tva: compact(&self.numero_tva, &actuelle.numero_tva),
            adresse_ligne: texte(&self.adresse_ligne, &actuelle.adresse_ligne),
            code_postal: texte(&self.code_postal, &actuelle.code_postal),
            ville: texte(&self.ville, &actuelle.ville),
            pays: compact(&self.pays, &actuelle.pays),
            iban: compact(&self.iban, &actuelle.iban),
            bic: compact(&self.bic, &actuelle.bic),
            delai_paiement_jours: match self.delai_paiement_jours {
                Some(valeur) => valeur,
                None => actuelle.delai_paiement_jours,
            },
            taux_tva_bp: match self.taux_tva_bp {
                Some(valeur) => valeur,
                None => actuelle.taux_tva_bp,
            },
            regime_tva: match self
                .regime_tva
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(v) => v.to_owned(),
                None => {
                    if actuelle.regime_tva.trim().is_empty() {
                        "normal".to_owned()
                    } else {
                        actuelle.regime_tva.clone()
                    }
                }
            },
            mentions_paiement: texte(&self.mentions_paiement, &actuelle.mentions_paiement),
        }
    }
}

fn reponse(identite: IdentiteCabinet, revision: i64) -> IdentiteCabinetResponse {
    let manquants = identite.champs_manquants();
    IdentiteCabinetResponse {
        complete: manquants.is_empty(),
        champs_manquants: manquants
            .into_iter()
            .map(|champ| ChampManquant {
                champ: champ.to_owned(),
                libelle: libelle_champ(champ).to_owned(),
            })
            .collect(),
        denomination: identite.denomination,
        forme_juridique: identite.forme_juridique,
        siren: identite.siren,
        numero_tva: identite.numero_tva,
        adresse_ligne: identite.adresse_ligne,
        code_postal: identite.code_postal,
        ville: identite.ville,
        pays: identite.pays,
        iban: identite.iban,
        bic: identite.bic,
        delai_paiement_jours: identite.delai_paiement_jours,
        taux_tva_bp: identite.taux_tva_bp,
        regime_tva: if identite.regime_tva.trim().is_empty() {
            "normal".to_owned()
        } else {
            identite.regime_tva
        },
        mentions_paiement: identite.mentions_paiement,
        revision,
    }
}

async fn lire(
    pool: &sqlx::PgPool,
    cabinet_id: uuid::Uuid,
) -> Result<IdentiteCabinetResponse, ApiError> {
    let identite = IdentiteCabinet::lire(pool, cabinet_id).await?;
    let revision =
        sqlx::query_scalar::<_, i64>("SELECT revision FROM identite_cabinet WHERE cabinet_id = $1")
            .bind(cabinet_id)
            .fetch_optional(pool)
            .await
            .map_err(|_| ApiError::internal("lecture de l'identité du cabinet"))?
            .unwrap_or(1);
    Ok(reponse(identite, revision))
}

#[utoipa::path(
    get,
    path = "/cabinet/identite",
    tag = "identite",
    security(("bearer_auth" = [])),
    responses(
        (status = 200, description = "Identité du cabinet pour la facturation (vendeur des factures), lisible par tout membre du cabinet", body = IdentiteCabinetResponse),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
    )
)]
pub async fn lire_identite_cabinet(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
) -> Result<Json<IdentiteCabinetResponse>, ApiError> {
    lire(&state.pool, claims.cabinet_id).await.map(Json)
}

#[utoipa::path(
    patch,
    path = "/cabinet/identite",
    tag = "identite",
    security(("bearer_auth" = [])),
    request_body = ModifierIdentiteCabinetRequest,
    responses(
        (status = 200, description = "Identité modifiée, ou déjà dans cet état (rejeu)", body = IdentiteCabinetResponse),
        (status = 400, description = "Valeur refusée (SIREN, n° de TVA, IBAN, BIC, pays, code postal, délai, longueur), version de base, clé d'idempotence, corps vide", body = crate::error::ApiErrorBody),
        (status = 401, description = "Non authentifié", body = crate::error::ApiErrorBody),
        (status = 403, description = "Réservé aux administrateurs du cabinet", body = crate::error::ApiErrorBody),
    )
)]
pub async fn modifier_identite_cabinet(
    State(state): State<Arc<AppState>>,
    AuthAccess(claims): AuthAccess,
    Json(body): Json<ModifierIdentiteCabinetRequest>,
) -> Result<Json<IdentiteCabinetResponse>, ApiError> {
    exiger_administrateur(&state.pool, &claims).await?;
    if body.idempotence_cle.trim().is_empty() {
        return Err(ApiError::bad_request("Clé d'idempotence requise"));
    }
    if body.vide() {
        return Err(ApiError::bad_request("Aucune modification demandée"));
    }
    let mut tx = state
        .pool
        .begin()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    sqlx::query(
        "INSERT INTO identite_cabinet (cabinet_id) VALUES ($1) ON CONFLICT (cabinet_id) DO NOTHING",
    )
    .bind(claims.cabinet_id)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("identité du cabinet"))?;
    let revision_actuelle = sqlx::query_scalar::<_, i64>(
        "SELECT revision FROM identite_cabinet WHERE cabinet_id = $1 FOR UPDATE",
    )
    .bind(claims.cabinet_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|_| ApiError::internal("verrou de l'identité du cabinet"))?;
    let cle = cle_idempotence(claims.poste_id, &body.idempotence_cle);
    if !reserver_idempotence(&mut tx, &cle).await? {
        tx.commit()
            .await
            .map_err(|_| ApiError::internal("Transaction"))?;
        return lire(&state.pool, claims.cabinet_id).await.map(Json);
    }
    valider_base_revision(body.base_revision, revision_actuelle)?;
    let actuelle = IdentiteCabinet::lire(&mut *tx, claims.cabinet_id).await?;
    let finale = body.appliquer(&actuelle);
    finale.verifier()?;
    if finale != actuelle {
        sqlx::query(
            r#"
            UPDATE identite_cabinet
            SET denomination = $2, forme_juridique = $3, siren = $4, numero_tva = $5, adresse_ligne = $6,
                code_postal = $7, ville = $8, pays = $9, iban = $10, bic = $11, delai_paiement_jours = $12,
                taux_tva_bp = $13, regime_tva = $14, mentions_paiement = $15, revision = revision + 1, modifie_le = NOW()
            WHERE cabinet_id = $1
            "#,
        )
        .bind(claims.cabinet_id)
        .bind(finale.denomination.as_deref())
        .bind(finale.forme_juridique.as_deref())
        .bind(finale.siren.as_deref())
        .bind(finale.numero_tva.as_deref())
        .bind(finale.adresse_ligne.as_deref())
        .bind(finale.code_postal.as_deref())
        .bind(finale.ville.as_deref())
        .bind(finale.pays.as_deref())
        .bind(finale.iban.as_deref())
        .bind(finale.bic.as_deref())
        .bind(finale.delai_paiement_jours)
        .bind(finale.taux_tva_bp)
        .bind(&finale.regime_tva)
        .bind(finale.mentions_paiement.as_deref())
        .execute(&mut *tx)
        .await
        .map_err(|_| ApiError::internal("mise à jour de l'identité du cabinet"))?;
    }
    tx.commit()
        .await
        .map_err(|_| ApiError::internal("Transaction"))?;
    lire(&state.pool, claims.cabinet_id).await.map(Json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn requete() -> ModifierIdentiteCabinetRequest {
        ModifierIdentiteCabinetRequest {
            base_revision: 1,
            idempotence_cle: "cle".into(),
            denomination: None,
            forme_juridique: None,
            siren: None,
            numero_tva: None,
            adresse_ligne: None,
            code_postal: None,
            ville: None,
            pays: None,
            iban: None,
            bic: None,
            delai_paiement_jours: None,
            taux_tva_bp: None,
            regime_tva: None,
            mentions_paiement: None,
        }
    }

    #[test]
    fn un_corps_sans_champ_est_vide() {
        assert!(requete().vide());
        let mut r = requete();
        r.iban = Some(None);
        assert!(!r.vide());
    }

    #[test]
    fn les_valeurs_sont_normalisees_et_le_vide_efface() {
        let actuelle = IdentiteCabinet {
            ville: Some("Lyon".into()),
            ..IdentiteCabinet::default()
        };
        let mut r = requete();
        r.siren = Some(Some(" 100 000 009 ".into()));
        r.bic = Some(Some("psstfrpp".into()));
        r.denomination = Some(Some("  Cabinet Exemple ".into()));
        r.ville = Some(Some("   ".into()));
        r.delai_paiement_jours = Some(Some(30));
        let finale = r.appliquer(&actuelle);
        assert_eq!(finale.siren.as_deref(), Some("100000009"));
        assert_eq!(finale.bic.as_deref(), Some("PSSTFRPP"));
        assert_eq!(finale.denomination.as_deref(), Some("Cabinet Exemple"));
        assert_eq!(finale.ville, None, "une chaîne vide efface le champ");
        assert_eq!(finale.delai_paiement_jours, Some(30));
        let mut r = requete();
        r.delai_paiement_jours = Some(None);
        assert_eq!(r.appliquer(&finale).delai_paiement_jours, None);
        assert_eq!(
            requete().appliquer(&finale),
            finale,
            "un champ absent reste tel quel"
        );
    }
}
