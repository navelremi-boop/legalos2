//! Annuaire de l'administration (DILA / Service-Public.fr).
//! L'instance seule interroge l'API ; le poste ne la contacte jamais.
//! URL, licence, types et date : `docs/versions.md`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use crate::error::ApiError;

pub const URL_CATALOGUE: &str = "https://api-lannuaire.service-public.fr/api/explore/v2.1/catalog/datasets/api-lannuaire-administration";
pub const DELAI_SECONDES: u64 = 30;
const PAGE: u32 = 100;

const MSG_INDISPONIBLE: &str =
    "L'annuaire de l'administration est indisponible. Les données déjà chargées restent utilisables.";

/// Types juridiction synchronisés hors ligne (pivot `type_service_local`).
pub const TYPES_JURIDICTION_PIVOT: &[&str] = &[
    "tgi",
    "ti",
    "tae",
    "tribunal_commerce",
    "cour_appel",
    "prudhommes",
    "ta",
    "caa",
];

/// Types administration synchronisés au départ (réglages du cabinet).
pub const TYPES_ADMIN_DEFAUT: &[&str] = &["sie", "tresorerie", "urssaf", "cpam", "prefecture"];

/// Juridictions sans pivot DILA, retenues par nom exact (docs/versions.md).
pub const JURIDICTIONS_PAR_NOM: &[(&str, &str)] = &[
    ("Cour de cassation", "cour_cassation"),
    ("Conseil d'État", "conseil_etat"),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GenreOrganisme {
    Juridiction,
    Administration,
}

impl GenreOrganisme {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Juridiction => "juridiction",
            Self::Administration => "administration",
        }
    }
}

/// Mapping pivot DILA → type local (`organisme_type`).
pub fn type_local(pivot: &str) -> Option<(&'static str, GenreOrganisme)> {
    match pivot {
        "tgi" => Some(("tribunal_judiciaire", GenreOrganisme::Juridiction)),
        "ti" => Some(("tribunal_proximite", GenreOrganisme::Juridiction)),
        "tae" => Some((
            "tribunal_activites_economiques",
            GenreOrganisme::Juridiction,
        )),
        "tribunal_commerce" => Some(("tribunal_commerce", GenreOrganisme::Juridiction)),
        "cour_appel" => Some(("cour_appel", GenreOrganisme::Juridiction)),
        "prudhommes" => Some(("conseil_prudhommes", GenreOrganisme::Juridiction)),
        "ta" => Some(("tribunal_administratif", GenreOrganisme::Juridiction)),
        "caa" => Some(("cour_administrative_appel", GenreOrganisme::Juridiction)),
        "cour_cassation" => Some(("cour_cassation", GenreOrganisme::Juridiction)),
        "conseil_etat" => Some(("conseil_etat", GenreOrganisme::Juridiction)),
        "sie" => Some(("sie", GenreOrganisme::Administration)),
        "tresorerie" => Some(("service_gestion_comptable", GenreOrganisme::Administration)),
        "urssaf" => Some(("urssaf", GenreOrganisme::Administration)),
        "cpam" => Some(("cpam", GenreOrganisme::Administration)),
        "prefecture" => Some(("prefecture", GenreOrganisme::Administration)),
        _ => None,
    }
}

fn type_par_nom_exact(nom: &str) -> Option<&'static str> {
    let n = nom.trim();
    for (attendu, type_local) in JURIDICTIONS_PAR_NOM {
        if n.eq_ignore_ascii_case(attendu) {
            return Some(*type_local);
        }
        // Variante sans accent pour Conseil d'Etat.
        if *type_local == "conseil_etat"
            && (n.eq_ignore_ascii_case("Conseil d'Etat")
                || n.eq_ignore_ascii_case("Conseil d’État"))
        {
            return Some(*type_local);
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FicheReferentiel {
    pub referentiel_id: String,
    pub nom: String,
    pub genre: String,
    pub organisme_type: String,
    pub adresse_brute: Option<String>,
    pub adresse_normalisee: Option<String>,
    pub horaires_bruts: Option<String>,
    pub horaires_phrase: Option<String>,
    pub telephone_public: Option<String>,
    pub email_public: Option<String>,
    pub site_public: Option<String>,
    pub code_insee_siege: Option<String>,
    pub codes_insee_ressort: Vec<String>,
}

fn indisponible() -> ApiError {
    ApiError::with_code(
        axum::http::StatusCode::SERVICE_UNAVAILABLE,
        "referentiel_indisponible",
        MSG_INDISPONIBLE,
    )
}

pub fn marquer_indisponible() -> ApiError {
    indisponible()
}

fn url_base() -> String {
    std::env::var("LEGALOS_DILA_URL")
        .ok()
        .map(|valeur| valeur.trim().trim_end_matches('/').to_string())
        .filter(|valeur| !valeur.is_empty())
        .unwrap_or_else(|| URL_CATALOGUE.to_string())
}

fn texte_utile(valeur: Option<String>) -> Option<String> {
    valeur
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

/// Casse française d'une ligne d'adresse (« 44 RUE DE BONNEL » → « 44 rue de Bonnel »).
pub fn normaliser_adresse(brut: &str) -> String {
    let lower = brut.trim().to_lowercase();
    let mots: Vec<&str> = lower.split_whitespace().collect();
    let petits: &[&str] = &[
        "de", "du", "des", "le", "la", "les", "et", "à", "au", "aux", "en", "sur", "sous", "lès",
        "d", "l",
    ];
    // Types de voie : restent en minuscules (exigence du jalon).
    let voies: &[&str] = &[
        "rue",
        "avenue",
        "boulevard",
        "place",
        "chemin",
        "allee",
        "allée",
        "impasse",
        "cours",
        "quai",
        "square",
        "passage",
        "route",
        "voie",
        "allee",
        "faubourg",
        "montée",
        "montee",
        "sente",
        "ruelle",
        "cite",
        "cité",
        "parc",
        "résidence",
        "residence",
    ];
    let mut out = Vec::with_capacity(mots.len());
    for (i, mot) in mots.iter().enumerate() {
        if mot.contains('-') {
            let parties: Vec<String> = mot
                .split('-')
                .enumerate()
                .map(|(j, p)| capitaliser_part(p, j == 0 && i == 0))
                .collect();
            out.push(parties.join("-"));
            continue;
        }
        if mot.contains('\'') {
            let mut parts = mot.splitn(2, '\'');
            let pref = parts.next().unwrap_or("");
            let suite = parts.next().unwrap_or("");
            if matches!(pref, "d" | "l") && !suite.is_empty() {
                out.push(format!("{pref}'{}", capitaliser_part(suite, true)));
                continue;
            }
        }
        let garder_minuscule = voies.contains(mot)
            || (i > 0 && petits.contains(mot))
            || mot.chars().all(|c| c.is_ascii_digit());
        if garder_minuscule {
            out.push((*mot).to_string());
        } else {
            out.push(capitaliser_part(mot, true));
        }
    }
    out.join(" ")
}

fn capitaliser_part(part: &str, forcer: bool) -> String {
    if part.is_empty() {
        return String::new();
    }
    if !forcer && part.chars().all(|c| c.is_ascii_digit()) {
        return part.to_string();
    }
    let mut chars = part.chars();
    let Some(premier) = chars.next() else {
        return String::new();
    };
    let mut s = premier.to_uppercase().collect::<String>();
    s.push_str(chars.as_str());
    s
}

#[derive(Debug, Deserialize)]
struct PlageOuverture {
    nom_jour_debut: Option<String>,
    nom_jour_fin: Option<String>,
    valeur_heure_debut_1: Option<String>,
    valeur_heure_fin_1: Option<String>,
    valeur_heure_debut_2: Option<String>,
    valeur_heure_fin_2: Option<String>,
}

/// Convertit le JSON des plages DILA en phrase française ; ignore les plages vides ou à 00:00.
pub fn horaires_en_phrase(bruts: &str) -> Option<String> {
    let plages: Vec<PlageOuverture> = serde_json::from_str(bruts).ok()?;
    let mut phrases = Vec::new();
    for p in plages {
        let debut = p.nom_jour_debut.as_deref()?.trim();
        let fin = p.nom_jour_fin.as_deref().unwrap_or(debut).trim();
        let h1 = heure_fr(p.valeur_heure_debut_1.as_deref()?);
        let f1 = heure_fr(p.valeur_heure_fin_1.as_deref()?);
        if h1.is_none() || f1.is_none() {
            continue;
        }
        let (h1, f1) = (h1?, f1?);
        let jours = if debut.eq_ignore_ascii_case(fin) {
            format!("le {}", debut.to_lowercase())
        } else {
            format!("du {} au {}", debut.to_lowercase(), fin.to_lowercase())
        };
        let mut plage = format!("de {h1} à {f1}");
        if let (Some(h2), Some(f2)) = (
            heure_fr(p.valeur_heure_debut_2.as_deref().unwrap_or("")),
            heure_fr(p.valeur_heure_fin_2.as_deref().unwrap_or("")),
        ) {
            plage.push_str(&format!(" et de {h2} à {f2}"));
        }
        phrases.push(format!("{jours}, {plage}"));
    }
    if phrases.is_empty() {
        return None;
    }
    let mut texte = phrases[0].clone();
    // Première lettre majuscule.
    if let Some(c) = texte.chars().next() {
        texte = format!(
            "{}{}",
            c.to_uppercase(),
            texte.chars().skip(1).collect::<String>()
        );
    }
    if phrases.len() > 1 {
        for suite in &phrases[1..] {
            texte.push_str(" ; ");
            texte.push_str(suite);
        }
    }
    Some(texte)
}

fn heure_fr(brut: &str) -> Option<String> {
    let t = brut.trim();
    if t.is_empty() {
        return None;
    }
    let parts: Vec<&str> = t.split(':').collect();
    if parts.len() < 2 {
        return None;
    }
    let h: u32 = parts[0].parse().ok()?;
    let m: u32 = parts[1].parse().ok()?;
    if h == 0 && m == 0 {
        return None;
    }
    if m == 0 {
        Some(format!("{h} h"))
    } else {
        Some(format!("{h} h {m:02}"))
    }
}

/// Forme une ligne d'adresse à partir du JSON DILA (conserve aussi le brut côté appelant).
pub fn adresse_depuis_json(bruts: &str) -> Option<(String, String)> {
    let arr: Vec<Value> = serde_json::from_str(bruts).ok()?;
    let obj = arr.first()?.as_object()?;
    let numero = obj
        .get("numero_voie")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let cp = obj
        .get("code_postal")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let commune = obj
        .get("nom_commune")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if numero.is_empty() && cp.is_empty() && commune.is_empty() {
        return None;
    }
    let mut brut = String::new();
    if !numero.is_empty() {
        brut.push_str(numero);
    }
    if !cp.is_empty() || !commune.is_empty() {
        if !brut.is_empty() {
            brut.push_str(", ");
        }
        if !cp.is_empty() {
            brut.push_str(cp);
            if !commune.is_empty() {
                brut.push(' ');
            }
        }
        brut.push_str(commune);
    }
    let normalisee = {
        let voie = if numero.is_empty() {
            String::new()
        } else {
            normaliser_adresse(numero)
        };
        let suite = format!(
            "{}{}",
            if cp.is_empty() {
                String::new()
            } else {
                format!("{cp} ")
            },
            normaliser_adresse(commune)
        )
        .trim()
        .to_string();
        if voie.is_empty() {
            suite
        } else if suite.is_empty() {
            voie
        } else {
            format!("{voie}, {suite}")
        }
    };
    Some((brut, normalisee))
}

/// Normalise un nom pour rapprochement exact (casse, accents, abréviations développées).
pub fn normaliser_nom_rapprochement(brut: &str) -> String {
    let mut s = brut.trim().to_lowercase();
    s = developper_abreviations(&s);
    sans_accents(&s)
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn developper_abreviations(s: &str) -> String {
    // Ordre : formes les plus longues d'abord.
    let remplacements = [
        ("t.a.e.", "tribunal des activites economiques"),
        ("t.a.e", "tribunal des activites economiques"),
        ("tae", "tribunal des activites economiques"),
        ("t.j.", "tribunal judiciaire"),
        ("t.j", "tribunal judiciaire"),
        ("tj", "tribunal judiciaire"),
        ("t.c.", "tribunal de commerce"),
        ("t.c", "tribunal de commerce"),
        ("tc", "tribunal de commerce"),
        ("c.p.h.", "conseil de prud hommes"),
        ("cph", "conseil de prud hommes"),
        ("c.a.", "cour d appel"),
        ("c.a", "cour d appel"),
        ("ca", "cour d appel"),
    ];
    let tokens: Vec<&str> = s.split_whitespace().collect();
    tokens
        .into_iter()
        .map(|tok| {
            for (abrev, plein) in remplacements {
                if tok == abrev {
                    return plein.to_string();
                }
            }
            tok.to_string()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn sans_accents(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            'à' | 'á' | 'â' | 'ä' | 'ã' => 'a',
            'ç' => 'c',
            'è' | 'é' | 'ê' | 'ë' => 'e',
            'ì' | 'í' | 'î' | 'ï' => 'i',
            'ñ' => 'n',
            'ò' | 'ó' | 'ô' | 'ö' | 'õ' => 'o',
            'ù' | 'ú' | 'û' | 'ü' => 'u',
            'ý' | 'ÿ' => 'y',
            'œ' => 'o', // approx. ; developper_abreviations évite œ
            _ => c,
        })
        .collect()
}

#[derive(Debug, Deserialize)]
struct PivotBrut {
    type_service_local: Option<String>,
    #[serde(default)]
    code_insee_commune: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct TelBrut {
    valeur: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SiteBrut {
    valeur: Option<String>,
}

struct ChampsPublics {
    adresse_brute: Option<String>,
    adresse_normalisee: Option<String>,
    horaires_bruts: Option<String>,
    horaires_phrase: Option<String>,
    telephone_public: Option<String>,
    email_public: Option<String>,
    site_public: Option<String>,
    code_insee_siege: Option<String>,
}

fn champs_publics_depuis_raw(raw: &Value) -> ChampsPublics {
    let adresse_json = raw.get("adresse").and_then(|v| v.as_str());
    let (adresse_brute, adresse_normalisee) = match adresse_json {
        Some(j) => match adresse_depuis_json(j) {
            Some((b, n)) => (Some(b), Some(n)),
            None => (None, None),
        },
        None => (None, None),
    };
    let horaires_bruts = raw
        .get("plage_ouverture")
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let horaires_phrase = horaires_bruts.as_deref().and_then(horaires_en_phrase);
    let telephone_public = raw.get("telephone").and_then(|v| v.as_str()).and_then(|j| {
        let tels: Vec<TelBrut> = serde_json::from_str(j).ok()?;
        texte_utile(tels.first()?.valeur.clone())
    });
    let email_public = texte_utile(
        raw.get("adresse_courriel")
            .and_then(|v| v.as_str())
            .map(str::to_owned),
    );
    let site_public = raw
        .get("site_internet")
        .and_then(|v| v.as_str())
        .and_then(|j| {
            let sites: Vec<SiteBrut> = serde_json::from_str(j).ok()?;
            texte_utile(sites.first()?.valeur.clone())
        });
    let code_insee_siege = texte_utile(
        raw.get("code_insee_commune")
            .and_then(|v| v.as_str())
            .map(str::to_owned),
    );
    ChampsPublics {
        adresse_brute,
        adresse_normalisee,
        horaires_bruts,
        horaires_phrase,
        telephone_public,
        email_public,
        site_public,
        code_insee_siege,
    }
}

/// Construit une fiche à partir d'un enregistrement brut de l'API explore.
pub fn fiche_depuis_enregistrement(raw: &Value) -> Option<FicheReferentiel> {
    let id = raw.get("id")?.as_str()?.to_string();
    let nom = texte_utile(raw.get("nom")?.as_str().map(str::to_owned))?;
    let pivot_str = raw.get("pivot").and_then(|v| v.as_str()).unwrap_or("[]");
    let pivots: Vec<PivotBrut> = serde_json::from_str(pivot_str).unwrap_or_default();
    let (organisme_type, genre, codes_ressort) = if let Some(p) = pivots.first() {
        let t = p.type_service_local.as_deref()?.to_string();
        let (organisme_type, genre) = type_local(&t)?;
        (organisme_type, genre, p.code_insee_commune.clone())
    } else {
        let t = type_par_nom_exact(&nom)?;
        let (organisme_type, genre) = type_local(t)?;
        (organisme_type, genre, Vec::new())
    };
    let publics = champs_publics_depuis_raw(raw);
    Some(FicheReferentiel {
        referentiel_id: id,
        nom,
        genre: genre.as_str().to_string(),
        organisme_type: organisme_type.to_string(),
        adresse_brute: publics.adresse_brute,
        adresse_normalisee: publics.adresse_normalisee,
        horaires_bruts: publics.horaires_bruts,
        horaires_phrase: publics.horaires_phrase,
        telephone_public: publics.telephone_public,
        email_public: publics.email_public,
        site_public: publics.site_public,
        code_insee_siege: publics.code_insee_siege,
        codes_insee_ressort: codes_ressort,
    })
}

/// Désignation proposée pour une administration (formules de `docs/modeles-champs.md`).
pub fn designation_proposee(
    organisme_type: &str,
    nom: &str,
    adresse_normalisee: Option<&str>,
) -> String {
    let adr = adresse_normalisee.unwrap_or("").trim();
    let nom_court = nom_court_admin(organisme_type, nom);
    match organisme_type {
        "sie" => {
            if adr.is_empty() {
                format!(
                    "Le comptable public responsable du service des impôts des entreprises de {nom_court}."
                )
            } else {
                format!(
                    "Le comptable public responsable du service des impôts des entreprises de {nom_court}, domicilié en ses bureaux, {adr}."
                )
            }
        }
        "service_gestion_comptable" => {
            if adr.is_empty() {
                format!(
                    "Le comptable public responsable du service de gestion comptable de {nom_court}."
                )
            } else {
                format!(
                    "Le comptable public responsable du service de gestion comptable de {nom_court}, domicilié en ses bureaux, {adr}."
                )
            }
        }
        "urssaf" => {
            if adr.is_empty() {
                format!("L'URSSAF {nom_court}.")
            } else {
                format!("L'URSSAF {nom_court}, dont le siège est situé {adr}.")
            }
        }
        "cpam" => {
            if adr.is_empty() {
                format!("La caisse primaire d'assurance maladie de {nom_court}.")
            } else {
                format!(
                    "La caisse primaire d'assurance maladie de {nom_court}, dont le siège est situé {adr}."
                )
            }
        }
        "prefecture" => {
            if adr.is_empty() {
                format!("Le préfet de {nom_court}.")
            } else {
                format!("Le préfet de {nom_court}, domicilié en préfecture, {adr}.")
            }
        }
        _ => {
            if adr.is_empty() {
                format!("{nom}.")
            } else {
                format!("{nom}, dont le siège est situé {adr}.")
            }
        }
    }
}

fn nom_court_admin(organisme_type: &str, nom: &str) -> String {
    let n = nom.trim();
    match organisme_type {
        "sie" => n
            .trim_start_matches("Service des impôts des entreprises de ")
            .trim_start_matches("Service des impôts des entreprises (SIE) - ")
            .trim_start_matches("SIE - ")
            .to_string(),
        "urssaf" => n.trim_start_matches("URSSAF ").to_string(),
        "cpam" => n
            .trim_start_matches("Caisse primaire d'assurance maladie de ")
            .trim_start_matches("CPAM de ")
            .to_string(),
        "prefecture" => n
            .trim_start_matches("Préfecture du ")
            .trim_start_matches("Préfecture de ")
            .to_string(),
        _ => n.to_string(),
    }
}

async fn get_json(url: &str) -> Result<Value, ApiError> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(DELAI_SECONDES))
        .build()
        .map_err(|_| indisponible())?;
    let reponse = client
        .get(url)
        .header("accept", "application/json")
        .send()
        .await
        .map_err(|_| indisponible())?;
    if !reponse.status().is_success() {
        return Err(indisponible());
    }
    reponse.json().await.map_err(|_| indisponible())
}

/// Interroge toutes les fiches d'un type pivot (pagination).
pub async fn interroger_type(type_pivot: &str) -> Result<Vec<FicheReferentiel>, ApiError> {
    let base = url_base();
    let mut offset = 0u32;
    let mut out = Vec::new();
    loop {
        let where_clause = format!("search(pivot, \"{type_pivot}\")");
        let url = format!(
            "{base}/records?where={}&limit={PAGE}&offset={offset}",
            urlencoding_simple(&where_clause)
        );
        let corps = get_json(&url).await?;
        let total = corps
            .get("total_count")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let results = corps
            .get("results")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if results.is_empty() {
            break;
        }
        for raw in &results {
            if let Some(fiche) = fiche_depuis_enregistrement(raw) {
                out.push(fiche);
            }
        }
        offset += PAGE;
        if u64::from(offset) >= total {
            break;
        }
    }
    Ok(out)
}

/// Fiche par identifiant du référentiel.
pub async fn interroger_par_id(referentiel_id: &str) -> Result<FicheReferentiel, ApiError> {
    let base = url_base();
    let where_clause = format!("id=\"{referentiel_id}\"");
    let url = format!(
        "{base}/records?where={}&limit=1",
        urlencoding_simple(&where_clause)
    );
    let corps = get_json(&url).await?;
    let results = corps
        .get("results")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let raw = results
        .first()
        .ok_or_else(|| ApiError::not_found("Organisme introuvable dans le référentiel"))?;
    fiche_depuis_enregistrement(raw)
        .ok_or_else(|| ApiError::not_found("Organisme introuvable dans le référentiel"))
}

/// Recherche libre en ligne (q non vide).
pub async fn interroger_recherche(q: &str) -> Result<Vec<FicheReferentiel>, ApiError> {
    let q = q.trim();
    if q.is_empty() {
        return Err(ApiError::bad_request("Terme de recherche requis"));
    }
    let base = url_base();
    let url = format!("{base}/records?q={}&limit=50", urlencoding_simple(q));
    let corps = get_json(&url).await?;
    let results = corps
        .get("results")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(results
        .iter()
        .filter_map(fiche_depuis_enregistrement)
        .collect())
}

/// Fiches sans pivot, retenues par nom exact (Cour de cassation, Conseil d'État).
pub async fn interroger_juridictions_par_nom() -> Result<Vec<FicheReferentiel>, ApiError> {
    let mut out = Vec::new();
    let mut vus = std::collections::HashSet::new();
    for (nom, _) in JURIDICTIONS_PAR_NOM {
        let base = url_base();
        let where_clause = format!("nom=\"{nom}\"");
        let url = format!(
            "{base}/records?where={}&limit=5",
            urlencoding_simple(&where_clause)
        );
        let corps = match get_json(&url).await {
            Ok(c) => c,
            Err(_) => {
                // Repli : recherche libre puis filtre exact.
                let fiches = interroger_recherche(nom).await.unwrap_or_default();
                for fiche in fiches {
                    if type_par_nom_exact(&fiche.nom).is_some()
                        && vus.insert(fiche.referentiel_id.clone())
                    {
                        out.push(fiche);
                    }
                }
                continue;
            }
        };
        let results = corps
            .get("results")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        for raw in &results {
            if let Some(fiche) = fiche_depuis_enregistrement(raw) {
                if type_par_nom_exact(&fiche.nom).is_some()
                    && vus.insert(fiche.referentiel_id.clone())
                {
                    out.push(fiche);
                }
            }
        }
    }
    Ok(out)
}

fn urlencoding_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Département INSEE (2 ou 3 caractères) à partir d'un code commune.
pub fn departement_de_code_insee(code: &str) -> Option<String> {
    let c = code.trim();
    if c.len() < 2 {
        return None;
    }
    // DOM : 971, 972… / Corse 2A 2B
    if c.starts_with("97") || c.starts_with("98") {
        return Some(c.chars().take(3).collect());
    }
    if c.starts_with('2') && c.len() >= 3 {
        let deux: String = c.chars().take(2).collect();
        if deux == "2A"
            || deux == "2B"
            || deux.eq_ignore_ascii_case("2a")
            || deux.eq_ignore_ascii_case("2b")
        {
            return Some(deux.to_uppercase());
        }
    }
    Some(c.chars().take(2).collect())
}

pub fn fiche_dans_departements(fiche: &FicheReferentiel, departements: &[String]) -> bool {
    if departements.is_empty() {
        return true;
    }
    let Some(code) = fiche.code_insee_siege.as_deref() else {
        return false;
    };
    let Some(dep) = departement_de_code_insee(code) else {
        return false;
    };
    departements.iter().any(|d| d.eq_ignore_ascii_case(&dep))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adresse_casse_francaise() {
        assert_eq!(normaliser_adresse("44 RUE DE BONNEL"), "44 rue de Bonnel");
        assert_eq!(
            normaliser_adresse("1 PLACE DE LA COMMUNE DE PARIS"),
            "1 place de la Commune de Paris"
        );
    }

    #[test]
    fn horaires_phrase_ignore_minuit() {
        let brut = r#"[{"nom_jour_debut":"Lundi","nom_jour_fin":"Vendredi","valeur_heure_debut_1":"08:45:00","valeur_heure_fin_1":"12:00:00","valeur_heure_debut_2":"13:15:00","valeur_heure_fin_2":"17:00:00","commentaire":""},{"nom_jour_debut":"Samedi","nom_jour_fin":"Samedi","valeur_heure_debut_1":"00:00:00","valeur_heure_fin_1":"00:00:00","valeur_heure_debut_2":"","valeur_heure_fin_2":"","commentaire":""}]"#;
        let phrase = horaires_en_phrase(brut).unwrap_or_default();
        assert!(!phrase.is_empty());
        assert!(phrase.contains("lundi"));
        assert!(phrase.contains("8 h 45"));
        assert!(!phrase.to_lowercase().contains("samedi"));
    }

    #[test]
    fn rapprochement_abreviations() {
        assert_eq!(
            normaliser_nom_rapprochement("TJ de Lyon"),
            normaliser_nom_rapprochement("Tribunal judiciaire de Lyon")
        );
        assert_eq!(
            normaliser_nom_rapprochement("TAE Lyon"),
            normaliser_nom_rapprochement("Tribunal des activités économiques Lyon")
        );
        assert_eq!(
            normaliser_nom_rapprochement("CA de Lyon"),
            normaliser_nom_rapprochement("Cour d'appel de Lyon")
        );
        assert_eq!(
            normaliser_nom_rapprochement("CPH de Lyon"),
            normaliser_nom_rapprochement("Conseil de prud'hommes de Lyon")
        );
    }

    #[test]
    fn fiche_depuis_json_sie() {
        let raw = serde_json::json!({
            "id": "22222222-2222-4222-8222-222222222201",
            "nom": "Service des impôts des entreprises de Lyon 1",
            "code_insee_commune": "69382",
            "pivot": "[{\"type_service_local\": \"sie\", \"code_insee_commune\": [\"69382\"]}]",
            "adresse": "[{\"type_adresse\": \"Adresse\", \"numero_voie\": \"3 RUE DE LA CHARITE\", \"code_postal\": \"69002\", \"nom_commune\": \"Lyon\", \"pays\": \"France\"}]",
            "telephone": "[{\"valeur\": \"0806 807 807\", \"description\": \"\"}]",
            "adresse_courriel": null,
            "site_internet": null,
            "plage_ouverture": null
        });
        let fiche = fiche_depuis_enregistrement(&raw);
        assert!(fiche.is_some());
        if let Some(fiche) = fiche {
            assert_eq!(fiche.organisme_type, "sie");
            assert_eq!(fiche.genre, "administration");
            assert_eq!(
                fiche.adresse_normalisee.as_deref(),
                Some("3 rue de la Charite, 69002 Lyon")
            );
            let desig = designation_proposee(
                &fiche.organisme_type,
                &fiche.nom,
                fiche.adresse_normalisee.as_deref(),
            );
            assert!(desig.starts_with("Le comptable public"));
            assert!(desig.contains("Lyon 1"));
        }
    }

    #[test]
    fn departement_codes() {
        assert_eq!(departement_de_code_insee("69383").as_deref(), Some("69"));
        assert_eq!(departement_de_code_insee("97101").as_deref(), Some("971"));
    }
}
