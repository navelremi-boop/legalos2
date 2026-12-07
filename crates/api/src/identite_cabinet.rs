//! Identité du cabinet pour la facturation : champs, contrôles et champs manquants.
//!
//! Aucune valeur par défaut ni déduite : un champ non saisi reste absent, et la validation d'une facture est
//! refusée tant que l'un des champs exigés d'un vendeur manque (docs/hypotheses-facturation.md, F14).

use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::identifiants::verifier_siren_tva;

pub const LONGUEUR_DENOMINATION: usize = 200;
pub const LONGUEUR_FORME: usize = 100;
pub const LONGUEUR_ADRESSE: usize = 300;
pub const LONGUEUR_CODE_POSTAL: usize = 12;
pub const LONGUEUR_VILLE: usize = 100;
pub const LONGUEUR_MENTIONS: usize = 1000;
pub const DELAI_MAX_JOURS: i32 = 365;
/// Points de base : 0 = 0 %, 10_000 = 100,00 %. Le taux normal d'essai (F1) est 2_000 = 20,00 %.
pub const TAUX_TVA_BP_MAX: i32 = 10_000;

/// Champs exigés pour valider une facture, dans l'ordre où l'écran les présente. Ce sont les noms de colonnes et
/// de champs de l'API ; `libelle_champ` donne le libellé français des messages. Le taux de TVA du cabinet en fait
/// partie (réglage de facturation porté par l'identité ; la section « Taux et facturation » n'est pas ouverte).
pub const CHAMPS_EXIGES: [&str; 12] = [
    "denomination",
    "forme_juridique",
    "siren",
    "numero_tva",
    "adresse_ligne",
    "code_postal",
    "ville",
    "pays",
    "iban",
    "bic",
    "delai_paiement_jours",
    "taux_tva_bp",
];

pub fn libelle_champ(champ: &str) -> &'static str {
    match champ {
        "denomination" => "dénomination",
        "forme_juridique" => "forme juridique",
        "siren" => "SIREN",
        "numero_tva" => "numéro de TVA intracommunautaire",
        "adresse_ligne" => "adresse",
        "code_postal" => "code postal",
        "ville" => "ville",
        "pays" => "pays",
        "iban" => "IBAN",
        "bic" => "BIC",
        "delai_paiement_jours" => "délai de paiement",
        "taux_tva_bp" => "taux de TVA",
        "mentions_paiement" => "mentions de paiement",
        _ => "champ inconnu",
    }
}

/// Message de refus quand le taux de TVA du cabinet manque à la création d'un brouillon.
pub fn message_taux_tva_absent() -> &'static str {
    "Le taux de TVA du cabinet n'est pas renseigné. Renseignez-le dans Réglages, Identité du cabinet."
}

/// Message de refus quand l'identité du cabinet est incomplète : nomme chaque champ manquant, en français.
pub fn message_champs_manquants(champs: &[&str]) -> String {
    let libelles: Vec<&str> = champs.iter().map(|c| libelle_champ(c)).collect();
    format!(
        "Facture non validée : l'identité du cabinet est incomplète, il manque : {}. Renseignez-la dans Réglages.",
        libelles.join(", ")
    )
}

/// Identité telle qu'enregistrée (valeurs déjà normalisées par l'API).
#[derive(Debug, Clone, Default, PartialEq, Eq, sqlx::FromRow)]
pub struct IdentiteCabinet {
    pub denomination: Option<String>,
    pub forme_juridique: Option<String>,
    pub siren: Option<String>,
    pub numero_tva: Option<String>,
    pub adresse_ligne: Option<String>,
    pub code_postal: Option<String>,
    pub ville: Option<String>,
    pub pays: Option<String>,
    pub iban: Option<String>,
    pub bic: Option<String>,
    pub delai_paiement_jours: Option<i32>,
    /// Taux de TVA du cabinet en points de base (2_000 = 20,00 %). Absent tant qu'il n'est pas saisi.
    pub taux_tva_bp: Option<i32>,
    /// `normal` (défaut) ou `franchise` (art. 293 B du CGI, F16).
    pub regime_tva: String,
    pub mentions_paiement: Option<String>,
}

/// Vendeur complet : seul état dans lequel une facture peut être validée.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Vendeur {
    pub denomination: String,
    pub forme_juridique: String,
    pub siren: String,
    pub numero_tva: String,
    pub adresse_ligne: String,
    pub code_postal: String,
    pub ville: String,
    pub pays: String,
    pub iban: String,
    pub bic: String,
    pub delai_paiement_jours: i32,
    pub mentions_paiement: Option<String>,
}

impl IdentiteCabinet {
    /// Lit l'identité du cabinet ; une ligne absente (cabinet créé avant la migration) vaut une identité vide.
    pub async fn lire<'e, E>(executeur: E, cabinet_id: uuid::Uuid) -> Result<Self, ApiError>
    where
        E: sqlx::PgExecutor<'e>,
    {
        let ligne = sqlx::query_as::<_, IdentiteCabinet>(
            r#"
            SELECT denomination, forme_juridique, siren, numero_tva, adresse_ligne, code_postal, ville, pays,
                   iban, bic, delai_paiement_jours, taux_tva_bp, regime_tva, mentions_paiement
            FROM identite_cabinet WHERE cabinet_id = $1
            "#,
        )
        .bind(cabinet_id)
        .fetch_optional(executeur)
        .await
        .map_err(|_| ApiError::internal("lecture de l'identité du cabinet"))?;
        let mut identite = ligne.unwrap_or_default();
        if identite.regime_tva.trim().is_empty() {
            identite.regime_tva = "normal".to_owned();
        }
        Ok(identite)
    }

    /// Codes des champs exigés encore absents, dans l'ordre de `CHAMPS_EXIGES`.
    /// En franchise (F16), le taux de TVA du régime normal n'est pas exigé.
    pub fn champs_manquants(&self) -> Vec<&'static str> {
        let franchise = self.est_franchise();
        let presents = [
            self.denomination.is_some(),
            self.forme_juridique.is_some(),
            self.siren.is_some(),
            self.numero_tva.is_some() || franchise,
            self.adresse_ligne.is_some(),
            self.code_postal.is_some(),
            self.ville.is_some(),
            self.pays.is_some(),
            self.iban.is_some(),
            self.bic.is_some(),
            self.delai_paiement_jours.is_some(),
            self.taux_tva_bp.is_some() || franchise,
        ];
        CHAMPS_EXIGES
            .iter()
            .zip(presents)
            .filter_map(|(champ, present)| (!present).then_some(*champ))
            .collect()
    }

    pub fn est_franchise(&self) -> bool {
        self.regime_tva == "franchise"
    }

    /// Taux appliqué aux factures : 0 en franchise (F16), sinon le taux saisi du cabinet.
    pub fn taux_facture_bp(&self) -> Result<i32, ApiError> {
        if self.est_franchise() {
            return Ok(0);
        }
        self.taux_tva_bp
            .ok_or_else(|| ApiError::bad_request(message_taux_tva_absent()))
    }

    /// Le vendeur Factur-X, si les mentions du vendeur sont présentes. Le taux de TVA du cabinet n'entre pas dans
    /// le vendeur (il s'applique à la facture) ; `champs_manquants` le contrôle à part.
    pub fn vendeur(&self) -> Option<Vendeur> {
        let numero_tva = if self.est_franchise() {
            self.numero_tva.clone().unwrap_or_default()
        } else {
            self.numero_tva.clone()?
        };
        Some(Vendeur {
            denomination: self.denomination.clone()?,
            forme_juridique: self.forme_juridique.clone()?,
            siren: self.siren.clone()?,
            numero_tva,
            adresse_ligne: self.adresse_ligne.clone()?,
            code_postal: self.code_postal.clone()?,
            ville: self.ville.clone()?,
            pays: self.pays.clone()?,
            iban: self.iban.clone()?,
            bic: self.bic.clone()?,
            delai_paiement_jours: self.delai_paiement_jours?,
            mentions_paiement: self.mentions_paiement.clone().or_else(|| {
                self.est_franchise()
                    .then(|| "TVA non applicable, art. 293 B du CGI".to_owned())
            }),
        })
    }

    /// Contrôles des valeurs renseignées (les champs absents ne sont pas une erreur d'écriture).
    pub fn verifier(&self) -> Result<(), ApiError> {
        if self.regime_tva != "normal" && self.regime_tva != "franchise" {
            return Err(ApiError::bad_request(
                "Régime de TVA invalide (normal ou franchise).",
            ));
        }
        for (valeur, maximum, message) in [
            (
                &self.denomination,
                LONGUEUR_DENOMINATION,
                "Dénomination trop longue.",
            ),
            (
                &self.forme_juridique,
                LONGUEUR_FORME,
                "Forme juridique trop longue.",
            ),
            (
                &self.adresse_ligne,
                LONGUEUR_ADRESSE,
                "Adresse trop longue.",
            ),
            (
                &self.code_postal,
                LONGUEUR_CODE_POSTAL,
                "Code postal trop long.",
            ),
            (&self.ville, LONGUEUR_VILLE, "Ville trop longue."),
            (
                &self.mentions_paiement,
                LONGUEUR_MENTIONS,
                "Mentions de paiement trop longues.",
            ),
        ] {
            if valeur
                .as_deref()
                .is_some_and(|v| v.chars().count() > maximum)
            {
                return Err(ApiError::bad_request(message));
            }
        }
        // Mêmes fonctions que les fiches de contact (tests/recette/siren-tva.mjs) : clé de Luhn, clé du n° de TVA FR.
        verifier_siren_tva(self.siren.as_deref(), self.numero_tva.as_deref())?;
        if let Some(siren) = self.siren.as_deref() {
            if siren.len() != 9 || !siren.bytes().all(|c| c.is_ascii_digit()) {
                return Err(ApiError::bad_request("SIREN invalide."));
            }
        }
        if let Some(tva) = self.numero_tva.as_deref() {
            if !forme_tva_valide(tva) {
                return Err(ApiError::bad_request("Numéro de TVA invalide."));
            }
        }
        if let Some(pays) = self.pays.as_deref() {
            if !code_pays_valide(pays) {
                return Err(ApiError::bad_request(
                    "Pays invalide : code à deux lettres attendu (par exemple FR).",
                ));
            }
        }
        if let (Some(code), Some("FR")) = (self.code_postal.as_deref(), self.pays.as_deref()) {
            if code.len() != 5 || !code.bytes().all(|c| c.is_ascii_digit()) {
                return Err(ApiError::bad_request(
                    "Code postal invalide : cinq chiffres attendus pour la France.",
                ));
            }
        }
        if let Some(iban) = self.iban.as_deref() {
            if !iban_valide(iban) {
                return Err(ApiError::bad_request("IBAN invalide."));
            }
        }
        if let Some(bic) = self.bic.as_deref() {
            if !bic_valide(bic) {
                return Err(ApiError::bad_request("BIC invalide."));
            }
        }
        if let Some(delai) = self.delai_paiement_jours {
            if !(0..=DELAI_MAX_JOURS).contains(&delai) {
                return Err(ApiError::bad_request(
                    "Délai de paiement invalide : un nombre de jours entre 0 et 365.",
                ));
            }
        }
        if let Some(taux) = self.taux_tva_bp {
            if !(0..=TAUX_TVA_BP_MAX).contains(&taux) {
                return Err(ApiError::bad_request(
                    "Taux de TVA invalide : un pourcentage entre 0 et 100 (en points de base, 0 à 10 000).",
                ));
            }
        }
        Ok(())
    }
}

/// Texte rogné ; une chaîne vide devient `None`.
pub fn net(valeur: &str) -> Option<String> {
    let rogne = valeur.trim();
    (!rogne.is_empty()).then(|| rogne.to_string())
}

/// SIREN, IBAN, BIC, TVA, pays : espaces retirés, lettres en capitales.
pub fn compact_majuscules(valeur: &str) -> Option<String> {
    let compact: String = valeur
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_uppercase();
    (!compact.is_empty()).then_some(compact)
}

/// Code pays à deux lettres majuscules.
pub fn code_pays_valide(pays: &str) -> bool {
    pays.len() == 2 && pays.bytes().all(|c| c.is_ascii_uppercase())
}

/// Forme technique d'un n° de TVA : deux lettres de pays puis deux à douze caractères alphanumériques.
pub fn forme_tva_valide(tva: &str) -> bool {
    tva.len() >= 4
        && tva.len() <= 14
        && tva[..2].bytes().all(|c| c.is_ascii_uppercase())
        && tva[2..]
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
}

/// IBAN : forme (deux lettres, deux chiffres, onze à trente caractères), longueur de 27 pour la France, clé mod 97.
pub fn iban_valide(iban: &str) -> bool {
    let octets = iban.as_bytes();
    if octets.len() < 15 || octets.len() > 34 {
        return false;
    }
    if !(octets[0].is_ascii_uppercase()
        && octets[1].is_ascii_uppercase()
        && octets[2].is_ascii_digit()
        && octets[3].is_ascii_digit())
    {
        return false;
    }
    if !octets[4..]
        .iter()
        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        return false;
    }
    if iban.starts_with("FR") && octets.len() != 27 {
        return false;
    }
    // Les quatre premiers caractères passent en fin ; chaque lettre vaut 10 à 35 ; reste de la division par 97.
    let mut reste: u32 = 0;
    for &c in octets[4..].iter().chain(octets[..4].iter()) {
        if c.is_ascii_digit() {
            reste = (reste * 10 + u32::from(c - b'0')) % 97;
        } else {
            reste = (reste * 100 + u32::from(c - b'A') + 10) % 97;
        }
    }
    reste == 1
}

/// BIC : quatre lettres (banque), deux lettres (pays), deux caractères (localité), trois facultatifs (agence).
pub fn bic_valide(bic: &str) -> bool {
    let octets = bic.as_bytes();
    if octets.len() != 8 && octets.len() != 11 {
        return false;
    }
    octets[..6].iter().all(u8::is_ascii_uppercase)
        && octets[6..]
            .iter()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
}

#[cfg(test)]
#[allow(clippy::panic)]
mod tests {
    use super::*;

    fn complete() -> IdentiteCabinet {
        IdentiteCabinet {
            denomination: Some("Cabinet Exemple".into()),
            forme_juridique: Some("SELARL".into()),
            siren: Some("100000009".into()),
            numero_tva: Some("FR88100000009".into()),
            adresse_ligne: Some("1 rue de l'Exemple".into()),
            code_postal: Some("75001".into()),
            ville: Some("Paris".into()),
            pays: Some("FR".into()),
            iban: Some("FR1420041010050500013M02606".into()),
            bic: Some("PSSTFRPPXXX".into()),
            delai_paiement_jours: Some(30),
            taux_tva_bp: Some(2_000),
            regime_tva: "normal".into(),
            mentions_paiement: None,
        }
    }

    fn statut(r: Result<(), ApiError>) -> Option<u16> {
        r.err().map(|e| e.status().as_u16())
    }

    #[test]
    fn une_identite_complete_se_verifie_et_donne_un_vendeur() {
        let identite = complete();
        assert!(identite.verifier().is_ok());
        assert!(identite.champs_manquants().is_empty());
        assert!(identite.vendeur().is_some());
    }

    #[test]
    fn chaque_champ_exige_absent_est_nomme_dans_l_ordre() {
        let vide = IdentiteCabinet::default();
        assert_eq!(vide.champs_manquants(), CHAMPS_EXIGES.to_vec());
        assert!(vide.vendeur().is_none());
        for champ in CHAMPS_EXIGES {
            let mut identite = complete();
            match champ {
                "denomination" => identite.denomination = None,
                "forme_juridique" => identite.forme_juridique = None,
                "siren" => identite.siren = None,
                "numero_tva" => identite.numero_tva = None,
                "adresse_ligne" => identite.adresse_ligne = None,
                "code_postal" => identite.code_postal = None,
                "ville" => identite.ville = None,
                "pays" => identite.pays = None,
                "iban" => identite.iban = None,
                "bic" => identite.bic = None,
                "delai_paiement_jours" => identite.delai_paiement_jours = None,
                "taux_tva_bp" => identite.taux_tva_bp = None,
                autre => panic!("champ exigé inconnu {autre}"),
            }
            assert_eq!(identite.champs_manquants(), vec![champ]);
            // Le taux de TVA n'entre pas dans le vendeur Factur-X : il manque à la facture, pas à la partie vendeur.
            if champ == "taux_tva_bp" {
                assert!(identite.vendeur().is_some());
            } else {
                assert!(identite.vendeur().is_none());
            }
        }
        // Les mentions de paiement ne sont pas exigées (F14).
        let mut identite = complete();
        identite.mentions_paiement = None;
        assert!(identite.vendeur().is_some());
    }

    #[test]
    fn un_taux_de_tva_hors_borne_est_refuse() {
        let mut identite = complete();
        identite.taux_tva_bp = Some(-1);
        assert!(identite.verifier().is_err());
        identite.taux_tva_bp = Some(TAUX_TVA_BP_MAX + 1);
        assert!(identite.verifier().is_err());
        identite.taux_tva_bp = Some(0);
        assert!(identite.verifier().is_ok());
        identite.taux_tva_bp = Some(TAUX_TVA_BP_MAX);
        assert!(identite.verifier().is_ok());
        assert!(message_taux_tva_absent().contains("Réglages"));
        assert!(message_taux_tva_absent().contains("taux de TVA"));
    }

    #[test]
    fn iban_cle_mod_97_et_longueur_francaise() {
        assert!(iban_valide("FR1420041010050500013M02606"));
        assert!(iban_valide("DE89370400440532013000"));
        assert!(!iban_valide("FR1420041010050500013M02607"), "clé fausse");
        assert!(
            !iban_valide("FR14200410100505"),
            "trop court pour la France"
        );
        assert!(!iban_valide("fr1420041010050500013m02606"), "minuscules");
        assert!(!iban_valide("1420041010050500013M02606"));
        assert!(!iban_valide(""));
    }

    #[test]
    fn bic_huit_ou_onze_caracteres() {
        assert!(bic_valide("PSSTFRPP"));
        assert!(bic_valide("PSSTFRPPXXX"));
        assert!(!bic_valide("PSSTFRP"));
        assert!(!bic_valide("PSSTFRPPXX"));
        assert!(!bic_valide("1SSTFRPP"));
        assert!(!bic_valide("psstfrpp"));
    }

    #[test]
    fn siren_et_tva_reprennent_les_regles_des_fiches_de_contact() {
        let mut identite = complete();
        identite.siren = Some("123456789".into());
        assert_eq!(statut(identite.verifier()), Some(400));
        let mut identite = complete();
        identite.numero_tva = Some("FR00100000009".into());
        assert_eq!(statut(identite.verifier()), Some(400));
        let mut identite = complete();
        identite.numero_tva = Some("FR12100000009".into());
        assert!(identite.verifier().is_err(), "mauvaise clé");
        // TVA étrangère : seule la forme est contrôlée (F9).
        let mut identite = complete();
        identite.numero_tva = Some("BE0123456789".into());
        identite.siren = None;
        assert!(identite.verifier().is_ok());
    }

    #[test]
    fn code_postal_francais_et_pays() {
        let mut identite = complete();
        identite.code_postal = Some("7500".into());
        assert!(identite.verifier().is_err());
        identite.pays = Some("BE".into());
        identite.code_postal = Some("1000".into());
        assert!(identite.verifier().is_ok());
        identite.pays = Some("France".into());
        assert!(identite.verifier().is_err());
    }

    #[test]
    fn delai_borne_et_textes_longs_refuses() {
        let mut identite = complete();
        identite.delai_paiement_jours = Some(-1);
        assert!(identite.verifier().is_err());
        identite.delai_paiement_jours = Some(366);
        assert!(identite.verifier().is_err());
        identite.delai_paiement_jours = Some(0);
        assert!(identite.verifier().is_ok());
        let mut identite = complete();
        identite.mentions_paiement = Some("x".repeat(LONGUEUR_MENTIONS + 1));
        assert!(identite.verifier().is_err());
    }

    #[test]
    fn le_refus_nomme_chaque_champ_manquant_en_francais() {
        let message = message_champs_manquants(&["denomination", "iban", "delai_paiement_jours"]);
        assert!(message.contains("dénomination"), "{message}");
        assert!(message.contains("IBAN"), "{message}");
        assert!(message.contains("délai de paiement"), "{message}");
        assert!(message.contains("Réglages"), "{message}");
        assert!(!message.contains("siren"), "{message}");
    }

    #[test]
    fn normalisation_des_espaces_et_de_la_casse() {
        assert_eq!(
            compact_majuscules("fr14 2004 1010 0505 0001 3m02 606").as_deref(),
            Some("FR1420041010050500013M02606")
        );
        assert_eq!(compact_majuscules("   "), None);
        assert_eq!(net("  Paris "), Some("Paris".to_string()));
        assert_eq!(net(""), None);
    }
}
