//! Connecteur plateforme agréée derrière l'interface `PlateformeAgreee`.
//! Première implémentation HTTP (simulateur SUPER PDP / PA réelle via `PA_BASE_URL`).
//!
//! Un refus est définitif ; tout le reste se réessaie. Seule la plateforme refuse, et elle dit pourquoi : une coupure,
//! une erreur 5xx, un délai (408, 429), des identifiants à revoir (401, 403) ou une adresse ou référence introuvable
//! (404) ne disent rien de la facture.

use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Durée d'un appel, réponse comprise : inférieure au bail d'un envoi (`file_plateforme::BAIL_SECS`).
const DELAI_APPEL: Duration = Duration::from_secs(30);
const DELAI_CONNEXION: Duration = Duration::from_secs(5);
const LONGUEUR_MOTIF: usize = 400;

/// Pourquoi un appel n'a pas abouti.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ErreurPlateforme {
    /// Aucune plateforme réglée sur cette instance.
    Absente,
    Indisponible,
    Identification,
    Introuvable,
    /// Demande déjà reçue ou en cours de traitement : ce n'est pas un refus de la facture.
    Conflit,
    /// Refus définitif, avec le motif de la plateforme. Il ne va jamais dans les journaux.
    Refus(String),
}

impl ErreurPlateforme {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Absente => "absente",
            Self::Indisponible => "indisponible",
            Self::Identification => "identification",
            Self::Introuvable => "introuvable",
            Self::Conflit => "conflit",
            Self::Refus(_) => "refus",
        }
    }

    fn depuis_reponse(statut: StatusCode, corps: &str) -> Self {
        match statut {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Self::Identification,
            StatusCode::NOT_FOUND => Self::Introuvable,
            StatusCode::CONFLICT => Self::Conflit,
            StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS => Self::Indisponible,
            _ if statut.is_client_error() => serde_json::from_str::<serde_json::Value>(corps)
                .ok()
                .and_then(|corps| motif_net(corps["message"].as_str()))
                .map_or(Self::Indisponible, Self::Refus),
            _ => Self::Indisponible,
        }
    }
}

/// Motif de la plateforme sur une ligne, sans caractère de contrôle, borné. Vide : absent.
fn motif_net(brut: Option<&str>) -> Option<String> {
    let mots = brut?
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|mot| !mot.is_empty());
    let net: String = mots
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(LONGUEUR_MOTIF)
        .collect();
    (!net.is_empty()).then_some(net)
}

/// Ce que la plateforme dit d'un dépôt qu'elle a reçu.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AvisPlateforme {
    /// Pas encore prononcée.
    EnAttente,
    Acceptee,
    Rejetee(Option<String>),
}

/// Partie (vendeur ou acheteur) telle qu'elle est en base, déclarée avec le dépôt pour que la plateforme la
/// compare à celle du CII joint.
#[derive(Debug, Clone, Serialize)]
pub struct PartieDeclaree {
    pub nom: String,
    pub siren: Option<String>,
    pub numero_tva: Option<String>,
}

/// Dépôt d'une facture électronique (Factur-X) sur la PA : le PDF/A-3 figé à la validation, avec ses
/// empreintes, et les valeurs de la facture en base que la plateforme rapproche du CII du PDF.
#[derive(Clone, Serialize)]
pub struct DepotFacture {
    pub reference: String,
    pub numero: Option<i64>,
    pub montant_ttc_centimes: i64,
    /// `facture` ou `avoir`.
    pub type_document: String,
    /// Date d'émission (AAAA-MM-JJ, heure de Paris).
    pub date_emission: String,
    pub montant_ht_centimes: i64,
    pub montant_tva_centimes: i64,
    pub vendeur: PartieDeclaree,
    pub acheteur: PartieDeclaree,
    /// SHA-256 (hexadécimal) du PDF envoyé.
    pub pdf_sha256: String,
    /// PDF Factur-X figé, octet pour octet, en base64.
    pub pdf_facturx_base64: String,
}

impl std::fmt::Debug for DepotFacture {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DepotFacture")
            .field("reference", &self.reference)
            .field("numero", &self.numero)
            .field("pdf_sha256", &self.pdf_sha256)
            .finish_non_exhaustive()
    }
}

/// Empreinte SHA-256 (hexadécimal) et base64 d'un PDF, tels que transmis à la plateforme.
pub fn empreinte_et_base64(pdf: &[u8]) -> (String, String) {
    (hex::encode(Sha256::digest(pdf)), B64.encode(pdf))
}

#[derive(Debug, Clone, Deserialize)]
pub struct DepotResultat {
    pub id: String,
}

/// Part d'un règlement : à ce taux de TVA, ou hors TVA (débours) si le taux est nul.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PartReglement {
    pub taux_tva_bp: Option<i32>,
    pub montant_centimes: i64,
}

/// Envoi du statut « encaissée » (total ou partiel) : date, montant et ventilation par taux (cahier § 3.7).
#[derive(Debug, Clone, Serialize)]
pub struct EncaissementPa {
    pub reference: String,
    /// Date du règlement (AAAA-MM-JJ).
    pub date_reglement: String,
    pub montant_centimes: i64,
    pub ventilation: Vec<PartReglement>,
    pub montant_ttc_centimes: i64,
}

/// Contrat cahier § 3.7 / règle 31 : dépôt, e-reporting, statuts, encaissement, annuaire.
pub trait PlateformeAgreee: Send + Sync {
    fn deposer(
        &self,
        cle_idempotence: &str,
        depot: DepotFacture,
    ) -> impl std::future::Future<Output = Result<DepotResultat, ErreurPlateforme>> + Send;

    fn envoyer_encaissement(
        &self,
        cle_idempotence: &str,
        enc: EncaissementPa,
    ) -> impl std::future::Future<Output = Result<(), ErreurPlateforme>> + Send;

    fn lire_statuts(
        &self,
        reference: &str,
    ) -> impl std::future::Future<Output = Result<AvisPlateforme, ErreurPlateforme>> + Send;

    fn e_reporter(
        &self,
        cle_idempotence: &str,
        payload: serde_json::Value,
    ) -> impl std::future::Future<Output = Result<(), ErreurPlateforme>> + Send;

    fn interroger_annuaire(
        &self,
        siren: &str,
    ) -> impl std::future::Future<Output = Result<serde_json::Value, ErreurPlateforme>> + Send;
}

/// Suite des statuts d'un dépôt, du plus ancien au plus récent.
#[derive(Deserialize)]
struct StatutsPa {
    evenements: Vec<EvenementPa>,
}

#[derive(Deserialize)]
struct EvenementPa {
    statut: String,
    #[serde(default)]
    motif: Option<String>,
}

impl StatutsPa {
    /// Le dernier avis l'emporte, s'il suit le dernier dépôt : une facture redéposée ne reprend pas l'avis donné sur le
    /// dépôt d'avant. Les encaissements et tout statut inconnu n'en sont pas un.
    fn avis(self) -> AvisPlateforme {
        self.evenements
            .into_iter()
            .rev()
            .find_map(|e| match e.statut.as_str() {
                "acceptee" => Some(AvisPlateforme::Acceptee),
                "rejetee" => Some(AvisPlateforme::Rejetee(motif_net(e.motif.as_deref()))),
                "deposee" => Some(AvisPlateforme::EnAttente),
                _ => None,
            })
            .unwrap_or(AvisPlateforme::EnAttente)
    }
}

/// Client HTTP idempotent vers le simulateur ou une PA réelle.
pub struct HttpPlateformeAgreee {
    base_url: String,
    client: reqwest::Client,
}

impl HttpPlateformeAgreee {
    pub fn depuis_env() -> Result<Self, ErreurPlateforme> {
        let base_url = std::env::var("PA_BASE_URL").unwrap_or_default();
        let base_url = base_url.trim().trim_end_matches('/');
        if base_url.is_empty() {
            return Err(ErreurPlateforme::Absente);
        }
        Ok(Self {
            base_url: base_url.to_owned(),
            client: reqwest::Client::builder()
                .timeout(DELAI_APPEL)
                .connect_timeout(DELAI_CONNEXION)
                .build()
                .map_err(|_| ErreurPlateforme::Indisponible)?,
        })
    }

    fn envoi(&self, chemin: &str, cle: &str, corps: &impl Serialize) -> reqwest::RequestBuilder {
        self.client
            .post(format!("{}{chemin}", self.base_url))
            .header("idempotency-key", cle)
            .json(corps)
    }
}

async fn reponse_de(
    requete: reqwest::RequestBuilder,
) -> Result<reqwest::Response, ErreurPlateforme> {
    let reponse = requete
        .send()
        .await
        .map_err(|_| ErreurPlateforme::Indisponible)?;
    let statut = reponse.status();
    if statut.is_success() {
        return Ok(reponse);
    }
    let corps = reponse.text().await.unwrap_or_default();
    Err(ErreurPlateforme::depuis_reponse(statut, &corps))
}

async fn json_de<T: serde::de::DeserializeOwned>(
    requete: reqwest::RequestBuilder,
) -> Result<T, ErreurPlateforme> {
    reponse_de(requete)
        .await?
        .json()
        .await
        .map_err(|_| ErreurPlateforme::Indisponible)
}

impl PlateformeAgreee for HttpPlateformeAgreee {
    async fn deposer(
        &self,
        cle_idempotence: &str,
        depot: DepotFacture,
    ) -> Result<DepotResultat, ErreurPlateforme> {
        json_de(self.envoi("/v1/factures/deposer", cle_idempotence, &depot)).await
    }

    async fn envoyer_encaissement(
        &self,
        cle_idempotence: &str,
        enc: EncaissementPa,
    ) -> Result<(), ErreurPlateforme> {
        reponse_de(self.envoi("/v1/encaissements", cle_idempotence, &enc)).await?;
        Ok(())
    }

    async fn lire_statuts(&self, reference: &str) -> Result<AvisPlateforme, ErreurPlateforme> {
        let url = format!("{}/v1/factures/{reference}/statuts", self.base_url);
        let statuts: StatutsPa = json_de(self.client.get(url)).await?;
        Ok(statuts.avis())
    }

    async fn e_reporter(
        &self,
        cle_idempotence: &str,
        payload: serde_json::Value,
    ) -> Result<(), ErreurPlateforme> {
        reponse_de(self.envoi("/v1/e-reporting", cle_idempotence, &payload)).await?;
        Ok(())
    }

    async fn interroger_annuaire(
        &self,
        siren: &str,
    ) -> Result<serde_json::Value, ErreurPlateforme> {
        json_de(
            self.client
                .get(format!("{}/v1/annuaire/{siren}", self.base_url)),
        )
        .await
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::{
        AvisPlateforme, DepotFacture, EncaissementPa, ErreurPlateforme, PlateformeAgreee, StatutsPa,
    };
    use reqwest::StatusCode;
    use std::sync::Mutex;

    #[test]
    fn seul_un_4xx_motive_est_un_refus() {
        let erreur = |statut: u16, corps: &str| {
            ErreurPlateforme::depuis_reponse(StatusCode::from_u16(statut).unwrap(), corps)
        };
        let motive = r#"{"message":"  Total\n du CII\u0000 faux "}"#;
        let refus = ErreurPlateforme::Refus("Total du CII faux".into());
        for statut in [400, 422] {
            assert_eq!(erreur(statut, motive), refus, "{statut}");
            for muet in ["", "<html>", "{}", r#"{"message":" \u0007 "}"#] {
                assert_eq!(erreur(statut, muet), ErreurPlateforme::Indisponible);
            }
        }
        for statut in [408, 429, 500, 502, 503, 504] {
            assert_eq!(erreur(statut, motive), ErreurPlateforme::Indisponible);
        }
        for statut in [401, 403] {
            assert_eq!(erreur(statut, motive), ErreurPlateforme::Identification);
        }
        assert_eq!(erreur(404, motive), ErreurPlateforme::Introuvable);
        assert_eq!(erreur(409, motive), ErreurPlateforme::Conflit);
    }

    #[test]
    fn le_dernier_avis_l_emporte_et_un_statut_inconnu_n_en_est_pas_un() {
        let avis = |evenements: serde_json::Value| {
            serde_json::from_value::<StatutsPa>(serde_json::json!({ "evenements": evenements }))
                .unwrap()
                .avis()
        };
        let suite = |statuts: &[&str]| {
            avis(
                statuts
                    .iter()
                    .map(|s| serde_json::json!({ "statut": s }))
                    .collect(),
            )
        };
        assert_eq!(suite(&[]), AvisPlateforme::EnAttente);
        assert_eq!(
            suite(&["deposee", "encaissee", "mise_a_disposition"]),
            AvisPlateforme::EnAttente
        );
        assert_eq!(
            suite(&["deposee", "acceptee", "encaissee"]),
            AvisPlateforme::Acceptee
        );
        assert_eq!(
            suite(&["deposee", "rejetee", "deposee"]),
            AvisPlateforme::EnAttente
        );
        assert_eq!(
            suite(&["acceptee", "rejetee"]),
            AvisPlateforme::Rejetee(None)
        );
        assert_eq!(
            avis(serde_json::json!([{ "statut": "rejetee", "motif": "SIREN\r\ninconnu" }])),
            AvisPlateforme::Rejetee(Some("SIREN inconnu".into()))
        );
    }

    struct PaMemoire {
        depots: Mutex<std::collections::HashMap<String, String>>,
        encaissements: Mutex<Vec<(String, i64)>>,
    }

    impl PlateformeAgreee for PaMemoire {
        async fn deposer(
            &self,
            cle_idempotence: &str,
            depot: DepotFacture,
        ) -> Result<super::DepotResultat, ErreurPlateforme> {
            let Ok(mut map) = self.depots.lock() else {
                return Err(ErreurPlateforme::Indisponible);
            };
            if let Some(id) = map.get(cle_idempotence) {
                return Ok(super::DepotResultat { id: id.clone() });
            }
            let id = format!("pa-{}", map.len() + 1);
            map.insert(cle_idempotence.to_owned(), id.clone());
            let _ = depot;
            Ok(super::DepotResultat { id })
        }

        async fn envoyer_encaissement(
            &self,
            cle_idempotence: &str,
            enc: EncaissementPa,
        ) -> Result<(), ErreurPlateforme> {
            let Ok(mut liste) = self.encaissements.lock() else {
                return Err(ErreurPlateforme::Indisponible);
            };
            liste.push((cle_idempotence.to_owned(), enc.montant_centimes));
            Ok(())
        }

        async fn lire_statuts(&self, _reference: &str) -> Result<AvisPlateforme, ErreurPlateforme> {
            Ok(AvisPlateforme::EnAttente)
        }

        async fn e_reporter(
            &self,
            _cle_idempotence: &str,
            _payload: serde_json::Value,
        ) -> Result<(), ErreurPlateforme> {
            Ok(())
        }

        async fn interroger_annuaire(
            &self,
            _siren: &str,
        ) -> Result<serde_json::Value, ErreurPlateforme> {
            Ok(serde_json::json!({ "siren": "123456789" }))
        }
    }

    #[test]
    fn le_depot_porte_le_pdf_a_l_octet_pres_et_son_empreinte() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let pdf: Vec<u8> = (0..=255_u8).chain(0..=255_u8).collect();
        let (sha, b64) = super::empreinte_et_base64(&pdf);
        assert_eq!(STANDARD.decode(b64).unwrap(), pdf);
        assert_eq!(sha.len(), 64);
        assert_eq!(sha, super::empreinte_et_base64(&pdf).0);
        let mut altere = pdf.clone();
        altere[10] ^= 1;
        assert_ne!(sha, super::empreinte_et_base64(&altere).0);
    }

    #[tokio::test]
    async fn depot_idempotent_meme_cle() {
        let pa = PaMemoire {
            depots: Mutex::new(std::collections::HashMap::new()),
            encaissements: Mutex::new(Vec::new()),
        };
        let (pdf_sha256, pdf_facturx_base64) = super::empreinte_et_base64(b"%PDF-1.7 fictif");
        let depot = DepotFacture {
            reference: "f1".into(),
            numero: Some(1),
            montant_ttc_centimes: 12_000,
            type_document: "facture".into(),
            date_emission: "2026-12-01".into(),
            montant_ht_centimes: 10_000,
            montant_tva_centimes: 2_000,
            vendeur: super::PartieDeclaree {
                nom: "Cabinet fictif".into(),
                siren: None,
                numero_tva: None,
            },
            acheteur: super::PartieDeclaree {
                nom: "Client fictif".into(),
                siren: None,
                numero_tva: None,
            },
            pdf_sha256,
            pdf_facturx_base64,
        };
        let a = pa.deposer("cle-depot-1", depot.clone()).await;
        let b = pa.deposer("cle-depot-1", depot).await;
        assert!(a.is_ok());
        assert!(b.is_ok());
        assert_eq!(a.ok().map(|r| r.id), b.ok().map(|r| r.id));
        let Ok(map) = pa.depots.lock() else {
            panic!("mutex");
        };
        assert_eq!(map.len(), 1);
    }

    #[tokio::test]
    async fn encaissement_porte_le_montant() {
        let pa = PaMemoire {
            depots: Mutex::new(std::collections::HashMap::new()),
            encaissements: Mutex::new(Vec::new()),
        };
        let resultat = pa
            .envoyer_encaissement(
                "cle-enc-1",
                EncaissementPa {
                    reference: "f1".into(),
                    date_reglement: "2026-12-01".into(),
                    montant_centimes: 6_000,
                    ventilation: Vec::new(),
                    montant_ttc_centimes: 12_000,
                },
            )
            .await;
        assert!(resultat.is_ok());
        let Ok(liste) = pa.encaissements.lock() else {
            panic!("mutex");
        };
        assert_eq!(liste.len(), 1);
        assert_eq!(liste[0].1, 6_000);
    }
}
