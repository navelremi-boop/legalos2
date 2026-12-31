//! Règlements d'une facture : reste dû, date admise et part hors TVA. Un seul calcul du reste dû pour les encaissements
//! et les relances ; le poste a le sien, aux mêmes règles (`apps/poste/src/facturation/resteDu.ts`).

use sqlx::PgExecutor;
use time::{Date, Month};
use uuid::Uuid;

use crate::error::ApiError;

/// TTC moins provisions imputées, règlements et avoirs, jamais négatif.
pub(crate) async fn reste_du<'e>(
    executeur: impl PgExecutor<'e>,
    facture_id: Uuid,
) -> Result<i64, ApiError> {
    sqlx::query_scalar(
        r#"
        SELECT GREATEST(0,
            f.montant_ttc_centimes - f.provisions_imputees_centimes
            - COALESCE((SELECT SUM(e.montant_centimes) FROM facture_encaissements e
                        WHERE e.facture_id = f.id), 0)
            - COALESCE((SELECT SUM(a.montant_ttc_centimes) FROM factures a
                        WHERE a.facture_origine_id = f.id AND a.type = 'avoir' AND a.statut = 'validee'), 0)
        )::bigint
        FROM factures f WHERE f.id = $1
        "#,
    )
    .bind(facture_id)
    .fetch_one(executeur)
    .await
    .map_err(|_| ApiError::internal("reste dû"))
}

/// Date civile AAAA-MM-JJ, au plus tard `aujourdhui` (à Paris).
pub(crate) fn date_reglement(texte: Option<&str>, aujourdhui: Date) -> Result<Date, ApiError> {
    let date = texte.and_then(date_civile).ok_or_else(|| {
        ApiError::bad_request("La date du règlement est obligatoire (AAAA-MM-JJ).")
    })?;
    if date > aujourdhui {
        return Err(ApiError::bad_request(
            "La date du règlement ne peut pas être postérieure à aujourd'hui.",
        ));
    }
    Ok(date)
}

/// Date `AAAA-MM-JJ` qui existe.
pub(crate) fn date_civile(texte: &str) -> Option<Date> {
    let b = texte.as_bytes();
    let chiffres = |plage: std::ops::Range<usize>| b[plage].iter().all(u8::is_ascii_digit);
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    if !(chiffres(0..4) && chiffres(5..7) && chiffres(8..10)) {
        return None;
    }
    let mois = Month::try_from(texte[5..7].parse::<u8>().ok()?).ok()?;
    Date::from_calendar_date(texte[..4].parse().ok()?, mois, texte[8..].parse().ok()?).ok()
}

/// Part d'un règlement qui va aux débours, hors TVA (F18, à valider par l'avocat). `du` : TTC moins provisions
/// imputées ; `deja` : règlements antérieurs. L'arrondi porte sur le cumul : la somme des parts d'une facture
/// entièrement réglée est exactement celle de ses débours.
pub(crate) fn part_debours(du: i64, debours: i64, deja: i64, montant: i64) -> i64 {
    if du <= 0 {
        return 0;
    }
    let (du, debours) = (i128::from(du), i128::from(debours.clamp(0, du)));
    let cumul = |regle: i64| (i128::from(regle) * debours * 2 + du) / (du * 2);
    i64::try_from(cumul(deja + montant) - cumul(deja)).unwrap_or(0)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::{date_civile, date_reglement, part_debours};

    #[test]
    fn la_date_va_jusqu_a_aujourd_hui_compris() {
        let jour = date_civile("2026-12-31").unwrap();
        assert_eq!(date_reglement(Some("2026-12-31"), jour).unwrap(), jour);
        assert!(date_reglement(Some("2024-02-29"), jour).is_ok());
        for faux in ["2027-01-01", "2026-02-29", "2026-00-10", "2026-12-32"] {
            assert!(date_reglement(Some(faux), jour).is_err(), "{faux}");
        }
        for faux in ["", "2026-1-01", "2026/12/01", "20é6-12-1", "+026-12-01"] {
            assert!(date_civile(faux).is_none(), "{faux}");
        }
        assert!(date_reglement(None, jour).is_err());
    }

    #[test]
    fn les_parts_de_debours_se_somment_au_debours_quel_que_soit_le_decoupage() {
        for (du, debours) in [(33_760, 1_300), (12_000, 0), (1_300, 1_300), (7, 3)] {
            for pas in [1, 3, 997, 10_000] {
                let (mut deja, mut total) = (0, 0);
                while deja < du {
                    let montant = pas.min(du - deja);
                    let part = part_debours(du, debours, deja, montant);
                    assert!((0..=montant).contains(&part), "{du} {debours} {deja}");
                    total += part;
                    deja += montant;
                }
                assert_eq!(total, debours, "{du} par {pas}");
            }
        }
    }

    #[test]
    fn debours_superieurs_au_reste_ou_negatifs_restent_bornes() {
        assert_eq!(part_debours(1_000, 5_000, 0, 1_000), 1_000);
        assert_eq!(part_debours(1_000, -200, 0, 1_000), 0);
        assert_eq!(part_debours(0, 200, 0, 0), 0);
        assert_eq!(part_debours(i64::MAX, i64::MAX, 0, i64::MAX), i64::MAX);
    }
}
