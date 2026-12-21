use base64::Engine;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::time::{Duration, Instant};

use crate::cache::{FreshnessPolicy, PinCache, RefreshingValue};
use crate::config::{
    CREDITS_READ_TIMEOUT, FEE_PAYER_READ_TIMEOUT, FULFILL_ATTEMPT_TIMEOUT, JOB_READ_TIMEOUT,
    MARKETS_READ_TIMEOUT, NetworkConstants, PIN_TIMEOUT, SETTLE_TIMEOUT, STOP_ATTEMPT_TIMEOUT,
    STOP_TOTAL_TIMEOUT, VERIFY_TIMEOUT, is_base58_char,
};
use crate::endpoints::canonical_json;
use crate::pricing::{GatewayMarket, RentQuote, parse_market_record};

pub const QUOTE_TIMEOUT_SECONDS: u32 = 300;
pub const PAYMENT_REQUIRED_HEADER: &str = "PAYMENT-REQUIRED";
pub const PAYMENT_SIGNATURE_HEADER: &str = "PAYMENT-SIGNATURE";
const SECONDS_PER_MINUTE: u64 = 60;
// sourceRef: @nosana/kit 2.7.0 JobsProgram.js: CID of 32 zero bytes means no posted result.
const EMPTY_RESULT_CID: &str = "QmNLei78zWmzUdbeRB3CiUfAizWUrbeeZh5K1rhAQKCh51";
const JOB_STATES: [&str; 4] = ["QUEUED", "RUNNING", "COMPLETED", "STOPPED"];
const RETRY_DELAYS_MS: [u64; 6] = [250, 500, 1_000, 2_000, 4_000, 8_000];

#[derive(Debug, Clone)]
pub enum UpstreamFailure {
    NoAnswer(String),
    Status {
        status: u16,
        message: String,
        code: Option<String>,
        retry_after_seconds: Option<u64>,
    },
}

pub fn describe_upstream_failure(failure: &UpstreamFailure) -> String {
    match failure {
        UpstreamFailure::NoAnswer(message) => message.clone(),
        UpstreamFailure::Status { status, message, .. } => format!("HTTP {status}: {message}"),
    }
}

pub async fn request_json(
    http_client: &reqwest::Client,
    url: &str,
    method: reqwest::Method,
    headers: &[(&str, &str)],
    body: Option<&Value>,
    timeout: Duration,
) -> Result<Value, UpstreamFailure> {
    let mut builder = http_client.request(method, url).timeout(timeout);
    for &(header_name, header_value) in headers {
        builder = builder.header(header_name, header_value);
    }
    if let Some(json_body) = body {
        builder = builder.json(json_body);
    }
    let response = builder
        .send()
        .await
        .map_err(|send_error| UpstreamFailure::NoAnswer(format!("{url}: {send_error}")))?;
    let status = response.status();
    let retry_after_seconds = response
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|text| text.trim().parse::<u64>().ok());
    let body_text = response.text().await.map_err(|read_error| {
        UpstreamFailure::NoAnswer(format!("{url}: body read failed: {read_error}"))
    })?;
    if !status.is_success() {
        let code = serde_json::from_str::<Value>(&body_text)
            .ok()
            .and_then(|parsed| parsed.get("code").and_then(Value::as_str).map(str::to_owned));
        let snippet: String = body_text.chars().take(300).collect();
        return Err(UpstreamFailure::Status {
            status: status.as_u16(),
            message: snippet,
            code,
            retry_after_seconds,
        });
    }
    serde_json::from_str::<Value>(&body_text).map_err(|_| {
        UpstreamFailure::NoAnswer(format!(
            "{url}: answered {} with a body that is not JSON",
            status.as_u16()
        ))
    })
}

pub fn is_plausible_signature(value: &str) -> bool {
    let len = value.len();
    (64..=90).contains(&len) && value.bytes().all(is_base58_char)
}

pub fn decode_payment_header(payment_header: &str) -> Result<Value, String> {
    let compact: String = payment_header
        .chars()
        .filter(|character| !character.is_ascii_whitespace())
        .collect();
    let decoded_bytes = STANDARD
        .decode(compact.as_bytes())
        .or_else(|_| STANDARD_NO_PAD.decode(compact.as_bytes()))
        .or_else(|_| URL_SAFE.decode(compact.as_bytes()))
        .or_else(|_| URL_SAFE_NO_PAD.decode(compact.as_bytes()))
        .map_err(|_| "payment header is not a base64 JSON object".to_owned())?;
    let parsed: Value = serde_json::from_slice(&decoded_bytes)
        .map_err(|_| "payment header is not a base64 JSON object".to_owned())?;
    if !parsed.is_object() {
        return Err("payment header is not a base64 JSON object".to_owned());
    }
    Ok(parsed)
}

fn sha256_hex(input: &[u8]) -> String {
    let digest = Sha256::digest(input);
    let mut hex_output = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex_output, "{byte:02x}");
    }
    hex_output
}

/// Canonical payment key: hashes decoded Solana transaction bytes when present so whitespace,
/// key-order, or wrapper changes around the same signed transaction always map to one payment key.
pub fn canonical_payment_key(decoded_payload: &Value) -> String {
    if let Some(tx_encoded) = decoded_payload
        .get("payload")
        .and_then(|payload| payload.get("transaction"))
        .and_then(Value::as_str)
    {
        let compact: String = tx_encoded
            .chars()
            .filter(|character| !character.is_ascii_whitespace())
            .collect();
        if !compact.is_empty() {
            if let Ok(tx_bytes) = STANDARD
                .decode(compact.as_bytes())
                .or_else(|_| STANDARD_NO_PAD.decode(compact.as_bytes()))
                .or_else(|_| URL_SAFE.decode(compact.as_bytes()))
                .or_else(|_| URL_SAFE_NO_PAD.decode(compact.as_bytes()))
            {
                let mut preimage = Vec::with_capacity(3 + tx_bytes.len());
                preimage.extend_from_slice(b"tx:");
                preimage.extend_from_slice(&tx_bytes);
                return sha256_hex(&preimage);
            }
            return sha256_hex(format!("txstr:{compact}").as_bytes());
        }
    }
    sha256_hex(format!("hdr:{}", canonical_json(decoded_payload)).as_bytes())
}

// Field order matches x402-solana 2.0.4 byte-for-byte.
#[derive(Debug, Clone, Serialize)]
pub struct PaymentRequirementsExtra {
    #[serde(rename = "feePayer")]
    pub fee_payer: String,
    pub description: String,
    #[serde(rename = "mimeType")]
    pub mime_type: String,
    pub resource: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PaymentRequirements {
    pub scheme: &'static str,
    pub network: &'static str,
    pub amount: String,
    #[serde(rename = "payTo")]
    pub pay_to: String,
    #[serde(rename = "maxTimeoutSeconds")]
    pub max_timeout_seconds: u32,
    pub asset: &'static str,
    pub extra: PaymentRequirementsExtra,
}

#[derive(Debug, Clone, Serialize)]
pub struct PaymentRequiredResource {
    pub url: String,
    pub description: String,
    #[serde(rename = "mimeType")]
    pub mime_type: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PaymentRequiredBody {
    #[serde(rename = "x402Version")]
    pub x402_version: u8,
    pub resource: PaymentRequiredResource,
    pub accepts: [PaymentRequirements; 1],
    pub error: &'static str,
}

pub fn build_payment_required_body(requirements: PaymentRequirements) -> PaymentRequiredBody {
    PaymentRequiredBody {
        x402_version: 2,
        resource: PaymentRequiredResource {
            url: requirements.extra.resource.clone(),
            description: requirements.extra.description.clone(),
            mime_type: requirements.extra.mime_type.clone(),
        },
        accepts: [requirements],
        error: "Payment required",
    }
}

pub fn encode_payment_required_header(body: &PaymentRequiredBody) -> String {
    let serialized = serde_json::to_vec(body).unwrap_or_default();
    STANDARD.encode(serialized)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SettleOutcome {
    Settled {
        transaction: String,
        payer: Option<String>,
    },
    Pending {
        transaction: String,
        payer: Option<String>,
    },
    Rejected {
        reason: String,
    },
    Unknown {
        reason: String,
        transaction: Option<String>,
    },
}

pub fn select_fee_payer(supported: &Value, network: &NetworkConstants) -> Result<String, String> {
    let kinds = supported
        .get("kinds")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for kind in kinds {
        let net = kind.get("network").and_then(Value::as_str);
        let scheme = kind.get("scheme").and_then(Value::as_str);
        let fee_payer = kind
            .get("extra")
            .and_then(|extra| extra.get("feePayer"))
            .and_then(Value::as_str);
        if (net == Some(network.x402_network) || net == Some(network.x402_legacy_network))
            && scheme == Some("exact")
            && let Some(payer) = fee_payer
        {
            return Ok(payer.to_owned());
        }
    }
    Err(format!(
        "facilitator does not support the exact scheme on {}",
        network.x402_network
    ))
}

pub fn classify_settle_answer(answer: &Value) -> SettleOutcome {
    let transaction = answer
        .get("transaction")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let payer = answer
        .get("payer")
        .and_then(Value::as_str)
        .map(str::to_owned);
    if answer.get("success").and_then(Value::as_bool) == Some(true) {
        return match transaction {
            Some(tx_sig) if is_plausible_signature(tx_sig) => SettleOutcome::Settled {
                transaction: tx_sig.to_owned(),
                payer,
            },
            _ => SettleOutcome::Unknown {
                reason: "settle reported success without a usable transaction signature".to_owned(),
                transaction: None,
            },
        };
    }
    let error_reason = answer
        .get("errorReason")
        .and_then(Value::as_str)
        .unwrap_or("settlement rejected");
    if error_reason == "settlement_pending" {
        if let Some(tx_sig) = transaction.filter(|sig| is_plausible_signature(sig)) {
            return SettleOutcome::Pending {
                transaction: tx_sig.to_owned(),
                payer,
            };
        }
        return SettleOutcome::Unknown {
            reason: format!("settle outcome not final: {error_reason}"),
            transaction: transaction.map(str::to_owned),
        };
    }
    if answer.get("success").and_then(Value::as_bool) == Some(false) && transaction.is_none() {
        return SettleOutcome::Rejected {
            reason: error_reason.to_owned(),
        };
    }
    if let Some(tx_sig) = transaction.filter(|sig| is_plausible_signature(sig)) {
        return SettleOutcome::Pending {
            transaction: tx_sig.to_owned(),
            payer,
        };
    }
    SettleOutcome::Unknown {
        reason: format!("settle outcome not final: {error_reason}"),
        transaction: transaction.map(str::to_owned),
    }
}

pub struct FacilitatorClient {
    http_client: reqwest::Client,
    facilitator_url: String,
    network: NetworkConstants,
    pay_to: String,
    fee_payer_cache: RefreshingValue<String>,
}

impl FacilitatorClient {
    pub fn new(
        http_client: reqwest::Client,
        facilitator_url: String,
        network: NetworkConstants,
        pay_to: String,
    ) -> Self {
        Self {
            http_client,
            facilitator_url,
            network,
            pay_to,
            fee_payer_cache: RefreshingValue::new(FreshnessPolicy {
                fresh_for: Duration::from_secs(5 * 60),
                servable_for: Duration::from_secs(30 * 60),
            }),
        }
    }

    pub async fn read_fee_payer(&self) -> Result<String, String> {
        let client = self.http_client.clone();
        let url = format!("{}/supported", self.facilitator_url);
        let network = self.network.clone();
        let entry = self
            .fee_payer_cache
            .get(move || async move {
                let supported = request_json(
                    &client,
                    &url,
                    reqwest::Method::GET,
                    &[],
                    None,
                    FEE_PAYER_READ_TIMEOUT,
                )
                .await
                .map_err(|failure| {
                    format!(
                        "facilitator unreachable: {}",
                        describe_upstream_failure(&failure)
                    )
                })?;
                select_fee_payer(&supported, &network)
            })
            .await?;
        Ok((*entry.value).clone())
    }

    pub async fn build_requirements(
        &self,
        quote: &RentQuote,
        resource_url: &str,
    ) -> Result<PaymentRequirements, String> {
        let fee_payer = self.read_fee_payer().await?;
        Ok(PaymentRequirements {
            scheme: "exact",
            network: self.network.x402_network,
            amount: quote.amount_atomic.to_string(),
            pay_to: self.pay_to.clone(),
            max_timeout_seconds: QUOTE_TIMEOUT_SECONDS,
            asset: self.network.usdc_mint,
            extra: PaymentRequirementsExtra {
                fee_payer,
                description: format!(
                    "Nosana GPU rental: {} for {} minutes",
                    quote.market.name, quote.duration_minutes
                ),
                mime_type: "application/json".to_owned(),
                resource: resource_url.to_owned(),
            },
        })
    }

    pub async fn verify(
        &self,
        payment_payload: &Value,
        requirements: &PaymentRequirements,
    ) -> Result<Option<String>, (u16, String)> {
        let body = json!({
            "paymentPayload": payment_payload,
            "paymentRequirements": requirements,
        });
        let answer = request_json(
            &self.http_client,
            &format!("{}/verify", self.facilitator_url),
            reqwest::Method::POST,
            &[],
            Some(&body),
            VERIFY_TIMEOUT,
        )
        .await
        .map_err(|failure| {
            (
                502u16,
                format!(
                    "facilitator unreachable during verification: {}",
                    describe_upstream_failure(&failure)
                ),
            )
        })?;
        if answer.get("isValid").and_then(Value::as_bool) != Some(true) {
            let reason = answer
                .get("invalidReason")
                .and_then(Value::as_str)
                .unwrap_or("invalid payment");
            return Err((402, format!("payment verification failed: {reason}")));
        }
        Ok(answer
            .get("payer")
            .and_then(Value::as_str)
            .map(str::to_owned))
    }

    pub async fn settle(
        &self,
        payment_payload: &Value,
        requirements: &PaymentRequirements,
    ) -> SettleOutcome {
        let body = json!({
            "paymentPayload": payment_payload,
            "paymentRequirements": requirements,
        });
        match request_json(
            &self.http_client,
            &format!("{}/settle", self.facilitator_url),
            reqwest::Method::POST,
            &[],
            Some(&body),
            SETTLE_TIMEOUT,
        )
        .await
        {
            Ok(answer) => classify_settle_answer(&answer),
            Err(failure) => SettleOutcome::Unknown {
                reason: format!("settle outcome unknown: {}", describe_upstream_failure(&failure)),
                transaction: None,
            },
        }
    }
}

#[derive(Debug, Clone)]
pub struct JobSnapshot {
    pub address: String,
    pub state: &'static str,
    pub timeout_minutes: u32,
    pub started_at_seconds: Option<i64>,
    pub market_address: String,
    pub job_definition: Value,
    pub result_cid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PostedJob {
    pub job_address: String,
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct KeyedCallFailure {
    pub message: String,
    pub may_have_landed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RetryAction {
    RetrySameKey,
    FreshKey,
    Fatal,
}

// sourceRef: @nosana/api 2.7.0 utils/idempotency.js & client-manager OpenAPI:
// IN_PROGRESS -> retry same key; EXPIRED -> prepared tx dead, bump key epoch; PAYLOAD_MISMATCH -> fatal.
fn classify_idempotency_failure(failure: &UpstreamFailure) -> RetryAction {
    match failure {
        UpstreamFailure::NoAnswer(_) => RetryAction::RetrySameKey,
        UpstreamFailure::Status { status, code, .. } => {
            if code.as_deref() == Some("IDEMPOTENCY_KEY_EXPIRED") {
                RetryAction::FreshKey
            } else if code.as_deref() == Some("IDEMPOTENCY_KEY_IN_PROGRESS")
                || *status == 429
                || *status >= 500
            {
                RetryAction::RetrySameKey
            } else {
                RetryAction::Fatal
            }
        }
    }
}

pub async fn call_with_idempotency_key<ValueOut, CallFn, CallFut, BumpFn>(
    base_key: &str,
    initial_epoch: u32,
    attempt_timeout: Duration,
    deadline: Instant,
    on_epoch_bump: BumpFn,
    mut call_once: CallFn,
) -> Result<ValueOut, KeyedCallFailure>
where
    CallFn: FnMut(String) -> CallFut,
    CallFut: Future<Output = Result<ValueOut, UpstreamFailure>>,
    BumpFn: Fn(u32),
{
    let mut key_epoch = initial_epoch;
    let mut attempt: usize = 0;
    loop {
        let idempotency_key = format!("{base_key}:{key_epoch}");
        match call_once(idempotency_key).await {
            Ok(value) => return Ok(value),
            Err(failure) => {
                let next_action = classify_idempotency_failure(&failure);
                let retry_after_ms = match &failure {
                    UpstreamFailure::Status {
                        retry_after_seconds: Some(seconds),
                        ..
                    } => seconds.saturating_mul(1000),
                    _ => 0,
                };
                let backoff_ms = RETRY_DELAYS_MS[attempt.min(RETRY_DELAYS_MS.len() - 1)];
                let delay = Duration::from_millis(retry_after_ms.max(backoff_ms));
                let has_time = Instant::now()
                    .checked_add(delay)
                    .and_then(|after_delay| after_delay.checked_add(attempt_timeout))
                    .is_some_and(|earliest_finish| earliest_finish <= deadline);
                if next_action == RetryAction::Fatal || !has_time {
                    return Err(KeyedCallFailure {
                        message: describe_upstream_failure(&failure),
                        may_have_landed: next_action == RetryAction::RetrySameKey,
                    });
                }
                if next_action == RetryAction::FreshKey {
                    key_epoch = key_epoch.saturating_add(1);
                    on_epoch_bump(key_epoch);
                }
                eprintln!(
                    "[call_with_idempotency_key] attempt {} failed, retrying: {}",
                    attempt + 1,
                    describe_upstream_failure(&failure)
                );
                tokio::time::sleep(delay).await;
                attempt = attempt.saturating_add(1);
            }
        }
    }
}

pub struct NosanaClient {
    http_client: reqwest::Client,
    network: NetworkConstants,
    api_key: Option<String>,
    pin_cache: PinCache,
}

impl NosanaClient {
    pub fn new(
        http_client: reqwest::Client,
        network: NetworkConstants,
        api_key: Option<String>,
    ) -> Self {
        Self {
            http_client,
            network,
            api_key,
            pin_cache: PinCache::new(Duration::from_secs(10 * 60), 256),
        }
    }

    pub fn has_api_key(&self) -> bool {
        self.api_key.is_some()
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http_client
    }

    pub fn network(&self) -> &NetworkConstants {
        &self.network
    }

    fn auth_header(&self) -> Result<String, String> {
        self.api_key
            .as_deref()
            .map(|key| format!("Bearer {key}"))
            .ok_or_else(|| {
                "gateway has no NOSANA_API_KEY, so it cannot read credits or post jobs".to_owned()
            })
    }

    pub async fn list_markets(&self) -> Result<Vec<GatewayMarket>, String> {
        let response = request_json(
            &self.http_client,
            &format!("{}/markets/", self.network.host_manager_url),
            reqwest::Method::GET,
            &[],
            None,
            MARKETS_READ_TIMEOUT,
        )
        .await
        .map_err(|failure| {
            format!(
                "markets API unreachable: {}",
                describe_upstream_failure(&failure)
            )
        })?;
        let records = response
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let markets: Vec<GatewayMarket> = records
            .iter()
            .filter_map(|record| parse_market_record(record).ok())
            .collect();
        if markets.is_empty() {
            Err("markets API returned no usable market".to_owned())
        } else {
            Ok(markets)
        }
    }

    pub async fn read_available_credits_usd(&self) -> Result<f64, String> {
        let auth = self.auth_header()?;
        let response = request_json(
            &self.http_client,
            &format!("{}/credits/balance", self.network.client_manager_url),
            reqwest::Method::GET,
            &[("authorization", &auth)],
            None,
            CREDITS_READ_TIMEOUT,
        )
        .await
        .map_err(|failure| {
            format!(
                "credits balance check failed: {}",
                describe_upstream_failure(&failure)
            )
        })?;
        let assigned = response.get("assignedCredits").and_then(Value::as_f64);
        let reserved = response.get("reservedCredits").and_then(Value::as_f64);
        let settled = response.get("settledCredits").and_then(Value::as_f64);
        match (assigned, reserved, settled) {
            (Some(assigned_val), Some(reserved_val), Some(settled_val)) => {
                Ok(assigned_val - reserved_val - settled_val)
            }
            _ => Err(
                "credits balance answer has no numeric assigned, reserved and settled credits"
                    .to_owned(),
            ),
        }
    }

    pub async fn pin_job_definition(&self, job_definition: &Value) -> Result<String, String> {
        let canonical = canonical_json(job_definition);
        let content_hash: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();
        if let Some(cached_cid) = self.pin_cache.get(&content_hash) {
            return Ok(cached_cid);
        }
        let auth = format!("Bearer {}", self.network.ipfs_public_jwt);
        let response = request_json(
            &self.http_client,
            &format!("{}/pinning/pinJSONToIPFS", self.network.ipfs_api_url),
            reqwest::Method::POST,
            &[("authorization", &auth)],
            Some(job_definition),
            PIN_TIMEOUT,
        )
        .await
        .map_err(|failure| {
            format!(
                "job definition IPFS pin failed: {}",
                describe_upstream_failure(&failure)
            )
        })?;
        let ipfs_hash = response
            .get("IpfsHash")
            .and_then(Value::as_str)
            .filter(|hash| !hash.is_empty())
            .ok_or_else(|| "IPFS pin answered without a hash".to_owned())?
            .to_owned();
        self.pin_cache.insert(content_hash, ipfs_hash.clone());
        Ok(ipfs_hash)
    }

    fn parse_posted_job(
        response: Result<Value, UpstreamFailure>,
        fallback_address: &str,
    ) -> Result<PostedJob, UpstreamFailure> {
        let body = response?;
        if body.get("tx").is_some_and(Value::is_null) {
            return Err(UpstreamFailure::Status {
                status: 409,
                message: "the job had already ended, so nothing was extended or charged".to_owned(),
                code: Some("ALREADY_TERMINAL".to_owned()),
                retry_after_seconds: None,
            });
        }
        let job_address = body
            .get("job")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(fallback_address);
        if job_address.is_empty() {
            return Err(UpstreamFailure::NoAnswer(
                "job create answered success without a job address".to_owned(),
            ));
        }
        let cost_usd = body
            .get("credits")
            .and_then(|credits| credits.get("costUSD"))
            .and_then(Value::as_f64);
        Ok(PostedJob {
            job_address: job_address.to_owned(),
            cost_usd,
        })
    }

    pub async fn post_job(
        &self,
        ipfs_hash: &str,
        market_address: &str,
        duration_minutes: u32,
        idempotency_key: &str,
    ) -> Result<PostedJob, UpstreamFailure> {
        let auth = self
            .auth_header()
            .map_err(UpstreamFailure::NoAnswer)?;
        let body = json!({
            "ipfsHash": ipfs_hash,
            "market": market_address,
            "timeout": u64::from(duration_minutes) * SECONDS_PER_MINUTE,
        });
        let response = request_json(
            &self.http_client,
            &format!("{}/jobs/list", self.network.client_manager_url),
            reqwest::Method::POST,
            &[("authorization", &auth), ("idempotency-key", idempotency_key)],
            Some(&body),
            FULFILL_ATTEMPT_TIMEOUT,
        )
        .await;
        Self::parse_posted_job(response, "")
    }

    pub async fn extend_job(
        &self,
        job_address: &str,
        duration_minutes: u32,
        idempotency_key: &str,
    ) -> Result<PostedJob, UpstreamFailure> {
        let auth = self
            .auth_header()
            .map_err(UpstreamFailure::NoAnswer)?;
        let body = json!({
            "seconds": u64::from(duration_minutes) * SECONDS_PER_MINUTE,
        });
        let response = request_json(
            &self.http_client,
            &format!("{}/jobs/{job_address}/extend", self.network.client_manager_url),
            reqwest::Method::POST,
            &[("authorization", &auth), ("idempotency-key", idempotency_key)],
            Some(&body),
            FULFILL_ATTEMPT_TIMEOUT,
        )
        .await;
        Self::parse_posted_job(response, job_address)
    }

    pub async fn stop_job(&self, job_address: &str) -> Result<String, String> {
        let auth = self.auth_header()?;
        let url = format!("{}/jobs/{job_address}/stop", self.network.client_manager_url);
        let result = call_with_idempotency_key(
            &format!("nosana-x402:stop:{job_address}"),
            0,
            STOP_ATTEMPT_TIMEOUT,
            Instant::now() + STOP_TOTAL_TIMEOUT,
            |_epoch| {},
            |idempotency_key| {
                let client = self.http_client.clone();
                let url_ref = url.clone();
                let auth_ref = auth.clone();
                async move {
                    let response = request_json(
                        &client,
                        &url_ref,
                        reqwest::Method::POST,
                        &[("authorization", &auth_ref), ("idempotency-key", &idempotency_key)],
                        None,
                        STOP_ATTEMPT_TIMEOUT,
                    )
                    .await?;
                    let outcome = response
                        .get("outcome")
                        .and_then(Value::as_str)
                        .unwrap_or("stopped")
                        .to_owned();
                    Ok(outcome)
                }
            },
        )
        .await;
        result.map_err(|failure| format!("job stop failed: {}", failure.message))
    }

    pub async fn get_job(&self, job_address: &str) -> Result<JobSnapshot, String> {
        let response = request_json(
            &self.http_client,
            &format!("{}/jobs/{job_address}", self.network.indexer_url),
            reqwest::Method::GET,
            &[],
            None,
            JOB_READ_TIMEOUT,
        )
        .await
        .map_err(|failure| {
            format!(
                "job lookup failed: {}",
                describe_upstream_failure(&failure)
            )
        })?;
        let timeout_seconds = response
            .get("timeout")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let state = response
            .get("state")
            .and_then(Value::as_u64)
            .and_then(|code| usize::try_from(code).ok())
            .and_then(|index| JOB_STATES.get(index).copied())
            .unwrap_or("UNKNOWN");
        let started_at_seconds = response
            .get("timeStart")
            .and_then(Value::as_i64)
            .filter(|seconds| *seconds > 0);
        let market_address = response
            .get("market")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let result_cid = response
            .get("ipfsResult")
            .and_then(Value::as_str)
            .filter(|cid| !cid.is_empty() && *cid != EMPTY_RESULT_CID)
            .map(str::to_owned);
        Ok(JobSnapshot {
            address: job_address.to_owned(),
            state,
            timeout_minutes: u32::try_from(timeout_seconds.div_ceil(SECONDS_PER_MINUTE)).unwrap_or(0),
            started_at_seconds,
            market_address,
            job_definition: response.get("jobDefinition").cloned().unwrap_or(Value::Null),
            result_cid,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const VALID_SIG: &str =
        "4nVCqPSq28qcVcbBCYEK84DfKThMdy5JGeofW9r3dMrDprLjS8j6NQBtabR3GewiXtRMpttKUtrHeYJwubTPJ3TE";

    #[test]
    fn canonical_payment_key_ignores_wrapper_whitespace_and_key_order() {
        let tx_b64 = STANDARD.encode(b"same-signed-solana-tx-payload-bytes");
        let header_a = decode_payment_header(&STANDARD.encode(format!(
            r#"{{"x402Version":2,"scheme":"exact","payload":{{"transaction":"{tx_b64}"}}}}"#
        )))
        .expect("decode a");
        let header_b = decode_payment_header(&STANDARD.encode(format!(
            r#"   {{"payload":{{"transaction":" {tx_b64}\n"}},"scheme":"exact","extra":123,"x402Version":2}}"#
        )))
        .expect("decode b");
        assert_eq!(canonical_payment_key(&header_a), canonical_payment_key(&header_b));
    }

    proptest! {
        #[test]
        fn classify_settle_never_rejects_named_tx_or_pending(
            success_kind in 0u8..4,
            tx_kind in 0u8..3,
            reason_kind in 0u8..3,
        ) {
            let success_val = match success_kind {
                0 => Value::Bool(true),
                1 => Value::Bool(false),
                2 => Value::String("true".to_owned()),
                _ => Value::Null,
            };
            let tx_val = match tx_kind {
                0 => Value::String(String::new()),
                1 => Value::String(VALID_SIG.to_owned()),
                _ => Value::String("short".to_owned()),
            };
            let reason_val = match reason_kind {
                0 => Value::String("settlement_pending".to_owned()),
                1 => Value::String("insufficient_funds".to_owned()),
                _ => Value::String("other".to_owned()),
            };
            let answer = json!({ "success": success_val, "transaction": tx_val, "errorReason": reason_val });
            let outcome = classify_settle_answer(&answer);
            let is_settled = matches!(outcome, SettleOutcome::Settled { .. });
            let is_rejected = matches!(outcome, SettleOutcome::Rejected { .. });
            prop_assert_eq!(is_settled, success_kind == 0 && tx_kind == 1);
            if tx_kind != 0 || reason_kind == 0 {
                prop_assert!(!is_rejected);
            }
        }
    }
}
