//! Mentions d'une facture figées à la validation : vendeur (identité du cabinet), acheteur (fiche du client),
//! date d'émission (date civile, heure de Paris) et échéance.
//!
//! Rien n'est écrit en dur ni déduit : une mention obligatoire absente refuse la validation, avec un message en
//! français qui nomme les champs manquants (jamais le nom du client : aucun contenu personnel dans une erreur).
//! Une fois figées, les copies sont relues pour toute régénération du PDF et du CII (docs/hypotheses-facturation.md,
//! F14 et F15).

use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgExecutor};
use time::{Date, Duration, OffsetDateTime};
use uuid::Uuid;

use crate::error::ApiError;
use crate::identifiants::verifier_siren_tva;
use crate::identite_cabinet::{message_champs_manquants, IdentiteCabinet, Vendeur};

pub const LIBELLE_ADRESSE: &str =
    "adresse de facturation (numéro et rue, puis code postal et ville)";

/// Adresse postale décomposée, telle que le CII et le PDF la portent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Adresse {
    pub ligne: String,
    pub code_postal: String,
    pub ville: String,
    /// Code pays à deux lettres.
    pub pays: String,
}

/// Acheteur figé à la validation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Acheteur {
    pub nom: String,
    /// `professionnel`, `particulier` ou `etranger`.
    pub type_client: String,
    pub siren: Option<String>,
    pub numero_tva: Option<String>,
    pub adresse: Adresse,
}

/// Les deux identités et les règlements connus, tels qu'ils étaient à la validation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MentionsFigees {
    pub vendeur: Vendeur,
    pub acheteur: Acheteur,
    pub deja_paye_centimes: i64,
}

/// Adresse de la fiche, avec le pays de la coordonnée s'il est renseigné.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdresseBrute {
    pub valeur: String,
    pub pays: Option<String>,
}

/// Ce que la fiche du client apporte à la facture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FicheClient {
    pub nom: String,
    pub prenoms: Option<String>,
    pub siren: Option<String>,
    pub numero_tva: Option<String>,
    pub type_client: String,
    pub archivee: bool,
    /// Adresse de facturation, à défaut siège, puis domicile.
    pub adresse: Option<AdresseBrute>,
}

const LONGUEUR_LIGNE: usize = 300;
const LONGUEUR_VILLE: usize = 100;

/// Code pays à deux lettres : un code déjà à deux lettres, ou « France ».
fn code_pays(texte: &str) -> Option<String> {
    let rogne = texte.trim();
    if rogne.chars().count() == 2 && rogne.chars().all(|c| c.is_ascii_alphabetic()) {
        return Some(rogne.to_ascii_uppercase());
    }
    rogne
        .eq_ignore_ascii_case("france")
        .then(|| "FR".to_owned())
}

fn nettoyer(texte: &str) -> String {
    texte
        .trim_matches(|c: char| c.is_whitespace() || c == ',')
        .to_owned()
}

/// Décompose une adresse saisie en texte libre : rue, code postal, ville, pays.
///
/// - France (pays absent ou « FR ») : le dernier groupe de cinq chiffres suivi d'une ville est le code postal ;
///   ce qui précède est la ligne d'adresse. « 20 avenue de Ségur 75007 Paris » et « 20 avenue de Ségur » puis
///   « 75007 Paris » sur deux lignes donnent le même résultat ; un « France » final est retiré.
/// - Autre pays (code à deux lettres ou nom connu) : la dernière ligne est « code ville », le code étant un seul
///   mot qui porte un chiffre.
///
/// `None` quand l'adresse ne se décompose pas : la validation est alors refusée, rien n'est deviné.
pub fn analyser_adresse(brut: &str, pays: Option<&str>) -> Option<Adresse> {
    let pays_demande = match pays.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => Some(code_pays(p)?),
        None => None,
    };
    let mut lignes: Vec<String> = brut
        .split(['\n', '\r'])
        .map(nettoyer)
        .filter(|l| !l.is_empty())
        .collect();
    let mut pays_final = pays_demande;
    if let Some(derniere) = lignes.last() {
        if let Some(code) = code_pays(derniere) {
            if lignes.len() > 1 {
                pays_final.get_or_insert(code);
                lignes.pop();
            }
        }
    }
    if lignes.is_empty() {
        return None;
    }
    let (ligne, code_postal, ville_brute) = if pays_final.as_deref().map_or(true, |p| p == "FR") {
        decomposer_france(&lignes.join(", "))?
    } else {
        decomposer_etranger(&lignes)?
    };
    let mut ville = nettoyer(&ville_brute);
    let mut pays_adresse = pays_final;
    if let Some((avant, apres)) = ville.rsplit_once(',') {
        if let Some(code) = code_pays(apres) {
            pays_adresse.get_or_insert(code);
            ville = nettoyer(avant);
        }
    }
    let ligne = nettoyer(&ligne);
    if ligne.is_empty()
        || ville.is_empty()
        || ligne.chars().count() > LONGUEUR_LIGNE
        || ville.chars().count() > LONGUEUR_VILLE
    {
        return None;
    }
    Some(Adresse {
        ligne,
        code_postal,
        ville,
        pays: pays_adresse.unwrap_or_else(|| "FR".to_owned()),
    })
}

fn decomposer_france(texte: &str) -> Option<(String, String, String)> {
    let mots: Vec<&str> = texte.split_whitespace().collect();
    let position = (1..mots.len().saturating_sub(1)).rev().find(|&i| {
        let mot = mots[i].trim_matches(',');
        mot.len() == 5 && mot.bytes().all(|c| c.is_ascii_digit())
    })?;
    Some((
        mots[..position].join(" "),
        mots[position].trim_matches(',').to_owned(),
        mots[position + 1..].join(" "),
    ))
}

fn decomposer_etranger(lignes: &[String]) -> Option<(String, String, String)> {
    let derniere = lignes.last()?;
    let (code, ville) = derniere.split_once(char::is_whitespace)?;
    let code = code.trim_matches(',');
    let plausible = (3..=10).contains(&code.len())
        && code.bytes().any(|c| c.is_ascii_digit())
        && code.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-');
    if !plausible || lignes.len() < 2 {
        return None;
    }
    Some((
        lignes[..lignes.len() - 1].join(", "),
        code.to_owned(),
        ville.trim().to_owned(),
    ))
}

fn chiffres_et_lettres(valeur: &str) -> String {
    valeur
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_uppercase()
}

fn message_fiche_a_completer(manques: &[&str]) -> String {
    format!(
        "Facture non validée : la fiche du client est à compléter dans l'annuaire : {}.",
        manques.join(", ")
    )
}

/// L'acheteur d'une facture d'après la fiche du client, ou le refus qui nomme ce qui manque.
///
/// Professionnel : dénomination, adresse, SIREN et n° de TVA. Particulier : nom et adresse, jamais de n° de TVA.
/// Client étranger : nom et adresse, n° de TVA repris s'il est saisi.
pub fn acheteur_depuis_fiche(
    fiche: &FicheClient,
    type_client_facture: &str,
) -> Result<Acheteur, ApiError> {
    if fiche.archivee {
        return Err(ApiError::bad_request(
            "Facture non validée : la fiche du client est retirée de l'annuaire.",
        ));
    }
    if fiche.type_client != type_client_facture {
        return Err(ApiError::bad_request(
            "Facture non validée : le type de client de la facture ne correspond pas à celui de la fiche du client.",
        ));
    }
    let mut manques: Vec<&str> = Vec::new();
    let nom = match fiche
        .prenoms
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        Some(prenoms) => format!("{prenoms} {}", fiche.nom.trim()),
        None => fiche.nom.trim().to_owned(),
    };
    if fiche.nom.trim().is_empty() {
        manques.push("nom ou dénomination");
    }
    let adresse = fiche
        .adresse
        .as_ref()
        .and_then(|a| analyser_adresse(&a.valeur, a.pays.as_deref()));
    if adresse.is_none() {
        manques.push(LIBELLE_ADRESSE);
    }
    let siren = fiche
        .siren
        .as_deref()
        .map(chiffres_et_lettres)
        .filter(|s| !s.is_empty());
    let tva = fiche
        .numero_tva
        .as_deref()
        .map(chiffres_et_lettres)
        .filter(|t| !t.is_empty());
    let (siren_facture, tva_facture) = match type_client_facture {
        "professionnel" => {
            let siren_valide = match siren.as_deref() {
                None => {
                    manques.push("SIREN");
                    None
                }
                Some(s) if verifier_siren_tva(Some(s), None).is_err() => {
                    manques.push("SIREN valide");
                    None
                }
                Some(s) => Some(s),
            };
            match tva.as_deref() {
                None => manques.push("numéro de TVA intracommunautaire"),
                Some(t) if verifier_siren_tva(siren_valide, Some(t)).is_err() => {
                    manques.push("numéro de TVA intracommunautaire valide");
                }
                Some(_) => {}
            }
            (siren, tva)
        }
        "etranger" => {
            if verifier_siren_tva(None, tva.as_deref()).is_err() {
                manques.push("numéro de TVA valide");
            }
            (None, tva)
        }
        _ => (None, None),
    };
    if !manques.is_empty() {
        return Err(ApiError::bad_request(message_fiche_a_completer(&manques)));
    }
    let Some(adresse) = adresse else {
        return Err(ApiError::bad_request(message_fiche_a_completer(&[
            LIBELLE_ADRESSE,
        ])));
    };
    Ok(Acheteur {
        nom,
        type_client: type_client_facture.to_owned(),
        siren: siren_facture,
        numero_tva: tva_facture,
        adresse,
    })
}

/// Fiche du client avec son adresse de facturation (à défaut siège, puis domicile ; principale d'abord).
pub async fn charger_fiche_client(
    conn: &mut PgConnection,
    cabinet_id: Uuid,
    contact_id: Uuid,
) -> Result<FicheClient, ApiError> {
    let ligne = sqlx::query_as::<
        _,
        (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            String,
            bool,
        ),
    >(
        r#"
        SELECT nom, prenoms, siren, numero_tva, type_client, archivee
        FROM contacts WHERE id = $1 AND cabinet_id = $2
        "#,
    )
    .bind(contact_id)
    .bind(cabinet_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("lecture de la fiche du client"))?
    .ok_or_else(|| ApiError::not_found("Contact introuvable"))?;
    let adresse = sqlx::query_as::<_, (String, Option<String>)>(
        r#"
        SELECT valeur, pays FROM contact_coordonnees
        WHERE contact_id = $1 AND cabinet_id = $2 AND genre = 'adresse'
          AND usage IN ('facturation', 'siege', 'domicile')
        ORDER BY CASE usage WHEN 'facturation' THEN 0 WHEN 'siege' THEN 1 ELSE 2 END,
                 principale DESC, cree_le, id
        LIMIT 1
        "#,
    )
    .bind(contact_id)
    .bind(cabinet_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("lecture de l'adresse du client"))?
    .map(|(valeur, pays)| AdresseBrute { valeur, pays });
    Ok(FicheClient {
        nom: ligne.0,
        prenoms: ligne.1,
        siren: ligne.2,
        numero_tva: ligne.3,
        type_client: ligne.4,
        archivee: ligne.5,
        adresse,
    })
}

/// Le client d'un dossier : l'unique intervenant de qualité « client » dont la fiche n'est pas retirée.
pub async fn client_du_dossier(
    conn: &mut PgConnection,
    cabinet_id: Uuid,
    dossier_id: Uuid,
) -> Result<Uuid, ApiError> {
    let clients = sqlx::query_scalar::<_, Uuid>(
        r#"
        SELECT DISTINCT i.contact_id
        FROM dossier_intervenants i
        JOIN qualites q ON q.id = i.qualite_id
        JOIN contacts c ON c.id = i.contact_id
        WHERE i.dossier_id = $1 AND i.cabinet_id = $2 AND q.code = 'client' AND NOT c.archivee
        "#,
    )
    .bind(dossier_id)
    .bind(cabinet_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|_| ApiError::internal("lecture du client du dossier"))?;
    match clients.as_slice() {
        [un] => Ok(*un),
        [] => Err(ApiError::bad_request(
            "Facture non validée : aucun client n'est désigné sur le dossier. Ajoutez-le comme intervenant avec la qualité « client », ou choisissez-le sur la facture.",
        )),
        _ => Err(ApiError::bad_request(
            "Facture non validée : plusieurs clients sont désignés sur le dossier. Choisissez celui de la facture.",
        )),
    }
}

/// Vendeur d'après l'identité du cabinet ; refus nommant les champs manquants.
pub async fn vendeur_du_cabinet(
    conn: &mut PgConnection,
    cabinet_id: Uuid,
) -> Result<Vendeur, ApiError> {
    let identite = IdentiteCabinet::lire(&mut *conn, cabinet_id).await?;
    let manquants = identite.champs_manquants();
    if !manquants.is_empty() {
        return Err(ApiError::bad_request(message_champs_manquants(&manquants)));
    }
    identite
        .vendeur()
        .ok_or_else(|| ApiError::internal("identité du cabinet incohérente"))
}

/// Date civile de l'instant à Paris (base de fuseaux de PostgreSQL, qui suit les changements d'heure).
pub async fn date_paris<'e, E>(executeur: E, instant: OffsetDateTime) -> Result<Date, ApiError>
where
    E: PgExecutor<'e>,
{
    sqlx::query_scalar::<_, Date>("SELECT ($1::timestamptz AT TIME ZONE 'Europe/Paris')::date")
        .bind(instant)
        .fetch_one(executeur)
        .await
        .map_err(|_| ApiError::internal("date d'émission"))
}

/// Échéance : date d'émission plus le délai de paiement du cabinet.
pub fn echeance(emission: Date, delai_jours: i32) -> Result<Date, ApiError> {
    emission
        .checked_add(Duration::days(i64::from(delai_jours)))
        .ok_or_else(|| ApiError::internal("échéance hors limites"))
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use time::Month;

    fn fiche(type_client: &str) -> FicheClient {
        FicheClient {
            nom: "Société Exemple".into(),
            prenoms: None,
            siren: Some("100000017".into()),
            numero_tva: Some("FR15100000017".into()),
            type_client: type_client.into(),
            archivee: false,
            adresse: Some(AdresseBrute {
                valeur: "2 rue d'Essai\n69002 Lyon".into(),
                pays: None,
            }),
        }
    }

    fn message(r: Result<Acheteur, ApiError>) -> String {
        match r {
            Ok(_) => String::new(),
            Err(e) => {
                assert_eq!(e.status().as_u16(), 400);
                format!("{e:?}")
            }
        }
    }

    #[test]
    fn adresse_en_une_ligne_ou_deux() {
        let attendue = Adresse {
            ligne: "20 avenue de Ségur".into(),
            code_postal: "75007".into(),
            ville: "Paris".into(),
            pays: "FR".into(),
        };
        assert_eq!(
            analyser_adresse("20 avenue de Ségur 75007 Paris", None),
            Some(attendue.clone())
        );
        assert_eq!(
            analyser_adresse("20 avenue de Ségur\n75007 Paris", None),
            Some(attendue.clone())
        );
        assert_eq!(
            analyser_adresse("20 avenue de Ségur,\r\n75007 Paris\r\nFrance", None),
            Some(attendue.clone())
        );
        assert_eq!(
            analyser_adresse("20 avenue de Ségur, 75007 Paris, France", None),
            Some(attendue)
        );
        let composee = analyser_adresse(
            "Bâtiment B\n12 rue des Fleurs\n44000 Nantes Cedex",
            Some("fr"),
        )
        .expect("adresse");
        assert_eq!(composee.ligne, "Bâtiment B, 12 rue des Fleurs");
        assert_eq!(composee.ville, "Nantes Cedex");
    }

    #[test]
    fn adresse_indecomposable_refusee() {
        for brut in [
            "",
            "   ",
            "Lyon",
            "2 rue d'Essai Lyon",
            "75002 Lyon",
            "2 rue d'Essai 7500 Lyon",
            "2 rue d'Essai 75002",
        ] {
            assert_eq!(analyser_adresse(brut, None), None, "{brut:?}");
        }
        assert_eq!(
            analyser_adresse("2 rue d'Essai 69002 Lyon", Some("Atlantide")),
            None
        );
    }

    #[test]
    fn adresse_etrangere_avec_pays() {
        let a = analyser_adresse("Rue Neuve 1\n1000 Bruxelles", Some("BE")).expect("adresse belge");
        assert_eq!(
            (
                a.ligne.as_str(),
                a.code_postal.as_str(),
                a.ville.as_str(),
                a.pays.as_str()
            ),
            ("Rue Neuve 1", "1000", "Bruxelles", "BE")
        );
        assert_eq!(
            analyser_adresse("Rue Neuve 1 Bruxelles", Some("BE")),
            None,
            "pas de code postal"
        );
        assert_eq!(
            analyser_adresse("1000 Bruxelles", Some("BE")),
            None,
            "pas de rue"
        );
    }

    #[test]
    fn un_professionnel_complet_donne_un_acheteur() {
        let acheteur =
            acheteur_depuis_fiche(&fiche("professionnel"), "professionnel").expect("acheteur");
        assert_eq!(acheteur.nom, "Société Exemple");
        assert_eq!(acheteur.siren.as_deref(), Some("100000017"));
        assert_eq!(acheteur.numero_tva.as_deref(), Some("FR15100000017"));
        assert_eq!(acheteur.adresse.code_postal, "69002");
    }

    #[test]
    fn un_professionnel_sans_tva_ou_sans_siren_est_refuse() {
        let mut f = fiche("professionnel");
        f.numero_tva = None;
        let m = message(acheteur_depuis_fiche(&f, "professionnel"));
        assert!(m.contains("numéro de TVA intracommunautaire"), "{m}");
        assert!(!m.contains("SIREN"), "{m}");
        let mut f = fiche("professionnel");
        f.siren = None;
        f.numero_tva = None;
        f.adresse = None;
        let m = message(acheteur_depuis_fiche(&f, "professionnel"));
        for champ in ["SIREN", "numéro de TVA", "adresse de facturation"] {
            assert!(m.contains(champ), "{champ} dans {m}");
        }
        assert!(
            !m.contains("Exemple"),
            "aucun nom de client dans l'erreur : {m}"
        );
        let mut f = fiche("professionnel");
        f.numero_tva = Some("FR00100000017".into());
        let m = message(acheteur_depuis_fiche(&f, "professionnel"));
        assert!(m.contains("TVA"), "{m}");
    }

    #[test]
    fn un_particulier_ne_porte_pas_de_tva() {
        let mut f = fiche("particulier");
        f.nature_physique();
        let acheteur = acheteur_depuis_fiche(&f, "particulier").expect("acheteur");
        assert_eq!(acheteur.nom, "Camille Martin");
        assert_eq!(acheteur.siren, None);
        assert_eq!(acheteur.numero_tva, None);
        f.adresse = Some(AdresseBrute {
            valeur: "sans code postal".into(),
            pays: None,
        });
        let m = message(acheteur_depuis_fiche(&f, "particulier"));
        assert!(m.contains("adresse de facturation"), "{m}");
    }

    #[test]
    fn un_client_etranger_garde_sa_tva_s_il_en_a_une() {
        let mut f = fiche("etranger");
        f.siren = None;
        f.numero_tva = Some("BE0123456749".into());
        f.adresse = Some(AdresseBrute {
            valeur: "Rue Neuve 1\n1000 Bruxelles".into(),
            pays: Some("BE".into()),
        });
        let acheteur = acheteur_depuis_fiche(&f, "etranger").expect("acheteur");
        assert_eq!(acheteur.numero_tva.as_deref(), Some("BE0123456749"));
        assert_eq!(acheteur.adresse.pays, "BE");
    }

    #[test]
    fn type_de_client_discordant_ou_fiche_retiree_refuses() {
        let m = message(acheteur_depuis_fiche(
            &fiche("professionnel"),
            "particulier",
        ));
        assert!(m.contains("type de client"), "{m}");
        let mut f = fiche("professionnel");
        f.archivee = true;
        let m = message(acheteur_depuis_fiche(&f, "professionnel"));
        assert!(m.contains("retirée"), "{m}");
    }

    #[test]
    fn l_echeance_suit_le_delai_du_cabinet() {
        let emission = Date::from_calendar_date(2026, Month::December, 31).expect("date");
        let e = echeance(emission, 30).expect("échéance");
        assert_eq!((e.year(), e.month() as u8, e.day()), (2027, 1, 30));
        assert_eq!(echeance(emission, 0).expect("échéance"), emission);
    }

    impl FicheClient {
        fn nature_physique(&mut self) {
            self.nom = "Martin".into();
            self.prenoms = Some("Camille".into());
            self.siren = None;
            self.numero_tva = Some("FR15100000017".into());
        }
    }
}
