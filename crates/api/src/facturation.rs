//! TVA en centimes. Taux en points de base : 2000 = 20,00 %.
//! Arrondi moitié vers le haut, à valider (docs/hypotheses-facturation.md).

use time::Date;

/// Montant HT d'une saisie de temps : (minutes × taux_centimes_heure) / 60.
/// Le taux vient des paramètres (client, dossier, intervenant), pas d'une constante F0.
pub fn ht_temps_centimes(minutes: i32, taux_centimes_heure: i64) -> Option<i64> {
    if minutes <= 0 || taux_centimes_heure <= 0 {
        return None;
    }
    Some(i64::from(minutes) * taux_centimes_heure / 60)
}

/// Origine du taux retenu (précédence PROVISOIRE commandement 10/10/2026).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrigineTauxHoraire {
    Saisie,
    IntervenantDossier,
    Dossier,
    Client,
    Intervenant,
    Cabinet,
}

/// Entrées brutes pour la résolution ; chaque Option est une portée éventuelle en centimes/heure.
#[derive(Debug, Clone, Copy, Default)]
pub struct EntreeTauxHoraire {
    pub saisi: Option<i64>,
    pub intervenant_dossier: Option<i64>,
    pub dossier: Option<i64>,
    pub client: Option<i64>,
    pub intervenant: Option<i64>,
    pub cabinet: Option<i64>,
}

fn taux_positif(valeur: Option<i64>) -> Option<i64> {
    valeur.filter(|&centimes| centimes > 0)
}

/// Précédence : saisie, intervenant sur le dossier, dossier, client, intervenant, cabinet.
pub fn resoudre_taux_horaire(entree: &EntreeTauxHoraire) -> Option<(i64, OrigineTauxHoraire)> {
    if let Some(c) = taux_positif(entree.saisi) {
        return Some((c, OrigineTauxHoraire::Saisie));
    }
    if let Some(c) = taux_positif(entree.intervenant_dossier) {
        return Some((c, OrigineTauxHoraire::IntervenantDossier));
    }
    if let Some(c) = taux_positif(entree.dossier) {
        return Some((c, OrigineTauxHoraire::Dossier));
    }
    if let Some(c) = taux_positif(entree.client) {
        return Some((c, OrigineTauxHoraire::Client));
    }
    if let Some(c) = taux_positif(entree.intervenant) {
        return Some((c, OrigineTauxHoraire::Intervenant));
    }
    if let Some(c) = taux_positif(entree.cabinet) {
        return Some((c, OrigineTauxHoraire::Cabinet));
    }
    None
}

/// HT hors temps : (quantité_milli × prix) / 1000, demi-centime vers le haut (+∞). F11.
pub fn ht_hors_temps_centimes(quantite_milli: i64, prix_unitaire_centimes: i64) -> Option<i64> {
    if quantite_milli == 0 {
        return None;
    }
    let produit = quantite_milli.checked_mul(prix_unitaire_centimes)?;
    // floor((produit + 500) / 1000) pour les positifs et négatifs (vers +∞).
    Some(div_euclid_vers_moins_infini(produit + 500, 1_000))
}

fn div_euclid_vers_moins_infini(numerateur: i64, denominateur: i64) -> i64 {
    // Équivalent de floor(n/d) pour d > 0.
    let q = numerateur / denominateur;
    let r = numerateur % denominateur;
    if r == 0 || numerateur >= 0 {
        q
    } else {
        q - 1
    }
}

/// Remise : montant toujours négatif.
pub fn ht_remise_centimes(quantite_milli: i64, prix_unitaire_centimes: i64) -> Option<i64> {
    let brut = ht_hors_temps_centimes(quantite_milli.abs(), prix_unitaire_centimes.abs())?;
    Some(-brut.abs())
}

pub fn tva_centimes(base_ht_centimes: i64, taux_bp: i32) -> i64 {
    let produit = base_ht_centimes * i64::from(taux_bp);
    (produit + 5_000) / 10_000
}

/// Une partie de la facture (vendeur ou acheteur) telle que figée à la validation.
pub struct PartieCii<'a> {
    pub nom: &'a str,
    /// Forme juridique (vendeur seulement) : information juridique complémentaire du vendeur.
    pub forme_juridique: Option<&'a str>,
    pub siren: Option<&'a str>,
    pub numero_tva: Option<&'a str>,
    pub adresse_ligne: &'a str,
    pub code_postal: &'a str,
    pub ville: &'a str,
    pub pays: &'a str,
}

/// Une ligne de facture, dans l'ordre d'affichage. Les débours sont hors base de TVA (F3).
pub struct LigneCii<'a> {
    pub libelle: &'a str,
    pub debours: bool,
    pub montant_ht_centimes: i64,
}

pub struct FactureCii<'a> {
    pub numero: i64,
    pub avoir: bool,
    pub acompte: bool,
    /// Numéro de la facture corrigée, pour un avoir.
    pub reference_origine: Option<i64>,
    pub date_emission: Date,
    pub date_echeance: Date,
    pub lignes: &'a [LigneCii<'a>],
    /// TVA et total TTC tels qu'enregistrés sur la facture (calculés une fois, à la création du brouillon).
    pub tva_centimes: i64,
    pub ttc_centimes: i64,
    pub taux_bp: i32,
    pub deja_paye_centimes: i64,
    pub vendeur: PartieCii<'a>,
    pub acheteur: PartieCii<'a>,
    pub iban: &'a str,
    pub bic: Option<&'a str>,
    pub mentions_paiement: Option<&'a str>,
}

impl FactureCii<'_> {
    /// Somme des lignes soumises à la TVA.
    pub fn base_taxable_centimes(&self) -> i64 {
        self.lignes
            .iter()
            .filter(|l| !l.debours)
            .map(|l| l.montant_ht_centimes)
            .sum()
    }

    /// Somme des débours.
    pub fn debours_centimes(&self) -> i64 {
        self.lignes
            .iter()
            .filter(|l| l.debours)
            .map(|l| l.montant_ht_centimes)
            .sum()
    }
}

/// Date au format CII 102 (AAAAMMJJ).
pub fn aaaammjj(date: Date) -> String {
    format!(
        "{:04}{:02}{:02}",
        date.year(),
        date.month() as u8,
        date.day()
    )
}

fn partie_xml(partie: &PartieCii<'_>) -> String {
    let forme = partie
        .forme_juridique
        .map(|f| format!("<ram:Description>{}</ram:Description>", echapper(f)))
        .unwrap_or_default();
    let siren = partie
        .siren
        .map(|s| {
            format!(
                "<ram:SpecifiedLegalOrganization><ram:ID schemeID=\"0002\">{}</ram:ID></ram:SpecifiedLegalOrganization>",
                echapper(s)
            )
        })
        .unwrap_or_default();
    let tva = partie
        .numero_tva
        .map(|t| {
            format!(
                "<ram:SpecifiedTaxRegistration><ram:ID schemeID=\"VA\">{}</ram:ID></ram:SpecifiedTaxRegistration>",
                echapper(t)
            )
        })
        .unwrap_or_default();
    format!(
        r#"<ram:Name>{nom}</ram:Name>
        {forme}
        {siren}
        <ram:PostalTradeAddress>
          <ram:PostcodeCode>{code_postal}</ram:PostcodeCode>
          <ram:LineOne>{ligne}</ram:LineOne>
          <ram:CityName>{ville}</ram:CityName>
          <ram:CountryID>{pays}</ram:CountryID>
        </ram:PostalTradeAddress>
        {tva}"#,
        nom = echapper(partie.nom),
        code_postal = echapper(partie.code_postal),
        ligne = echapper(partie.adresse_ligne),
        ville = echapper(partie.ville),
        pays = echapper(partie.pays),
    )
}

fn ligne_xml(rang: usize, ligne: &LigneCii<'_>, taux_bp: i32) -> String {
    let montant = montant(ligne.montant_ht_centimes);
    let taxe = if ligne.debours {
        "<ram:TypeCode>VAT</ram:TypeCode><ram:CategoryCode>E</ram:CategoryCode><ram:RateApplicablePercent>0</ram:RateApplicablePercent><ram:ExemptionReason>Débours</ram:ExemptionReason>".to_owned()
    } else if taux_bp == 0 {
        // F16 franchise en base : CategoryCode Z (exonéré) + motif art. 293 B.
        "<ram:TypeCode>VAT</ram:TypeCode><ram:CategoryCode>Z</ram:CategoryCode><ram:RateApplicablePercent>0</ram:RateApplicablePercent><ram:ExemptionReason>TVA non applicable, art. 293 B du CGI</ram:ExemptionReason>".to_owned()
    } else {
        format!(
            "<ram:TypeCode>VAT</ram:TypeCode><ram:CategoryCode>S</ram:CategoryCode><ram:RateApplicablePercent>{}</ram:RateApplicablePercent>",
            taux(taux_bp)
        )
    };
    format!(
        r#"    <ram:IncludedSupplyChainTradeLineItem>
      <ram:AssociatedDocumentLineDocument><ram:LineID>{rang}</ram:LineID></ram:AssociatedDocumentLineDocument>
      <ram:SpecifiedTradeProduct><ram:Name>{libelle}</ram:Name></ram:SpecifiedTradeProduct>
      <ram:SpecifiedLineTradeAgreement><ram:NetPriceProductTradePrice><ram:ChargeAmount>{montant}</ram:ChargeAmount></ram:NetPriceProductTradePrice></ram:SpecifiedLineTradeAgreement>
      <ram:SpecifiedLineTradeDelivery><ram:BilledQuantity unitCode="H87">1</ram:BilledQuantity></ram:SpecifiedLineTradeDelivery>
      <ram:SpecifiedLineTradeSettlement>
        <ram:ApplicableTradeTax>{taxe}</ram:ApplicableTradeTax>
        <ram:SpecifiedTradeSettlementLineMonetarySummation><ram:LineTotalAmount>{montant}</ram:LineTotalAmount></ram:SpecifiedTradeSettlementLineMonetarySummation>
      </ram:SpecifiedLineTradeSettlement>
    </ram:IncludedSupplyChainTradeLineItem>
"#,
        libelle = echapper(ligne.libelle),
    )
}

fn taux(taux_bp: i32) -> String {
    format!("{}.{:02}", taux_bp / 100, taux_bp % 100)
}

/// CII D16B, profil EN 16931. Tout vient des paramètres : aucune valeur n'est écrite ici (identités, adresses, IBAN,
/// dates, libellés). Deux appels avec les mêmes paramètres produisent le même texte à l'octet.
pub fn cii_en16931(facture: &FactureCii<'_>) -> String {
    let type_code = if facture.avoir {
        "381"
    } else if facture.acompte {
        "386"
    } else {
        "380"
    };
    let base_taxable = facture.base_taxable_centimes();
    let debours = facture.debours_centimes();
    let ht = montant(base_taxable);
    let tva = montant(facture.tva_centimes);
    let ttc = montant(facture.ttc_centimes);
    let taux_tva = taux(facture.taux_bp);
    let lignes: String = facture
        .lignes
        .iter()
        .enumerate()
        .map(|(i, l)| ligne_xml(i + 1, l, facture.taux_bp))
        .collect();
    let taxe_debours = if debours > 0 {
        format!(
            r#"<ram:ApplicableTradeTax><ram:CalculatedAmount>0.00</ram:CalculatedAmount><ram:TypeCode>VAT</ram:TypeCode><ram:ExemptionReason>Débours</ram:ExemptionReason><ram:BasisAmount>{}</ram:BasisAmount><ram:CategoryCode>E</ram:CategoryCode><ram:RateApplicablePercent>0</ram:RateApplicablePercent></ram:ApplicableTradeTax>"#,
            montant(debours)
        )
    } else {
        String::new()
    };
    let taxe_taxable = if base_taxable > 0 || debours == 0 {
        if facture.taux_bp == 0 {
            format!(
                r#"<ram:ApplicableTradeTax>
        <ram:CalculatedAmount>0.00</ram:CalculatedAmount>
        <ram:TypeCode>VAT</ram:TypeCode>
        <ram:ExemptionReason>TVA non applicable, art. 293 B du CGI</ram:ExemptionReason>
        <ram:BasisAmount>{ht}</ram:BasisAmount>
        <ram:CategoryCode>Z</ram:CategoryCode>
        <ram:RateApplicablePercent>0.00</ram:RateApplicablePercent>
      </ram:ApplicableTradeTax>"#
            )
        } else {
            format!(
                r#"<ram:ApplicableTradeTax>
        <ram:CalculatedAmount>{tva}</ram:CalculatedAmount>
        <ram:TypeCode>VAT</ram:TypeCode>
        <ram:BasisAmount>{ht}</ram:BasisAmount>
        <ram:CategoryCode>S</ram:CategoryCode>
        <ram:RateApplicablePercent>{taux_tva}</ram:RateApplicablePercent>
      </ram:ApplicableTradeTax>"#
            )
        }
    } else {
        String::new()
    };
    let ligne_totale = montant(base_taxable + debours);
    let deja_paye = montant(facture.deja_paye_centimes);
    let reste = montant(facture.ttc_centimes - facture.deja_paye_centimes);
    let reference_avoir = facture
        .reference_origine
        .map(|numero| {
            format!(
                "<ram:InvoiceReferencedDocument><ram:IssuerAssignedID>{numero}</ram:IssuerAssignedID></ram:InvoiceReferencedDocument>"
            )
        })
        .unwrap_or_default();
    let bic = facture
        .bic
        .map(|b| {
            format!(
                "<ram:PayeeSpecifiedCreditorFinancialInstitution><ram:BICID>{}</ram:BICID></ram:PayeeSpecifiedCreditorFinancialInstitution>",
                echapper(b)
            )
        })
        .unwrap_or_default();
    let conditions = facture
        .mentions_paiement
        .map(|m| format!("<ram:Description>{}</ram:Description>", echapper(m)))
        .unwrap_or_default();
    let vendeur = partie_xml(&facture.vendeur);
    let acheteur = partie_xml(&facture.acheteur);
    let emission = aaaammjj(facture.date_emission);
    let echeance = aaaammjj(facture.date_echeance);
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<rsm:CrossIndustryInvoice xmlns:rsm="urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100" xmlns:ram="urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100" xmlns:udt="urn:un:unece:uncefact:data:standard:UnqualifiedDataType:100">
  <rsm:ExchangedDocumentContext>
    <ram:GuidelineSpecifiedDocumentContextParameter>
      <ram:ID>urn:cen.eu:en16931:2017</ram:ID>
    </ram:GuidelineSpecifiedDocumentContextParameter>
  </rsm:ExchangedDocumentContext>
  <rsm:ExchangedDocument>
    <ram:ID>{numero}</ram:ID>
    <ram:TypeCode>{type_code}</ram:TypeCode>
    <ram:IssueDateTime>
      <udt:DateTimeString format="102">{emission}</udt:DateTimeString>
    </ram:IssueDateTime>
  </rsm:ExchangedDocument>
  <rsm:SupplyChainTradeTransaction>
{lignes}    <ram:ApplicableHeaderTradeAgreement>
      <ram:SellerTradeParty>
        {vendeur}
      </ram:SellerTradeParty>
      <ram:BuyerTradeParty>
        {acheteur}
      </ram:BuyerTradeParty>
    </ram:ApplicableHeaderTradeAgreement>
    <ram:ApplicableHeaderTradeDelivery>
      <ram:ActualDeliverySupplyChainEvent>
        <ram:OccurrenceDateTime>
          <udt:DateTimeString format="102">{emission}</udt:DateTimeString>
        </ram:OccurrenceDateTime>
      </ram:ActualDeliverySupplyChainEvent>
    </ram:ApplicableHeaderTradeDelivery>
    <ram:ApplicableHeaderTradeSettlement>
      <ram:InvoiceCurrencyCode>EUR</ram:InvoiceCurrencyCode>
      <ram:SpecifiedTradeSettlementPaymentMeans>
        <ram:TypeCode>30</ram:TypeCode>
        <ram:PayeePartyCreditorFinancialAccount>
          <ram:IBANID>{iban}</ram:IBANID>
        </ram:PayeePartyCreditorFinancialAccount>
        {bic}
      </ram:SpecifiedTradeSettlementPaymentMeans>
      {taxe_taxable}
      {taxe_debours}
      <ram:SpecifiedTradePaymentTerms>
        {conditions}
        <ram:DueDateDateTime>
          <udt:DateTimeString format="102">{echeance}</udt:DateTimeString>
        </ram:DueDateDateTime>
      </ram:SpecifiedTradePaymentTerms>
      <ram:SpecifiedTradeSettlementHeaderMonetarySummation>
        <ram:LineTotalAmount>{ligne_totale}</ram:LineTotalAmount>
        <ram:TaxBasisTotalAmount>{ligne_totale}</ram:TaxBasisTotalAmount>
        <ram:TaxTotalAmount currencyID="EUR">{tva}</ram:TaxTotalAmount>
        <ram:GrandTotalAmount>{ttc}</ram:GrandTotalAmount>
        <ram:TotalPrepaidAmount>{deja_paye}</ram:TotalPrepaidAmount>
        <ram:DuePayableAmount>{reste}</ram:DuePayableAmount>
      </ram:SpecifiedTradeSettlementHeaderMonetarySummation>
      {reference_avoir}
    </ram:ApplicableHeaderTradeSettlement>
  </rsm:SupplyChainTradeTransaction>
</rsm:CrossIndustryInvoice>
"#,
        numero = facture.numero,
        iban = echapper(facture.iban),
    )
}

fn montant(centimes: i64) -> String {
    let signe = if centimes < 0 { "-" } else { "" };
    let absolu = centimes.abs();
    format!("{signe}{}.{:02}", absolu / 100, absolu % 100)
}

fn echapper(texte: &str) -> String {
    texte
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::{
        aaaammjj, cii_en16931, ht_hors_temps_centimes, ht_remise_centimes, ht_temps_centimes,
        resoudre_taux_horaire, tva_centimes, EntreeTauxHoraire, FactureCii, LigneCii,
        OrigineTauxHoraire, PartieCii,
    };
    use time::{Date, Month};

    fn jour(annee: i32, mois: Month, jour: u8) -> Date {
        Date::from_calendar_date(annee, mois, jour).expect("date valide")
    }

    #[test]
    fn ht_temps_utilise_le_taux_parametre() {
        assert_eq!(ht_temps_centimes(60, 6_000), Some(6_000));
        assert_eq!(ht_temps_centimes(30, 12_000), Some(6_000));
        assert_eq!(ht_temps_centimes(0, 6_000), None);
    }

    #[test]
    fn precedance_taux_horaire_cinq_niveaux_et_saisie() {
        // Valeurs attendues écrites à la main (centimes/heure).
        let complet = EntreeTauxHoraire {
            saisi: Some(12_000),
            intervenant_dossier: Some(28_000),
            dossier: Some(25_000),
            client: Some(22_000),
            intervenant: Some(20_000),
            cabinet: Some(15_000),
        };
        assert_eq!(
            resoudre_taux_horaire(&complet),
            Some((12_000, OrigineTauxHoraire::Saisie))
        );
        assert_eq!(
            resoudre_taux_horaire(&EntreeTauxHoraire {
                saisi: None,
                ..complet
            }),
            Some((28_000, OrigineTauxHoraire::IntervenantDossier))
        );
        assert_eq!(
            resoudre_taux_horaire(&EntreeTauxHoraire {
                saisi: None,
                intervenant_dossier: None,
                ..complet
            }),
            Some((25_000, OrigineTauxHoraire::Dossier))
        );
        assert_eq!(
            resoudre_taux_horaire(&EntreeTauxHoraire {
                saisi: None,
                intervenant_dossier: None,
                dossier: None,
                ..complet
            }),
            Some((22_000, OrigineTauxHoraire::Client))
        );
        assert_eq!(
            resoudre_taux_horaire(&EntreeTauxHoraire {
                saisi: None,
                intervenant_dossier: None,
                dossier: None,
                client: None,
                ..complet
            }),
            Some((20_000, OrigineTauxHoraire::Intervenant))
        );
        assert_eq!(
            resoudre_taux_horaire(&EntreeTauxHoraire {
                saisi: None,
                intervenant_dossier: None,
                dossier: None,
                client: None,
                intervenant: None,
                cabinet: Some(15_000),
            }),
            Some((15_000, OrigineTauxHoraire::Cabinet))
        );
        assert_eq!(resoudre_taux_horaire(&EntreeTauxHoraire::default()), None);
        assert_eq!(
            resoudre_taux_horaire(&EntreeTauxHoraire {
                saisi: Some(0),
                intervenant_dossier: Some(-1),
                dossier: Some(25_000),
                ..EntreeTauxHoraire::default()
            }),
            Some((25_000, OrigineTauxHoraire::Dossier))
        );
    }

    #[test]
    fn ht_hors_temps_f11_demi_centime_vers_le_haut() {
        assert_eq!(ht_hors_temps_centimes(240_000, 15), Some(3_600));
        assert_eq!(ht_hors_temps_centimes(1_005, 100), Some(101));
        assert_eq!(ht_hors_temps_centimes(500, 1), Some(1));
        assert_eq!(ht_hors_temps_centimes(0, 100), None);
        assert_eq!(ht_remise_centimes(1_000, 5_000), Some(-5_000));
    }

    #[test]
    fn vingt_pourcent_juste() {
        assert_eq!(tva_centimes(10_000, 2_000), 2_000);
    }

    #[test]
    fn arrondi_vers_le_bas_sous_la_moitie() {
        assert_eq!(tva_centimes(1_001, 2_000), 200);
    }

    #[test]
    fn arrondi_moitie_vers_le_haut() {
        assert_eq!(tva_centimes(1_003, 2_000), 201);
    }

    #[test]
    fn la_date_cii_est_au_format_102() {
        assert_eq!(aaaammjj(jour(2027, Month::January, 5)), "20270105");
    }

    const LIGNES: [LigneCii<'static>; 1] = [LigneCii {
        libelle: "Honoraires de consultation",
        debours: false,
        montant_ht_centimes: 10_000,
    }];

    fn vendeur() -> PartieCii<'static> {
        PartieCii {
            nom: "Cabinet Exemple & Associés",
            forme_juridique: Some("SELARL"),
            siren: Some("100000009"),
            numero_tva: Some("FR88100000009"),
            adresse_ligne: "1 rue de l'Exemple",
            code_postal: "75001",
            ville: "Paris",
            pays: "FR",
        }
    }

    fn acheteur(professionnel: bool) -> PartieCii<'static> {
        PartieCii {
            nom: "Client Exemple",
            forme_juridique: None,
            siren: professionnel.then_some("100000017"),
            numero_tva: professionnel.then_some("FR15100000017"),
            adresse_ligne: "2 rue d'Essai",
            code_postal: "69002",
            ville: "Lyon",
            pays: "FR",
        }
    }

    fn base(lignes: &'static [LigneCii<'static>]) -> FactureCii<'static> {
        FactureCii {
            numero: 1,
            avoir: false,
            acompte: false,
            reference_origine: None,
            date_emission: jour(2026, Month::September, 25),
            date_echeance: jour(2026, Month::October, 25),
            lignes,
            tva_centimes: 2_000,
            ttc_centimes: 12_000,
            taux_bp: 2_000,
            deja_paye_centimes: 0,
            vendeur: vendeur(),
            acheteur: acheteur(true),
            iban: "FR1420041010050500013M02606",
            bic: Some("PSSTFRPPXXX"),
            mentions_paiement: None,
        }
    }

    #[test]
    fn cii_contient_le_total() {
        let xml = cii_en16931(&base(&LIGNES));
        assert!(xml.contains("<ram:GrandTotalAmount>120.00</ram:GrandTotalAmount>"));
        assert!(xml.contains("urn:cen.eu:en16931:2017"));
        let chemin =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/facture-cii.xml");
        assert!(std::fs::write(chemin, &xml).is_ok());
    }

    #[test]
    fn le_cii_reprend_chaque_valeur_des_parametres() {
        let xml = cii_en16931(&base(&LIGNES));
        for attendu in [
            "<ram:ID>1</ram:ID>",
            "Cabinet Exemple &amp; Associés",
            "<ram:Description>SELARL</ram:Description>",
            "<ram:ID schemeID=\"0002\">100000009</ram:ID>",
            "<ram:ID schemeID=\"VA\">FR88100000009</ram:ID>",
            "<ram:LineOne>1 rue de l'Exemple</ram:LineOne>",
            "<ram:Name>Client Exemple</ram:Name>",
            "<ram:ID schemeID=\"0002\">100000017</ram:ID>",
            "<ram:ID schemeID=\"VA\">FR15100000017</ram:ID>",
            "<ram:CityName>Lyon</ram:CityName>",
            "<ram:IBANID>FR1420041010050500013M02606</ram:IBANID>",
            "<ram:BICID>PSSTFRPPXXX</ram:BICID>",
            "<udt:DateTimeString format=\"102\">20260925</udt:DateTimeString>",
            "<udt:DateTimeString format=\"102\">20261025</udt:DateTimeString>",
            "<ram:Name>Honoraires de consultation</ram:Name>",
        ] {
            assert!(xml.contains(attendu), "absent : {attendu}\n{xml}");
        }
        for interdit in [
            "123456789",
            "fictif",
            "Fictif",
            "FR7630006000011234567890189",
        ] {
            assert!(!xml.contains(interdit), "valeur d'amorçage : {interdit}");
        }
        assert_eq!(xml, cii_en16931(&base(&LIGNES)), "même entrée, même texte");
    }

    #[test]
    fn un_particulier_ne_porte_ni_siren_ni_tva() {
        let mut facture = base(&LIGNES);
        facture.acheteur = acheteur(false);
        let xml = cii_en16931(&facture);
        assert!(!xml.contains("100000017"));
        assert!(!xml.contains("FR15100000017"));
        assert!(xml.contains("<ram:Name>Client Exemple</ram:Name>"));
    }

    #[test]
    fn chaque_ligne_a_son_libelle_et_les_debours_sont_hors_tva() {
        static LIGNES_DEBOURS: [LigneCii<'static>; 3] = [
            LigneCii {
                libelle: "Rédaction de conclusions",
                debours: false,
                montant_ht_centimes: 10_000,
            },
            LigneCii {
                libelle: "Frais de dossier",
                debours: false,
                montant_ht_centimes: 2_500,
            },
            LigneCii {
                libelle: "Droit de plaidoirie",
                debours: true,
                montant_ht_centimes: 1_300,
            },
        ];
        let mut facture = base(&LIGNES_DEBOURS);
        facture.tva_centimes = 2_500;
        facture.ttc_centimes = 15_800;
        let xml = cii_en16931(&facture);
        for libelle in [
            "Rédaction de conclusions",
            "Frais de dossier",
            "Droit de plaidoirie",
        ] {
            assert!(
                xml.contains(&format!("<ram:Name>{libelle}</ram:Name>")),
                "{libelle}"
            );
        }
        assert!(xml.contains("<ram:LineID>3</ram:LineID>"));
        assert!(!xml.contains("Débours fictifs"));
        assert!(xml.contains("<ram:BasisAmount>125.00</ram:BasisAmount>"));
        assert!(xml.contains("<ram:BasisAmount>13.00</ram:BasisAmount>"));
        assert!(xml.contains("<ram:TaxBasisTotalAmount>138.00</ram:TaxBasisTotalAmount>"));
        assert!(xml.contains("<ram:GrandTotalAmount>158.00</ram:GrandTotalAmount>"));
    }

    #[test]
    fn un_avoir_cite_le_numero_de_la_facture_corrigee() {
        let mut facture = base(&LIGNES);
        facture.avoir = true;
        facture.numero = 7;
        facture.reference_origine = Some(4);
        let xml = cii_en16931(&facture);
        assert!(xml.contains("<ram:TypeCode>381</ram:TypeCode>"));
        assert!(xml.contains("<ram:IssuerAssignedID>4</ram:IssuerAssignedID>"));
        assert!(!xml.contains("<ram:IssuerAssignedID>1</ram:IssuerAssignedID>"));
    }

    #[test]
    fn ecrire_jeu_cahier() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/jeu");
        assert!(std::fs::create_dir_all(&dir).is_ok());
        static DEBOURS: [LigneCii<'static>; 2] = [
            LigneCii {
                libelle: "Honoraires de consultation",
                debours: false,
                montant_ht_centimes: 10_000,
            },
            LigneCii {
                libelle: "Droit de plaidoirie",
                debours: true,
                montant_ht_centimes: 1_000,
            },
        ];
        let professionnel = base(&LIGNES);
        let mut particulier = base(&LIGNES);
        particulier.acheteur = acheteur(false);
        let mut avoir = base(&LIGNES);
        avoir.avoir = true;
        avoir.numero = 2;
        avoir.reference_origine = Some(1);
        let mut acompte = base(&LIGNES);
        acompte.acompte = true;
        let mut debours = base(&DEBOURS);
        debours.ttc_centimes = 13_000;
        let mut partiel = base(&LIGNES);
        partiel.deja_paye_centimes = 6_000;
        let cas = [
            ("professionnel", professionnel),
            ("particulier", particulier),
            ("avoir", avoir),
            ("acompte", acompte),
            ("debours", debours),
            ("paiement-partiel", partiel),
        ];
        for (nom, facture) in cas {
            let xml = cii_en16931(&facture);
            assert!(std::fs::write(dir.join(format!("{nom}.xml")), xml).is_ok());
        }
    }
}
