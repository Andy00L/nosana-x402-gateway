use std::collections::HashMap;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetworkName {
    Mainnet,
    Devnet,
}

impl NetworkName {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mainnet => "mainnet",
            Self::Devnet => "devnet",
        }
    }
}

#[derive(Debug, Clone)]
pub struct NetworkConstants {
    pub name: NetworkName,
    pub x402_network: &'static str,
    pub x402_legacy_network: &'static str,
    pub usdc_mint: &'static str,
    pub jobs_program: &'static str,
    pub solana_rpc_url: String,
    pub client_manager_url: String,
    pub host_manager_url: String,
    pub indexer_url: String,
    pub expose_domain: &'static str,
    pub ipfs_api_url: String,
    pub ipfs_gateway_url: &'static str,
    pub ipfs_public_jwt: &'static str,
}

// sourceRef: @nosana/ipfs 3.0.0 dist/defaults/index.js (intentionally public community Pinata JWT).
const NOSANA_PINATA_PUBLIC_JWT: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VySW5mb3JtYXRpb24iOnsiaWQiOiJmZDUwODE1NS1jZDJhLTRlMzYtYWI4MC0wNmMxNjRmZWY1MTkiLCJlbWFpbCI6Implc3NlQG5vc2FuYS5pbyIsImVtYWlsX3ZlcmlmaWVkIjp0cnVlLCJwaW5fcG9saWN5Ijp7InJlZ2lvbnMiOlt7ImlkIjoiRlJBMSIsImRlc2lyZWRSZXBsaWNhdGlvbkNvdW50IjoxfV0sInZlcnNpb24iOjF9LCJtZmFfZW5hYmxlZCI6ZmFsc2UsInN0YXR1cyI6IkFDVElWRSJ9LCJhdXRoZW50aWNhdGlvblR5cGUiOiJzY29wZWRLZXkiLCJzY29wZWRLZXlLZXkiOiI1YzVhNWM2N2RlYWU2YzNhNzEwOCIsInNjb3BlZEtleVNlY3JldCI6ImYxOWFjZDUyZDk4ZTczNjU5MmEyY2IzZjQwYWUxNGE2ZmYyYTkxNDJjZTRiN2EzZGQ5OTYyOTliMmJkN2IzYzEiLCJpYXQiOjE2ODY3NzE5Nzl9.r4_pWCCT79Jis6L3eegjdBdAt5MpVd1ymDkBuNE25g8";

// sourceRef: x402-solana 2.0.4 dist/server, @nosana/types Common NOSANA_PROGRAM_ADDRESSES,
// @nosana/api 2.7.0 dist/defaults, nosana-cli FRP_SERVER_ADDRESS, @nosana/ipfs 3.0.0 defaults.
pub fn network_constants(network_name: NetworkName) -> NetworkConstants {
    match network_name {
        NetworkName::Mainnet => NetworkConstants {
            name: NetworkName::Mainnet,
            x402_network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
            x402_legacy_network: "solana",
            usdc_mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            jobs_program: "nosJhNRqr2bc9g1nfGDcXXTXvYUmxD4cVwy2pMWhrYM",
            solana_rpc_url: "https://api.mainnet-beta.solana.com".to_owned(),
            client_manager_url: "https://client-manager.k8s.prd.nosana.com".to_owned(),
            host_manager_url: "https://host-manager.k8s.prd.nosana.com".to_owned(),
            indexer_url: "https://blockchain-indexer.k8s.prd.nos.ci".to_owned(),
            expose_domain: "node.k8s.prd.nos.ci",
            ipfs_api_url: "https://api.pinata.cloud".to_owned(),
            ipfs_gateway_url: "https://nosana.mypinata.cloud/ipfs/",
            ipfs_public_jwt: NOSANA_PINATA_PUBLIC_JWT,
        },
        NetworkName::Devnet => NetworkConstants {
            name: NetworkName::Devnet,
            x402_network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
            x402_legacy_network: "solana-devnet",
            usdc_mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
            jobs_program: "nosJTmGQxvwXy23vng5UjkTbfv91Bzf9jEuro78dAGR",
            solana_rpc_url: "https://api.devnet.solana.com".to_owned(),
            client_manager_url: "https://client-manager.k8s.dev.nosana.com".to_owned(),
            host_manager_url: "https://host-manager.k8s.dev.nosana.com".to_owned(),
            indexer_url: "https://blockchain-indexer.k8s.dev.nos.ci".to_owned(),
            expose_domain: "node.k8s.dev.nos.ci",
            ipfs_api_url: "https://api.pinata.cloud".to_owned(),
            ipfs_gateway_url: "https://nosana.mypinata.cloud/ipfs/",
            ipfs_public_jwt: NOSANA_PINATA_PUBLIC_JWT,
        },
    }
}

pub const MARKETS_READ_TIMEOUT: Duration = Duration::from_millis(10_000);
pub const QUEUE_READ_TIMEOUT: Duration = Duration::from_millis(8_000);
pub const SIG_STATUS_READ_TIMEOUT: Duration = Duration::from_millis(8_000);
pub const JOB_READ_TIMEOUT: Duration = Duration::from_millis(10_000);
pub const FEE_PAYER_READ_TIMEOUT: Duration = Duration::from_millis(5_000);
pub const VERIFY_TIMEOUT: Duration = Duration::from_millis(15_000);
pub const CREDITS_READ_TIMEOUT: Duration = Duration::from_millis(10_000);
pub const PIN_TIMEOUT: Duration = Duration::from_millis(15_000);
// sourceRef: docs.payai.network/x402/facilitators/capacity-and-limits (100 s settle budget).
pub const SETTLE_TIMEOUT: Duration = Duration::from_millis(110_000);
pub const FULFILL_ATTEMPT_TIMEOUT: Duration = Duration::from_millis(20_000);
pub const FULFILL_TOTAL_TIMEOUT: Duration = Duration::from_millis(90_000);
pub const STOP_ATTEMPT_TIMEOUT: Duration = Duration::from_millis(20_000);
pub const STOP_TOTAL_TIMEOUT: Duration = Duration::from_millis(45_000);
#[cfg(test)]
pub const CONNECTION_IDLE_TIMEOUT_SECONDS: u64 = 250;
pub const MAX_REQUEST_BODY_BYTES: usize = 128 * 1024;

// sourceRef: @nosana/api 3.2.4 client-manager schema, POST /jobs/list minimum 3600 s.
pub const MIN_RENT_MINUTES: u32 = 60;
pub const MIN_EXTEND_MINUTES: u32 = 1;
pub const MAX_RENT_MINUTES: u32 = 1440;

const MIN_JWT_SECRET_LENGTH: usize = 32;
const DEFAULT_OPERATOR_MARKUP_PERCENT: &str = "10";
const MAX_OPERATOR_MARKUP_BPS: u32 = 10_000;

#[derive(Debug, Clone)]
pub struct GatewayConfig {
    pub network: NetworkConstants,
    pub treasury_address: String,
    pub facilitator_url: String,
    pub nosana_api_key: Option<String>,
    pub jwt_secret: String,
    pub settlement_db_path: String,
    pub admin_token: Option<String>,
    pub min_credits_floor_cents: u64,
    pub operator_markup_basis_points: u32,
    pub trust_proxy: bool,
    pub port: u16,
    pub ledger_sweep_interval_ms: u64,
    pub expiry_sweep_interval_ms: u64,
}

pub fn is_valid_base58_pubkey(candidate: &str) -> bool {
    let byte_len = candidate.len();
    if !(32..=44).contains(&byte_len) {
        return false;
    }
    candidate.bytes().all(is_base58_char)
}

pub fn is_base58_char(byte: u8) -> bool {
    matches!(byte, b'1'..=b'9' | b'A'..=b'H' | b'J'..=b'N' | b'P'..=b'Z' | b'a'..=b'k' | b'm'..=b'z')
}

pub fn parse_markup_basis_points(markup_text: &str) -> Result<u32, String> {
    let invalid = || {
        format!(
            "OPERATOR_MARKUP_PERCENT must be a percent from 0 to 100 with at most two decimals, got \"{markup_text}\""
        )
    };
    let mut parts = markup_text.split('.');
    let whole_part = parts.next().ok_or_else(invalid)?;
    let frac_part = parts.next();
    if parts.next().is_some()
        || whole_part.is_empty()
        || !whole_part.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(invalid());
    }
    let whole: u32 = whole_part.parse().map_err(|_| invalid())?;
    let frac_bps: u32 = match frac_part {
        None => 0,
        Some(fraction) => {
            if fraction.is_empty()
                || fraction.len() > 2
                || !fraction.bytes().all(|byte| byte.is_ascii_digit())
            {
                return Err(invalid());
            }
            let parsed_frac: u32 = fraction.parse().map_err(|_| invalid())?;
            if fraction.len() == 1 {
                parsed_frac * 10
            } else {
                parsed_frac
            }
        }
    };
    let total_bps = whole.saturating_mul(100).saturating_add(frac_bps);
    if total_bps > MAX_OPERATOR_MARKUP_BPS {
        return Err(invalid());
    }
    Ok(total_bps)
}

fn redirect_upstream_url(original_url: &str, fake_base: &str) -> String {
    let trimmed_base = fake_base.trim_end_matches('/');
    let without_scheme = original_url
        .strip_prefix("https://")
        .or_else(|| original_url.strip_prefix("http://"));
    let Some(host_and_path) = without_scheme else {
        return original_url.to_owned();
    };
    let host = host_and_path.split('/').next().unwrap_or("");
    let host_without_port = host.split(':').next().unwrap_or("");
    if host_without_port == "127.0.0.1" || host_without_port == "localhost" {
        return original_url.to_owned();
    }
    format!("{trimmed_base}/{host_and_path}")
}

fn read_non_empty<'env>(environment: &'env HashMap<String, String>, key: &str) -> Option<&'env str> {
    environment
        .get(key)
        .map(String::as_str)
        .filter(|value| !value.is_empty())
}

pub fn load_gateway_config(environment: &HashMap<String, String>) -> Result<GatewayConfig, String> {
    let network_text = environment
        .get("NOSANA_X402_NETWORK")
        .map(String::as_str)
        .unwrap_or("devnet");
    let network_name = match network_text {
        "devnet" => NetworkName::Devnet,
        "mainnet" => NetworkName::Mainnet,
        other => {
            return Err(format!(
                "NOSANA_X402_NETWORK must be \"devnet\" or \"mainnet\", got \"{other}\""
            ));
        }
    };

    let treasury_address = environment
        .get("TREASURY_WALLET_ADDRESS")
        .map(String::as_str)
        .unwrap_or("");
    if !is_valid_base58_pubkey(treasury_address) {
        return Err(
            "TREASURY_WALLET_ADDRESS is required: the base58 Solana pubkey that receives USDC"
                .to_owned(),
        );
    }

    let jwt_secret = environment
        .get("JWT_SECRET")
        .map(String::as_str)
        .unwrap_or("");
    if jwt_secret.len() < MIN_JWT_SECRET_LENGTH {
        return Err(format!(
            "JWT_SECRET must be at least {MIN_JWT_SECRET_LENGTH} characters (openssl rand -hex 32)"
        ));
    }

    let floor_text = read_non_empty(environment, "MIN_CREDITS_FLOOR_CENTS").unwrap_or("0");
    let min_credits_floor_cents: u64 = floor_text.parse().map_err(|_| {
        format!("MIN_CREDITS_FLOOR_CENTS must be a non-negative integer, got \"{floor_text}\"")
    })?;

    let markup_text =
        read_non_empty(environment, "OPERATOR_MARKUP_PERCENT").unwrap_or(DEFAULT_OPERATOR_MARKUP_PERCENT);
    let operator_markup_basis_points = parse_markup_basis_points(markup_text)?;

    let trust_proxy_text = environment
        .get("TRUST_PROXY")
        .map(String::as_str)
        .unwrap_or("");
    let trust_proxy = match trust_proxy_text {
        "1" | "true" => true,
        "" | "0" | "false" => false,
        other => {
            return Err(format!(
                "TRUST_PROXY must be \"1\", \"true\", \"0\" or \"false\", got \"{other}\""
            ));
        }
    };

    let port_text = read_non_empty(environment, "PORT").unwrap_or("3000");
    let port: u16 = if !port_text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(format!(
            "PORT must be an integer between 1 and 65535, got \"{port_text}\""
        ));
    } else {
        match port_text.parse::<u16>() {
            Ok(parsed_port) if parsed_port >= 1 => parsed_port,
            _ => {
                return Err(format!(
                    "PORT must be an integer between 1 and 65535, got \"{port_text}\""
                ));
            }
        }
    };

    let mut network = network_constants(network_name);
    if let Some(custom_rpc) = read_non_empty(environment, "SOLANA_RPC_URL") {
        network.solana_rpc_url = custom_rpc.to_owned();
    }
    let mut facilitator_url = read_non_empty(environment, "FACILITATOR_URL")
        .unwrap_or("https://facilitator.payai.network")
        .to_owned();

    if let Some(fake_base) = read_non_empty(environment, "FAKE_UPSTREAMS_URL") {
        network.solana_rpc_url = redirect_upstream_url(&network.solana_rpc_url, fake_base);
        network.client_manager_url = redirect_upstream_url(&network.client_manager_url, fake_base);
        network.host_manager_url = redirect_upstream_url(&network.host_manager_url, fake_base);
        network.indexer_url = redirect_upstream_url(&network.indexer_url, fake_base);
        network.ipfs_api_url = redirect_upstream_url(&network.ipfs_api_url, fake_base);
        facilitator_url = redirect_upstream_url(&facilitator_url, fake_base);
    }

    let ledger_sweep_interval_ms = read_non_empty(environment, "LEDGER_SWEEP_INTERVAL_MS")
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(60_000);
    let expiry_sweep_interval_ms = read_non_empty(environment, "EXPIRY_SWEEP_INTERVAL_MS")
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(600_000);

    Ok(GatewayConfig {
        network,
        treasury_address: treasury_address.to_owned(),
        facilitator_url,
        nosana_api_key: read_non_empty(environment, "NOSANA_API_KEY").map(str::to_owned),
        jwt_secret: jwt_secret.to_owned(),
        settlement_db_path: read_non_empty(environment, "SETTLEMENT_DB_PATH")
            .unwrap_or("data/gateway.db")
            .to_owned(),
        admin_token: read_non_empty(environment, "ADMIN_TOKEN").map(str::to_owned),
        min_credits_floor_cents,
        operator_markup_basis_points,
        trust_proxy,
        port,
        ledger_sweep_interval_ms,
        expiry_sweep_interval_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkout::{RESUME_AFTER_SECONDS, RESUME_STOP_SECONDS};
    use crate::ledger::{SETTLED_RESUME_WINDOW_SECONDS, STALE_RESERVATION_SECONDS};

    fn valid_env() -> HashMap<String, String> {
        HashMap::from([
            (
                "TREASURY_WALLET_ADDRESS".to_owned(),
                "7BF8eaGq9hgJGQcauqZyDwkfF9ZViHomwvnLnjw7ABLw".to_owned(),
            ),
            ("JWT_SECRET".to_owned(), "a".repeat(64)),
        ])
    }

    #[test]
    fn loads_valid_markups_as_basis_points() {
        let markups: Vec<u32> = ["0", "7.5", "12.25", "100"]
            .into_iter()
            .map(|text| {
                let mut env = valid_env();
                env.insert("OPERATOR_MARKUP_PERCENT".to_owned(), text.to_owned());
                load_gateway_config(&env)
                    .expect("valid config")
                    .operator_markup_basis_points
            })
            .collect();
        assert_eq!(markups, vec![0, 750, 1225, 10_000]);
    }

    #[test]
    fn refuses_each_malformed_setting() {
        let broken = [
            ("NOSANA_X402_NETWORK", "testnet"),
            ("TREASURY_WALLET_ADDRESS", "not-a-key"),
            ("JWT_SECRET", "short"),
            ("MIN_CREDITS_FLOOR_CENTS", "1.5"),
            ("MIN_CREDITS_FLOOR_CENTS", "-1"),
            ("OPERATOR_MARKUP_PERCENT", "-1"),
            ("OPERATOR_MARKUP_PERCENT", "100.01"),
            ("OPERATOR_MARKUP_PERCENT", "1.234"),
            ("OPERATOR_MARKUP_PERCENT", "ten"),
            ("TRUST_PROXY", "ture"),
            ("PORT", "3000abc"),
            ("PORT", "0"),
            ("PORT", "70000"),
        ];
        for (key, value) in broken {
            let mut env = valid_env();
            env.insert(key.to_owned(), value.to_owned());
            let error = load_gateway_config(&env).expect_err("must reject");
            assert!(error.starts_with(key), "unexpected error for {key}: {error}");
        }
    }

    #[test]
    fn timeouts_respect_idle_and_sweep_safety_bounds() {
        let slowest_paid_chain_ms = MARKETS_READ_TIMEOUT.as_millis()
            + QUEUE_READ_TIMEOUT.max(JOB_READ_TIMEOUT).as_millis()
            + FEE_PAYER_READ_TIMEOUT.as_millis()
            + VERIFY_TIMEOUT
                .max(CREDITS_READ_TIMEOUT)
                .max(PIN_TIMEOUT)
                .as_millis()
            + SETTLE_TIMEOUT.as_millis()
            + FULFILL_TOTAL_TIMEOUT.as_millis();
        assert!(slowest_paid_chain_ms < u128::from(CONNECTION_IDLE_TIMEOUT_SECONDS) * 1000);
        const { assert!(CONNECTION_IDLE_TIMEOUT_SECONDS <= 255) };
        assert!(RESUME_AFTER_SECONDS * 1000 > FULFILL_TOTAL_TIMEOUT.as_millis() as i64);
        assert!(STALE_RESERVATION_SECONDS * 1000 > SETTLE_TIMEOUT.as_millis() as i64);
        assert!(
            (SETTLED_RESUME_WINDOW_SECONDS - RESUME_STOP_SECONDS) * 1000
                > FULFILL_TOTAL_TIMEOUT.as_millis() as i64
        );
    }
}
