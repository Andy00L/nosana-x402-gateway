use serde_json::Value;

pub const ATOMIC_PER_USD: u128 = 1_000_000;
pub const ATOMIC_PER_CENT: u128 = 10_000;
pub const ATOMIC_PER_NOSANA_DEBIT_STEP: u128 = 1_000;
pub const BASIS_POINTS_PER_WHOLE: u128 = 10_000;
pub const MINUTES_PER_HOUR: u128 = 60;
pub const MAX_USD_PER_HOUR: f64 = 1_000_000.0;
const MAX_SAFE_CREDITS_USD: f64 = 1_000_000_000_000.0;

#[derive(Debug, Clone, PartialEq)]
pub struct GatewayMarket {
    pub address: String,
    pub slug: String,
    pub name: String,
    pub market_type: String,
    pub usd_per_hour: f64,
    pub micro_usd_per_hour: u128,
}

#[derive(Debug, Clone)]
pub struct RentQuote {
    pub market: GatewayMarket,
    pub duration_minutes: u32,
    pub nosana_cost_atomic: u128,
    pub amount_atomic: u128,
}

pub fn divide_rounding_up(numerator: u128, denominator: u128) -> u128 {
    if denominator == 0 || numerator == 0 {
        return 0;
    }
    (numerator - 1) / denominator + 1
}

pub fn parse_positive_micro_usd(usd_value: f64) -> Result<u128, String> {
    if !usd_value.is_finite() || usd_value <= 0.0 || usd_value > MAX_USD_PER_HOUR {
        return Err(format!("usd_reward_per_hour out of bounds: {usd_value}"));
    }
    let scaled = (usd_value * (ATOMIC_PER_USD as f64)).round();
    if !scaled.is_finite() || scaled < 1.0 {
        return Err(format!("usd_reward_per_hour rounds to zero: {usd_value}"));
    }
    Ok(scaled as u128)
}

pub fn parse_market_record(record: &Value) -> Result<GatewayMarket, String> {
    let object = record
        .as_object()
        .ok_or_else(|| "market record is not an object".to_owned())?;
    let address = object
        .get("address")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "market record has no address".to_owned())?;
    let slug = object
        .get("slug")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "market record has no slug".to_owned())?;
    let usd_per_hour = object
        .get("usd_reward_per_hour")
        .and_then(Value::as_f64)
        .ok_or_else(|| format!("market {address} has no numeric usd_reward_per_hour"))?;
    let micro_usd_per_hour = parse_positive_micro_usd(usd_per_hour)?;
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(slug)
        .to_owned();
    let market_type = object
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    Ok(GatewayMarket {
        address: address.to_owned(),
        slug: slug.to_owned(),
        name,
        market_type,
        usd_per_hour,
        micro_usd_per_hour,
    })
}

pub fn compute_quote_amounts(
    micro_usd_per_hour: u128,
    duration_minutes: u32,
    markup_basis_points: u32,
) -> (u128, u128) {
    let base_cost_scaled = micro_usd_per_hour.saturating_mul(u128::from(duration_minutes));
    let nosana_cost_atomic = divide_rounding_up(
        base_cost_scaled,
        MINUTES_PER_HOUR * ATOMIC_PER_NOSANA_DEBIT_STEP,
    )
    .saturating_mul(ATOMIC_PER_NOSANA_DEBIT_STEP);
    let amount_atomic = divide_rounding_up(
        base_cost_scaled.saturating_mul(BASIS_POINTS_PER_WHOLE + u128::from(markup_basis_points)),
        MINUTES_PER_HOUR * BASIS_POINTS_PER_WHOLE,
    );
    (nosana_cost_atomic, amount_atomic)
}

// sourceRef: GET /credits/transactions on client-manager (2026-12-19, four jobs):
// credit jobs debit usd_reward_per_hour * timeout rounded up to $0.001, no 10% network fee.
pub fn compute_rent_quote(
    market: &GatewayMarket,
    duration_minutes: u32,
    markup_basis_points: u32,
) -> RentQuote {
    let (nosana_cost_atomic, amount_atomic) =
        compute_quote_amounts(market.micro_usd_per_hour, duration_minutes, markup_basis_points);
    RentQuote {
        market: market.clone(),
        duration_minutes,
        nosana_cost_atomic,
        amount_atomic,
    }
}

pub fn format_atomic_usd(amount_atomic: u128) -> String {
    let whole_usd = amount_atomic / ATOMIC_PER_USD;
    let remainder = amount_atomic % ATOMIC_PER_USD;
    if remainder == 0 {
        return whole_usd.to_string();
    }
    let padded = format!("{remainder:06}");
    let trimmed = padded.trim_end_matches('0');
    format!("{whole_usd}.{trimmed}")
}

/// Parse non-negative decimal USD text (e.g. `"0.29"` or `"50.139"`) into floored whole cents
/// without binary float multiplication drift (`0.29 * 100.0 == 28.999999999999996`).
pub fn decimal_usd_to_floored_cents(decimal_text: &str) -> u128 {
    let trimmed = decimal_text.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return 0;
    }
    let unsigned = trimmed.strip_prefix('+').unwrap_or(trimmed);
    if unsigned.contains('e') || unsigned.contains('E') {
        return 0;
    }
    let mut parts = unsigned.split('.');
    let whole_str = parts.next().unwrap_or("");
    let frac_str = parts.next().unwrap_or("");
    if parts.next().is_some()
        || !whole_str.bytes().all(|byte| byte.is_ascii_digit())
        || !frac_str.bytes().all(|byte| byte.is_ascii_digit())
    {
        return 0;
    }
    let whole: u128 = if whole_str.is_empty() {
        0
    } else {
        whole_str.parse().unwrap_or(u128::MAX / 100)
    };
    let mut frac_bytes = frac_str.bytes();
    let tens_digit = frac_bytes
        .next()
        .map(|byte| u128::from(byte - b'0'))
        .unwrap_or(0);
    let ones_digit = frac_bytes
        .next()
        .map(|byte| u128::from(byte - b'0'))
        .unwrap_or(0);
    whole
        .saturating_mul(100)
        .saturating_add(tens_digit * 10 + ones_digit)
}

pub fn available_usd_to_floored_cents(available_usd: f64) -> u128 {
    if !available_usd.is_finite() || available_usd <= 0.0 {
        return 0;
    }
    if available_usd >= MAX_SAFE_CREDITS_USD {
        return (MAX_SAFE_CREDITS_USD as u128).saturating_mul(100);
    }
    // f64::to_string uses shortest exact decimal representation (Ryu), so 0.29 formats as "0.29".
    decimal_usd_to_floored_cents(&available_usd.to_string())
}

pub fn credits_cover_quote_cents(
    available_cents: u128,
    required_atomic: u128,
    floor_cents: u64,
) -> bool {
    let available_atomic = available_cents.saturating_mul(ATOMIC_PER_CENT);
    let floor_atomic = u128::from(floor_cents).saturating_mul(ATOMIC_PER_CENT);
    match available_atomic.checked_sub(required_atomic) {
        Some(remaining) => remaining >= floor_atomic,
        None => false,
    }
}

pub fn credits_cover_quote(available_usd: f64, required_atomic: u128, floor_cents: u64) -> bool {
    credits_cover_quote_cents(
        available_usd_to_floored_cents(available_usd),
        required_atomic,
        floor_cents,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn fixes_ieee754_floor_bug_on_0_29_and_huge_floats() {
        assert!(credits_cover_quote(0.29, 290_000, 0));
        assert!(credits_cover_quote(1.13, 1_130_000, 0));
        assert!(credits_cover_quote(50.13, 10_000_000, 0));
        assert!(!credits_cover_quote(50.13, 50_140_000, 0));
        assert!(credits_cover_quote(1e308, 1_000_000, 0));
        assert!(!credits_cover_quote(f64::NAN, 1, 0));
        assert!(!credits_cover_quote(f64::INFINITY, 1, 0));
        assert!(parse_positive_micro_usd(1e305).is_err());
    }

    #[test]
    fn preserves_mainnet_signoff_quote_math() {
        let (nosana_cost_0, amount_0) = compute_quote_amounts(43_600, 5, 0);
        let (nosana_cost_10, amount_10) = compute_quote_amounts(43_600, 5, 1000);
        assert_eq!(amount_0, 3_634);
        assert_eq!(amount_10, 3_997);
        assert_eq!(nosana_cost_0, 4_000);
        assert_eq!(nosana_cost_10, 4_000);
    }

    proptest! {
        #[test]
        fn quote_rounds_up_by_less_than_one_unit(
            micro_usd_per_hour in 1u128..=100_000_000u128,
            markup_bps in 0u32..=10_000u32,
            duration_minutes in 1u32..=1440u32,
        ) {
            let (nosana_cost, amount) = compute_quote_amounts(micro_usd_per_hour, duration_minutes, markup_bps);
            let base_scaled = micro_usd_per_hour * u128::from(duration_minutes);
            let exact_scaled = base_scaled * (10_000 + u128::from(markup_bps));
            prop_assert!(amount * 600_000 >= exact_scaled);
            prop_assert!(amount * 600_000 - exact_scaled < 600_000);
            prop_assert_eq!(nosana_cost % 1_000, 0);
            prop_assert!(nosana_cost * 60 >= base_scaled);
            prop_assert!(nosana_cost * 60 - base_scaled < 60_000);
        }

        #[test]
        fn credits_cover_matches_exact_cent_math(
            available_cents in 0u64..=10_000_000u64,
            floor_cents in 0u64..=100_000u64,
            amount_atomic in 1u128..=10_000_000_000u128,
        ) {
            let available_usd = (available_cents as f64) / 100.0;
            let covered = credits_cover_quote(available_usd, amount_atomic, floor_cents);
            let expected = (u128::from(available_cents) * 10_000)
                .checked_sub(amount_atomic)
                .is_some_and(|remaining| remaining >= u128::from(floor_cents) * 10_000);
            prop_assert_eq!(covered, expected);
        }

        #[test]
        fn formatted_usd_roundtrips_to_exact_atomic(amount_atomic in 0u128..=1_000_000_000_000_000u128) {
            let formatted = format_atomic_usd(amount_atomic);
            let mut parts = formatted.split('.');
            let whole: u128 = parts.next().unwrap_or("0").parse().expect("whole digits");
            let frac_str = parts.next().unwrap_or("");
            let padded_frac = format!("{frac_str:0<6}");
            let frac: u128 = padded_frac.parse().expect("frac digits");
            prop_assert_eq!(whole * 1_000_000 + frac, amount_atomic);
        }
    }
}
