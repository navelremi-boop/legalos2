//! File des envois à la plateforme agréée : dépôt d'une facture, e-reporting, règlement ; et relecture des dépôts sur
//! lesquels la plateforme ne s'est pas encore prononcée (cahier § 3.7).
//!
//! * L'envoi est inscrit dans la transaction qui le demande, puis tenté tout de suite ; le balayage reprend le reste.
//! * Une panne, une plateforme absente ou des identifiants à revoir reportent l'envoi, sans fin et à délai croissant.
//!   Un refus motivé est définitif : la facture est « rejetee », seule une nouvelle demande la redépose.
//! * **Sans doublon** : l'envoi repris porte la clé d'idempotence du premier essai. Entre deux instances de l'API, un
//!   bail réserve l'envoi ou la relecture. Aucun bail n'est levé au démarrage, l'autre instance pouvant y travailler :
//!   celui d'une API coupée expire en `BAIL_SECS`. `tentatives` et `lectures` écartent le refus, le report ou l'avis
//!   d'une tâche dont le bail a expiré ; un envoi abouti, lui, se note toujours.
//! * Un règlement attend que sa facture soit transmise, et passe après les règlements plus anciens de cette facture.
//!
//! Journaux : identifiants et codes techniques, jamais le motif de la plateforme.

use std::time::Duration;

use sqlx::{PgPool, Postgres, Transaction};
use tokio::task::JoinSet;
use uuid::Uuid;

use crate::error::ApiError;
use crate::plateforme::{
    AvisPlateforme, EncaissementPa, ErreurPlateforme, HttpPlateformeAgreee, PartReglement,
    PlateformeAgreee,
};
use crate::routes::factures::{depot_de, e_reporting_de, iso};

/// Durée pendant laquelle un envoi ou une relecture n'est confié à personne d'autre.
pub const BAIL_SECS: i64 = 60;
const BALAYAGE_SECS: u64 = 5;
/// Envois, et relectures, lancés ensemble : la réserve de connexions à la base (5) sert aussi les utilisateurs.
const LOT_BALAYAGE: i64 = 4;
/// La réponse à l'utilisateur n'attend pas l'envoi plus longtemps.
const ATTENTE_IMMEDIATE: Duration = Duration::from_secs(3);
const DELAI_REPRISE_MAX_SECS: i64 = 600;
const DELAI_LECTURE_MAX_SECS: i64 = 6 * 3_600;

/// 5 s, 10 s, 20 s… jusqu'à 10 minutes.
fn delai_reprise_secs(tentatives: i32) -> i64 {
    doublement(5, tentatives, DELAI_REPRISE_MAX_SECS)
}

/// 1 min, 2 min, 4 min… jusqu'à 6 heures.
fn delai_lecture_secs(lectures: i32) -> i64 {
    doublement(60, lectures, DELAI_LECTURE_MAX_SECS)
}

fn doublement(depart: i64, rang: i32, plafond: i64) -> i64 {
    (depart << rang.saturating_sub(1).clamp(0, 16)).min(plafond)
}

/// Envoi dû, libre et dont le tour est venu : même condition pour choisir et pour prendre, sinon les règlements d'une
/// facture jamais déposée occuperaient tout le lot.
macro_rules! envoi_a_prendre {
    () => {
        "f.etat = 'en_attente' AND f.prochaine_tentative_le <= NOW() \
         AND (f.reserve_jusqu_le IS NULL OR f.reserve_jusqu_le < NOW()) \
         AND (f.genre <> 'reglement' OR ( \
            EXISTS (SELECT 1 FROM file_plateforme d WHERE d.facture_id = f.facture_id \
                    AND d.genre <> 'reglement' AND d.etat = 'transmise') \
            AND NOT EXISTS (SELECT 1 FROM file_plateforme a WHERE a.facture_id = f.facture_id \
                    AND a.genre = 'reglement' AND a.etat = 'en_attente' AND a.rang < f.rang)))"
    };
}

macro_rules! lecture_a_prendre {
    () => {
        "f.prochaine_lecture_le <= NOW() \
         AND (f.reserve_jusqu_le IS NULL OR f.reserve_jusqu_le < NOW())"
    };
}

#[derive(sqlx::FromRow)]
struct Envoi {
    id: Uuid,
    facture_id: Uuid,
    genre: String,
    cle_idempotence: Option<String>,
    encaissement_id: Option<Uuid>,
    tentatives: i32,
}

enum Echec {
    Plateforme(ErreurPlateforme),
    /// Base illisible ou PDF impossible à produire.
    Interne,
}

impl From<ErreurPlateforme> for Echec {
    fn from(erreur: ErreurPlateforme) -> Self {
        Self::Plateforme(erreur)
    }
}

impl From<sqlx::Error> for Echec {
    fn from(_: sqlx::Error) -> Self {
        Self::Interne
    }
}

impl From<ApiError> for Echec {
    fn from(_: ApiError) -> Self {
        Self::Interne
    }
}

/// Inscrit le dépôt (ou l'e-reporting) d'une facture que l'appelant tient verrouillée. `None` : la clé est déjà celle
/// d'une autre facture.
pub(crate) async fn inscrire_depot(
    tx: &mut Transaction<'_, Postgres>,
    cabinet_id: Uuid,
    facture_id: Uuid,
    genre: &str,
    cle: &str,
) -> Result<Option<Uuid>, sqlx::Error> {
    let inscrit = sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO file_plateforme (id, cabinet_id, facture_id, genre, cle_idempotence) \
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (cle_idempotence) DO NOTHING RETURNING id",
    )
    .bind(Uuid::now_v7())
    .bind(cabinet_id)
    .bind(facture_id)
    .bind(genre)
    .bind(cle)
    .fetch_optional(&mut **tx)
    .await?;
    if inscrit.is_some() {
        sqlx::query(
            "UPDATE factures SET statut_pa = 'a_deposer', statut_pa_motif = NULL, statut_pa_le = NOW() \
             WHERE id = $1",
        )
        .bind(facture_id)
        .execute(&mut **tx)
        .await?;
    }
    Ok(inscrit)
}

pub(crate) async fn inscrire_reglement(
    tx: &mut Transaction<'_, Postgres>,
    cabinet_id: Uuid,
    facture_id: Uuid,
    encaissement_id: Uuid,
) -> Result<Uuid, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO file_plateforme (id, cabinet_id, facture_id, genre, encaissement_id) \
         VALUES ($1, $2, $3, 'reglement', $4) RETURNING id",
    )
    .bind(Uuid::now_v7())
    .bind(cabinet_id)
    .bind(facture_id)
    .bind(encaissement_id)
    .fetch_one(&mut **tx)
    .await
}

pub fn demarrer(pool: PgPool) {
    let file = FilePlateforme::new(pool);
    tokio::spawn(async move {
        loop {
            file.balayer().await.detach_all();
            tokio::time::sleep(Duration::from_secs(BALAYAGE_SECS)).await;
        }
    });
}

#[derive(Clone)]
pub struct FilePlateforme {
    pool: PgPool,
}

impl FilePlateforme {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Première tentative d'un envoi qui vient d'être inscrit. Au-delà de l'attente, elle se poursuit seule.
    pub(crate) async fn tenter(&self, id: Uuid) {
        let file = self.clone();
        let tache = tokio::spawn(async move { file.envoyer(id).await });
        let _ = tokio::time::timeout(ATTENTE_IMMEDIATE, tache).await;
    }

    /// Lance les envois et les relectures dus, une tâche chacun : une plateforme lente n'en retient qu'une.
    pub async fn balayer(&self) -> JoinSet<()> {
        let envois = self.dus(concat!(
            "SELECT f.id FROM file_plateforme f WHERE ",
            envoi_a_prendre!(),
            " ORDER BY f.prochaine_tentative_le, f.rang LIMIT $1"
        ));
        let lectures = self.dus(concat!(
            "SELECT f.id FROM file_plateforme f WHERE ",
            lecture_a_prendre!(),
            " ORDER BY f.prochaine_lecture_le LIMIT $1"
        ));
        let mut taches = JoinSet::new();
        for id in envois.await {
            let file = self.clone();
            taches.spawn(async move { file.envoyer(id).await });
        }
        for id in lectures.await {
            let file = self.clone();
            taches.spawn(async move { file.relire(id).await });
        }
        taches
    }

    async fn dus(&self, requete: &'static str) -> Vec<Uuid> {
        sqlx::query_scalar(requete)
            .bind(LOT_BALAYAGE)
            .fetch_all(&self.pool)
            .await
            .unwrap_or_else(|_| {
                tracing::warn!("file de la plateforme agréée illisible");
                Vec::new()
            })
    }

    async fn envoyer(&self, id: Uuid) {
        let envoi = match self.prendre(id).await {
            Ok(Some(envoi)) => envoi,
            Ok(None) => return,
            Err(_) => {
                tracing::warn!(envoi = %id, "prise de l'envoi impossible");
                return;
            }
        };
        let suite = match self.transmettre(&envoi).await {
            Ok(identifiant) => self.conclure(&envoi, &identifiant).await,
            Err(Echec::Plateforme(ErreurPlateforme::Refus(motif))) => {
                self.refuser(&envoi, &motif).await
            }
            Err(Echec::Plateforme(erreur)) => self.reporter(&envoi, erreur.code()).await,
            Err(Echec::Interne) => self.reporter(&envoi, "interne").await,
        };
        if suite.is_err() {
            // Le bail expirera, et la reprise portera la même clé.
            tracing::warn!(envoi = %id, "état de l'envoi non enregistré");
        }
    }

    async fn prendre(&self, id: Uuid) -> Result<Option<Envoi>, sqlx::Error> {
        sqlx::query_as(concat!(
            "UPDATE file_plateforme f \
             SET reserve_jusqu_le = NOW() + make_interval(secs => $2::double precision), \
                 tentatives = f.tentatives + 1 \
             WHERE f.id = $1 AND ",
            envoi_a_prendre!(),
            " RETURNING f.id, f.facture_id, f.genre, f.cle_idempotence, f.encaissement_id, f.tentatives"
        ))
        .bind(id)
        .bind(BAIL_SECS as f64)
        .fetch_optional(&self.pool)
        .await
    }

    /// Rend l'identifiant donné par la plateforme à un dépôt.
    async fn transmettre(&self, envoi: &Envoi) -> Result<String, Echec> {
        let pa = HttpPlateformeAgreee::depuis_env()?;
        if let Some(encaissement_id) = envoi.encaissement_id {
            let (cle, encaissement) = self.encaissement(encaissement_id).await?;
            pa.envoyer_encaissement(&cle, encaissement).await?;
            return Ok(String::new());
        }
        let cle = envoi.cle_idempotence.as_deref().ok_or(Echec::Interne)?;
        if envoi.genre == "e_reporting" {
            let transaction = e_reporting_de(&self.pool, envoi.facture_id).await?;
            pa.e_reporter(cle, transaction).await?;
            return Ok(format!("e-reporting-{}", envoi.facture_id));
        }
        let depot = depot_de(&self.pool, envoi.facture_id).await?;
        match pa.deposer(cle, depot).await {
            // Déjà reçu, la première réponse s'étant perdue : la plateforme connaît la facture. Sinon, nouvel essai.
            Err(ErreurPlateforme::Conflit)
                if pa.lire_statuts(&envoi.facture_id.to_string()).await.is_ok() =>
            {
                Ok(format!("repris-{}", envoi.facture_id))
            }
            resultat => Ok(resultat?.id),
        }
    }

    async fn encaissement(&self, id: Uuid) -> Result<(String, EncaissementPa), Echec> {
        let (cle, facture_id, montant_centimes, date, debours, taux_tva_bp, montant_ttc_centimes) =
            sqlx::query_as::<_, (String, Uuid, i64, time::Date, i64, i32, i64)>(
                r#"
                SELECT e.cle_idempotence, e.facture_id, e.montant_centimes, e.date_reglement,
                       e.debours_centimes, f.taux_tva_bp, f.montant_ttc_centimes
                FROM facture_encaissements e JOIN factures f ON f.id = e.facture_id
                WHERE e.id = $1
                "#,
            )
            .bind(id)
            .fetch_one(&self.pool)
            .await?;
        let ventilation = [
            (Some(taux_tva_bp), montant_centimes - debours),
            (None, debours),
        ]
        .into_iter()
        .filter(|(_, montant)| *montant != 0)
        .map(|(taux_tva_bp, montant_centimes)| PartReglement {
            taux_tva_bp,
            montant_centimes,
        })
        .collect();
        Ok((
            cle,
            EncaissementPa {
                reference: facture_id.to_string(),
                date_reglement: iso(date),
                montant_centimes,
                ventilation,
                montant_ttc_centimes,
            },
        ))
    }

    /// Transaction qui tient la facture avant sa file : même ordre de verrous que la demande de dépôt.
    async fn ouvrir(&self, facture_id: Uuid) -> Result<Transaction<'_, Postgres>, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT 1 FROM factures WHERE id = $1 FOR UPDATE")
            .bind(facture_id)
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    async fn conclure(&self, envoi: &Envoi, identifiant: &str) -> Result<(), sqlx::Error> {
        let mut tx = self.ouvrir(envoi.facture_id).await?;
        let conclu = sqlx::query(
            r#"
            UPDATE file_plateforme
            SET etat = 'transmise', transmise_le = NOW(), reserve_jusqu_le = NULL, erreur = NULL,
                prochaine_lecture_le = CASE WHEN genre = 'depot'
                    THEN NOW() + make_interval(secs => $2::double precision) END
            WHERE id = $1 AND etat = 'en_attente'
            "#,
        )
        .bind(envoi.id)
        .bind(delai_lecture_secs(1) as f64)
        .execute(&mut *tx)
        .await?;
        if conclu.rows_affected() == 0 {
            return Ok(());
        }
        if envoi.encaissement_id.is_some() {
            marquer_reglement(&mut tx, envoi, "transmis", None).await?;
        } else {
            sqlx::query(
                "INSERT INTO envois_plateforme (cle_idempotence, facture_id, identifiant_pa) \
                 VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
            )
            .bind(&envoi.cle_idempotence)
            .bind(envoi.facture_id)
            .bind(identifiant)
            .execute(&mut *tx)
            .await?;
            marquer_facture(&mut tx, envoi.facture_id, "deposee", None).await?;
        }
        tx.commit().await
    }

    async fn refuser(&self, envoi: &Envoi, motif: &str) -> Result<(), sqlx::Error> {
        let mut tx = self.ouvrir(envoi.facture_id).await?;
        let refuse = sqlx::query(
            "UPDATE file_plateforme SET etat = 'refusee', reserve_jusqu_le = NULL, erreur = 'refus' \
             WHERE id = $1 AND etat = 'en_attente' AND tentatives = $2",
        )
        .bind(envoi.id)
        .bind(envoi.tentatives)
        .execute(&mut *tx)
        .await?;
        if refuse.rows_affected() == 0 {
            return Ok(());
        }
        if envoi.encaissement_id.is_some() {
            marquer_reglement(&mut tx, envoi, "refuse", Some(motif)).await?;
        } else {
            marquer_facture(&mut tx, envoi.facture_id, "rejetee", Some(motif)).await?;
        }
        tx.commit().await?;
        tracing::warn!(envoi = %envoi.id, genre = %envoi.genre, "envoi refusé par la plateforme agréée");
        Ok(())
    }

    async fn reporter(&self, envoi: &Envoi, erreur: &str) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            UPDATE file_plateforme
            SET reserve_jusqu_le = NULL, erreur = $3,
                prochaine_tentative_le = NOW() + make_interval(secs => $4::double precision)
            WHERE id = $1 AND etat = 'en_attente' AND tentatives = $2
            "#,
        )
        .bind(envoi.id)
        .bind(envoi.tentatives)
        .bind(erreur)
        .bind(delai_reprise_secs(envoi.tentatives) as f64)
        .execute(&self.pool)
        .await?;
        tracing::warn!(
            envoi = %envoi.id,
            genre = %envoi.genre,
            erreur,
            tentatives = envoi.tentatives,
            "envoi à la plateforme agréée reporté"
        );
        Ok(())
    }

    async fn relire(&self, id: Uuid) {
        let prise = sqlx::query_as::<_, (Uuid, i32)>(concat!(
            "UPDATE file_plateforme f \
             SET reserve_jusqu_le = NOW() + make_interval(secs => $2::double precision), \
                 lectures = f.lectures + 1 \
             WHERE f.id = $1 AND ",
            lecture_a_prendre!(),
            " RETURNING f.facture_id, f.lectures"
        ))
        .bind(id)
        .bind(BAIL_SECS as f64)
        .fetch_optional(&self.pool)
        .await;
        let suite = match prise {
            Ok(Some((facture_id, lectures))) => {
                match self.lire_avis(facture_id).await {
                    Ok(AvisPlateforme::EnAttente) => self.espacer(id, lectures, None).await,
                    // Référence inconnue comprise : la facture reste « deposee ».
                    Err(erreur) => self.espacer(id, lectures, Some(erreur.code())).await,
                    Ok(avis) => self.prononcer(id, facture_id, lectures, avis).await,
                }
            }
            Ok(None) => Ok(()),
            Err(erreur) => Err(erreur),
        };
        if suite.is_err() {
            tracing::warn!(envoi = %id, "relecture du dépôt non enregistrée");
        }
    }

    async fn lire_avis(&self, facture_id: Uuid) -> Result<AvisPlateforme, ErreurPlateforme> {
        HttpPlateformeAgreee::depuis_env()?
            .lire_statuts(&facture_id.to_string())
            .await
    }

    async fn espacer(
        &self,
        id: Uuid,
        lectures: i32,
        erreur: Option<&str>,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            r#"
            UPDATE file_plateforme
            SET reserve_jusqu_le = NULL, erreur = $3,
                prochaine_lecture_le = NOW() + make_interval(secs => $4::double precision)
            WHERE id = $1 AND lectures = $2 AND prochaine_lecture_le IS NOT NULL
            "#,
        )
        .bind(id)
        .bind(lectures)
        .bind(erreur)
        .bind(delai_lecture_secs(lectures) as f64)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// La plateforme s'est prononcée : plus de relecture. Un rejet libère la place d'un nouveau dépôt.
    async fn prononcer(
        &self,
        id: Uuid,
        facture_id: Uuid,
        lectures: i32,
        avis: AvisPlateforme,
    ) -> Result<(), sqlx::Error> {
        let (etat, statut, motif) = match &avis {
            AvisPlateforme::Rejetee(motif) => ("refusee", "rejetee", motif.as_deref()),
            _ => ("transmise", "acceptee", None),
        };
        let mut tx = self.ouvrir(facture_id).await?;
        let prononce = sqlx::query(
            "UPDATE file_plateforme \
             SET etat = $3, prochaine_lecture_le = NULL, reserve_jusqu_le = NULL, erreur = NULL \
             WHERE id = $1 AND lectures = $2 AND prochaine_lecture_le IS NOT NULL",
        )
        .bind(id)
        .bind(lectures)
        .bind(etat)
        .execute(&mut *tx)
        .await?;
        if prononce.rows_affected() == 0 {
            return Ok(());
        }
        marquer_facture(&mut tx, facture_id, statut, motif).await?;
        tx.commit().await
    }
}

async fn marquer_facture(
    tx: &mut Transaction<'_, Postgres>,
    facture_id: Uuid,
    statut: &str,
    motif: Option<&str>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE factures SET statut_pa = $2, statut_pa_motif = $3, statut_pa_le = NOW() WHERE id = $1",
    )
    .bind(facture_id)
    .bind(statut)
    .bind(motif)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn marquer_reglement(
    tx: &mut Transaction<'_, Postgres>,
    envoi: &Envoi,
    transmission: &str,
    motif: Option<&str>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE facture_encaissements SET transmission = $2, transmission_motif = $3 WHERE id = $1",
    )
    .bind(envoi.encaissement_id)
    .bind(transmission)
    .bind(motif)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{delai_lecture_secs, delai_reprise_secs};

    #[test]
    fn les_delais_croissent_puis_plafonnent() {
        let reprises: Vec<i64> = [1, 2, 3, 7, 8, 40, i32::MAX, 0, -3]
            .into_iter()
            .map(delai_reprise_secs)
            .collect();
        assert_eq!(reprises, [5, 10, 20, 320, 600, 600, 600, 5, 5]);
        let lectures: Vec<i64> = [1, 2, 8, 9, 10, i32::MAX]
            .into_iter()
            .map(delai_lecture_secs)
            .collect();
        assert_eq!(lectures, [60, 120, 7_680, 15_360, 21_600, 21_600]);
    }
}
