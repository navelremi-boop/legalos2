//! Génération PDF/A-3b Factur-X via le binaire Typst (hors processus async).
//! Typst n'est pas embarqué dans le code Rust : binaire hôte / image API (F7).
//!
//! Le modèle Typst ne reçoit aucun texte collé dans son code : les données passent par un fichier JSON lu par
//! `json(...)` et sont affichées comme des chaînes, jamais interprétées comme du balisage. La date du document PDF
//! est la date d'émission de la facture : deux générations des mêmes données donnent les mêmes octets.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::json;
use time::Date;
use uuid::Uuid;

use crate::identite_cabinet::Vendeur;
use crate::mentions_facture::Acheteur;

/// Une ligne du tableau de la facture.
pub struct LignePdf<'a> {
    pub libelle: &'a str,
    pub debours: bool,
    pub montant_ht_centimes: i64,
}

pub struct DonneesPdf<'a> {
    pub cii_xml: &'a str,
    pub numero: i64,
    pub avoir: bool,
    /// Numéro de la facture corrigée, pour un avoir.
    pub reference_origine: Option<i64>,
    pub objet: Option<&'a str>,
    pub date_emission: Date,
    pub date_echeance: Date,
    pub vendeur: &'a Vendeur,
    pub acheteur: &'a Acheteur,
    pub lignes: &'a [LignePdf<'a>],
    pub taux_bp: i32,
    pub tva_centimes: i64,
    pub ttc_centimes: i64,
    pub deja_paye_centimes: i64,
}

/// Emplacements possibles du binaire Typst (env puis chemins usuels du dépôt / image).
pub fn chemin_typst() -> Option<PathBuf> {
    for cle in ["LEGALOS_TYPST", "TYPST"] {
        if let Ok(valeur) = std::env::var(cle) {
            let chemin = PathBuf::from(valeur);
            if chemin.is_file() {
                return Some(chemin);
            }
        }
    }
    let fixe = PathBuf::from("/usr/local/bin/typst");
    if fixe.is_file() {
        return Some(fixe);
    }
    Some(PathBuf::from("typst"))
}

fn euros(centimes: i64) -> String {
    let signe = if centimes < 0 { "-" } else { "" };
    let absolu = centimes.abs();
    format!("{signe}{},{:02}", absolu / 100, absolu % 100)
}

fn jour_mois_annee(date: Date) -> String {
    format!(
        "{:02}/{:02}/{:04}",
        date.day(),
        date.month() as u8,
        date.year()
    )
}

fn pourcentage(taux_bp: i32) -> String {
    if taux_bp % 100 == 0 {
        format!("{}", taux_bp / 100)
    } else {
        format!("{},{:02}", taux_bp / 100, taux_bp % 100)
    }
}

/// Données du modèle Typst : chaînes déjà formatées, dans l'ordre d'affichage.
fn donnees_modele(donnees: &DonneesPdf<'_>) -> serde_json::Value {
    let debours: i64 = donnees
        .lignes
        .iter()
        .filter(|l| l.debours)
        .map(|l| l.montant_ht_centimes)
        .sum();
    let taxable: i64 = donnees
        .lignes
        .iter()
        .filter(|l| !l.debours)
        .map(|l| l.montant_ht_centimes)
        .sum();
    let lignes: Vec<serde_json::Value> = donnees
        .lignes
        .iter()
        .map(|l| {
            json!({
                "libelle": l.libelle,
                "debours": l.debours,
                "montant": euros(l.montant_ht_centimes),
            })
        })
        .collect();
    let sorte = if donnees.avoir { "Avoir" } else { "Facture" };
    json!({
        "titre": format!("{sorte} n° {}", donnees.numero),
        "numero": donnees.numero.to_string(),
        "avoir": donnees.avoir,
        "reference_origine": donnees.reference_origine.map(|n| n.to_string()),
        "objet": donnees.objet,
        "annee": donnees.date_emission.year(),
        "mois": donnees.date_emission.month() as u8,
        "jour": donnees.date_emission.day(),
        "emission": jour_mois_annee(donnees.date_emission),
        "echeance": jour_mois_annee(donnees.date_echeance),
        "vendeur": {
            "nom": donnees.vendeur.denomination,
            "forme": donnees.vendeur.forme_juridique,
            "adresse": donnees.vendeur.adresse_ligne,
            "code_postal": donnees.vendeur.code_postal,
            "ville": donnees.vendeur.ville,
            "pays": donnees.vendeur.pays,
            "siren": donnees.vendeur.siren,
            "tva": donnees.vendeur.numero_tva,
        },
        "acheteur": {
            "nom": donnees.acheteur.nom,
            "adresse": donnees.acheteur.adresse.ligne,
            "code_postal": donnees.acheteur.adresse.code_postal,
            "ville": donnees.acheteur.adresse.ville,
            "pays": donnees.acheteur.adresse.pays,
            "siren": donnees.acheteur.siren,
            "tva": donnees.acheteur.numero_tva,
        },
        "lignes": lignes,
        "total_taxable": euros(taxable),
        "debours": (debours > 0).then(|| euros(debours)),
        "taux": pourcentage(donnees.taux_bp),
        "tva": euros(donnees.tva_centimes),
        "ttc": euros(donnees.ttc_centimes),
        "deja_paye": (donnees.deja_paye_centimes > 0).then(|| euros(donnees.deja_paye_centimes)),
        "reste": euros(donnees.ttc_centimes - donnees.deja_paye_centimes),
        "iban": donnees.vendeur.iban,
        "bic": donnees.vendeur.bic,
        "mentions_paiement": donnees.vendeur.mentions_paiement,
    })
}

/// Compile un PDF/A-3b avec `factur-x.xml` joint (modèle Typst du crate).
pub fn generer_pdf_a3b(donnees: &DonneesPdf<'_>) -> Result<Vec<u8>, String> {
    let typst = chemin_typst().ok_or_else(|| {
        "binaire Typst introuvable (LEGALOS_TYPST / TYPST / /usr/local/bin/typst)".to_owned()
    })?;
    let dir = std::env::temp_dir().join(format!("legalos-facturx-{}", Uuid::now_v7()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("répertoire temporaire : {e}"))?;
    let resultat = generer_dans(&typst, &dir, donnees);
    let _ = std::fs::remove_dir_all(&dir);
    resultat
}

fn generer_dans(typst: &Path, dir: &Path, donnees: &DonneesPdf<'_>) -> Result<Vec<u8>, String> {
    let xml_path = dir.join("factur-x.xml");
    std::fs::write(&xml_path, donnees.cii_xml).map_err(|e| format!("écriture CII : {e}"))?;
    let json_path = dir.join("donnees.json");
    let texte = serde_json::to_string(&donnees_modele(donnees))
        .map_err(|e| format!("données du modèle : {e}"))?;
    std::fs::write(&json_path, texte).map_err(|e| format!("écriture des données : {e}"))?;
    let typ_path = dir.join("facture.typ");
    std::fs::write(&typ_path, include_str!("../templates/facture.typ"))
        .map_err(|e| format!("écriture Typst : {e}"))?;
    let pdf_path = dir.join("facture.pdf");
    let sortie = Command::new(typst)
        .arg("compile")
        .arg("--pdf-standard")
        .arg("a-3b")
        .arg(&typ_path)
        .arg(&pdf_path)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("exécution Typst : {e}"))?;
    if !sortie.status.success() {
        let err = String::from_utf8_lossy(&sortie.stderr);
        return Err(format!("Typst a échoué : {err}"));
    }
    std::fs::read(&pdf_path).map_err(|e| format!("lecture PDF : {e}"))
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use time::Month;

    fn vendeur() -> Vendeur {
        Vendeur {
            denomination: "Cabinet Exemple #1 \"Test\"".into(),
            forme_juridique: "SELARL".into(),
            siren: "100000009".into(),
            numero_tva: "FR88100000009".into(),
            adresse_ligne: "1 rue de l'Exemple".into(),
            code_postal: "75001".into(),
            ville: "Paris".into(),
            pays: "FR".into(),
            iban: "FR1420041010050500013M02606".into(),
            bic: "PSSTFRPPXXX".into(),
            delai_paiement_jours: 30,
            mentions_paiement: Some("Pénalités de retard exigibles.".into()),
        }
    }

    fn acheteur() -> Acheteur {
        Acheteur {
            nom: "Client #{1} *Exemple*".into(),
            type_client: "particulier".into(),
            siren: None,
            numero_tva: None,
            adresse: crate::mentions_facture::Adresse {
                ligne: "2 rue d'Essai".into(),
                code_postal: "69002".into(),
                ville: "Lyon".into(),
                pays: "FR".into(),
            },
        }
    }

    #[test]
    fn euros_formate_les_centimes() {
        assert_eq!(euros(12_000), "120,00");
        assert_eq!(euros(-50), "-0,50");
    }

    #[test]
    fn les_donnees_du_modele_portent_les_valeurs_telles_quelles() {
        let lignes = [
            LignePdf {
                libelle: "Consultation #1 [x]",
                debours: false,
                montant_ht_centimes: 10_000,
            },
            LignePdf {
                libelle: "Droit de plaidoirie",
                debours: true,
                montant_ht_centimes: 1_300,
            },
        ];
        let v = vendeur();
        let a = acheteur();
        let emission = Date::from_calendar_date(2026, Month::December, 1).expect("date");
        let donnees = DonneesPdf {
            cii_xml: "<x/>",
            numero: 12,
            avoir: false,
            reference_origine: None,
            objet: Some("Dossier Exemple"),
            date_emission: emission,
            date_echeance: emission,
            vendeur: &v,
            acheteur: &a,
            lignes: &lignes,
            taux_bp: 2_000,
            tva_centimes: 2_000,
            ttc_centimes: 13_300,
            deja_paye_centimes: 0,
        };
        let modele = donnees_modele(&donnees);
        assert_eq!(modele["titre"], "Facture n° 12");
        assert_eq!(modele["emission"], "01/12/2026");
        assert_eq!(modele["vendeur"]["nom"], "Cabinet Exemple #1 \"Test\"");
        assert_eq!(modele["acheteur"]["nom"], "Client #{1} *Exemple*");
        assert_eq!(modele["lignes"][1]["libelle"], "Droit de plaidoirie");
        assert_eq!(modele["lignes"][1]["debours"], true);
        assert_eq!(modele["total_taxable"], "100,00");
        assert_eq!(modele["debours"], "13,00");
        assert_eq!(modele["taux"], "20");
        assert!(modele["deja_paye"].is_null());
        assert_eq!(modele["reste"], "133,00");
    }

    #[test]
    fn un_taux_non_entier_garde_ses_centiemes() {
        assert_eq!(pourcentage(550), "5,50");
        assert_eq!(pourcentage(2_000), "20");
    }
}
