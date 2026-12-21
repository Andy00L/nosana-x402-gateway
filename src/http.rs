use axum::Router;
use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

use crate::cache::{FreshnessPolicy, RefreshingValue};
use crate::chain::{AvailabilityStatus, MarketAvailability, read_market_availability};
use crate::checkout::{
    CheckoutContext, CheckoutFailure, Fulfillment, PaidReceipt, answer_known_payment, checkout,
    compute_request_hash,
};
use crate::config::{
    GatewayConfig, MAX_RENT_MINUTES, MAX_REQUEST_BODY_BYTES, MIN_EXTEND_MINUTES, MIN_RENT_MINUTES,
};
use crate::endpoints::{derive_service_endpoints, validate_job_definition};
use crate::ledger::{
    ALL_PAYMENT_STATUSES, Ledger, MarkRefundedError, OWED_STATUSES, PaymentRecord, PaymentStatus,
    SETTLED_RESUME_WINDOW_SECONDS, compute_reconciliation, now_unix_seconds,
};
use crate::pricing::{
    GatewayMarket, RentQuote, compute_rent_quote, credits_cover_quote, format_atomic_usd,
};
use crate::rate_limit::{RateLimiter, select_client_ip};
use crate::session::{RentSession, SessionClaims, sign_session, verify_session};
use crate::upstreams::{
    FacilitatorClient, JobSnapshot, NosanaClient, PAYMENT_REQUIRED_HEADER, PAYMENT_SIGNATURE_HEADER,
    build_payment_required_body, canonical_payment_key, decode_payment_header,
    encode_payment_required_header, is_plausible_signature,
};

const REPOSITORY_URL: &str = "https://github.com/Andy00L/nosana-x402-gateway";
// sourceRef: measured 2026-12-19, nosana.mypinata.cloud refuses Python-urllib default User-Agent with 403.
const RESULT_FETCH_NOTE: &str =
    "send a User-Agent header other than Python-urllib's default: the IPFS gateway refuses it with 403";
const REFUNDS_HOW_TO: &str = "A settled row is still being fulfilled until refundable_after; before refunding one, confirm on Nosana that no job was posted for its ipfs_hash on its market. Run each refund_command with the treasury keypair as the signer. When a command is null the payer is unknown: find the sender of tx_signature on-chain first. After a transfer lands, record it with POST /admin/refunds/:payment_key/mark-refunded {\"refund_tx_signature\": \"...\"} to close the row.";

struct MarketIndex {
    markets: Vec<GatewayMarket>,
    by_slug_or_address: HashMap<String, usize>,
}

struct MarketsMemo {
    markets_gen: u64,
    availability_gen: u64,
    body: Bytes,
}

pub struct AppState {
    pub config: GatewayConfig,
    pub nosana: Arc<NosanaClient>,
    pub facilitator: Arc<FacilitatorClient>,
    pub ledger: Arc<Ledger>,
    pub checkout_ctx: Arc<CheckoutContext>,
    pub limiter: RateLimiter,
    markets_cache: RefreshingValue<MarketIndex>,
    availability_cache: RefreshingValue<HashMap<String, MarketAvailability>>,
    quote_credits_cache: RefreshingValue<f64>,
    markets_memo: Mutex<Option<MarketsMemo>>,
    health_body: Bytes,
    guide_body: Bytes,
    challenge_hint: Value,
}

impl AppState {
    pub fn new(
        config: GatewayConfig,
        nosana: Arc<NosanaClient>,
        facilitator: Arc<FacilitatorClient>,
        ledger: Arc<Ledger>,
    ) -> Self {
        let checkout_ctx = Arc::new(CheckoutContext::new(
            Arc::clone(&facilitator),
            Arc::clone(&ledger),
            Arc::clone(&nosana),
            config.min_credits_floor_cents,
        ));
        let health_body = Bytes::from_static(br#"{"status":"ok"}"#);
        let markup_percent = f64::from(config.operator_markup_basis_points) / 100.0;
        let guide_json = json!({
            "service": "nosana-x402-gateway",
            "what": format!("Rent Nosana GPU compute by paying USDC over HTTP with the x402 protocol on {}. No Nosana account, no NOS token and no Solana SDK are needed on the agent side.", config.network.x402_network),
            "protocol": {
                "name": "x402",
                "version": 2,
                "challenge_header": PAYMENT_REQUIRED_HEADER,
                "payment_header": PAYMENT_SIGNATURE_HEADER,
            },
            "flow": [
                format!("1. GET /markets lists GPU tiers with the USD/hour price you pay and the current queue availability. The price is Nosana's market rate plus this gateway operator's {markup_percent}% markup, also on extensions."),
                "2. POST /rent {market, duration_minutes (60 to 1440, Nosana's minimum for credit jobs is an hour), job_definition} answers 402 with x402 PaymentRequirements (amount, payTo) plus an availability block. A market with no idle GPU host is refused with 409 before any payment; add \"require_available\": false to pay anyway and wait for a host.",
                format!("3. Sign a USDC transfer for that amount and POST /rent again with the {PAYMENT_SIGNATURE_HEADER} header: the gateway verifies, settles on Solana, posts the job and returns 200 with deployment_id, endpoints[], a session token and the settlement tx."),
                "4. GET /rent/:id with the session polls status, endpoints, timeout_minutes and, once the job ends, result.",
                "5. POST /rent/:id/extend adds time (another payment); POST /rent/:id/stop ends the rental.",
            ],
            "endpoints": {
                "GET /health": "liveness check, no auth.",
                "GET /markets": "GPU tiers with price and availability, no auth.",
                "POST /rent": "x402-paid: rent a GPU (answers 402 until paid).",
                "GET /rent/:id": "session-auth: deployment status, endpoints and timeout.",
                "POST /rent/:id/extend": "x402-paid and session-auth: add minutes.",
                "POST /rent/:id/stop": "session-auth: stop the rental.",
            },
            "docs": REPOSITORY_URL,
        });
        let guide_body = Bytes::from(serde_json::to_vec(&guide_json).unwrap_or_default());
        let challenge_hint = json!({
            "protocol": "x402",
            "x402_version": 2,
            "what": "Payment is required to continue. This is an x402 challenge, not a charge: no money has moved yet.",
            "how": format!("Sign a USDC transfer of accepts[0].amount to accepts[0].payTo on accepts[0].network, then send this exact request again with the signed x402 payment in the {PAYMENT_SIGNATURE_HEADER} header. An x402 client library performs these steps for you. Sending the same paid request again returns the same receipt, never a second charge."),
            "payment_header": PAYMENT_SIGNATURE_HEADER,
            "amount_units": "accepts[0].amount is USDC in atomic units (6 decimals): 1000000 = 1 USDC.",
        });
        Self {
            config,
            nosana,
            facilitator,
            ledger,
            checkout_ctx,
            limiter: RateLimiter::default_limiter(),
            markets_cache: RefreshingValue::new(FreshnessPolicy {
                fresh_for: Duration::from_secs(60),
                servable_for: Duration::from_secs(180),
            }),
            availability_cache: RefreshingValue::new(FreshnessPolicy {
                fresh_for: Duration::from_secs(10),
                servable_for: Duration::from_secs(60),
            }),
            quote_credits_cache: RefreshingValue::new(FreshnessPolicy {
                fresh_for: Duration::from_secs(15),
                servable_for: Duration::from_secs(60),
            }),
            markets_memo: Mutex::new(None),
            health_body,
            guide_body,
            challenge_hint,
        }
    }

    async fn read_markets(&self) -> Result<crate::cache::VersionedValue<MarketIndex>, String> {
        let nosana = Arc::clone(&self.nosana);
        self.markets_cache
            .get(move || async move {
                let markets = nosana.list_markets().await?;
                let mut by_slug_or_address = HashMap::with_capacity(markets.len() * 2);
                for (index, market) in markets.iter().enumerate() {
                    by_slug_or_address.insert(market.slug.clone(), index);
                    by_slug_or_address.insert(market.address.clone(), index);
                }
                Ok(MarketIndex {
                    markets,
                    by_slug_or_address,
                })
            })
            .await
    }

    async fn read_availability(
        &self,
    ) -> Result<crate::cache::VersionedValue<HashMap<String, MarketAvailability>>, String> {
        let client = self.nosana.http_client().clone();
        let network = self.config.network.clone();
        self.availability_cache
            .get(move || async move { read_market_availability(&client, &network).await })
            .await
    }

    async fn read_quote_credits(&self) -> Result<f64, String> {
        let nosana = Arc::clone(&self.nosana);
        self.quote_credits_cache
            .get(move || async move { nosana.read_available_credits_usd().await })
            .await
            .map(|entry| *entry.value)
    }

    pub async fn warm_caches(&self) {
        let credits_fut = async {
            if self.nosana.has_api_key() {
                let _ = self.read_quote_credits().await;
            }
        };
        let _ = tokio::join!(
            self.read_markets(),
            self.read_availability(),
            self.facilitator.read_fee_payer(),
            credits_fut
        );
    }

    async fn find_market(&self, slug_or_address: &str) -> Result<GatewayMarket, Response> {
        let index = self
            .read_markets()
            .await
            .map_err(|reason| respond_error(StatusCode::BAD_GATEWAY, &reason))?;
        index
            .value
            .by_slug_or_address
            .get(slug_or_address)
            .and_then(|&position| index.value.markets.get(position))
            .cloned()
            .ok_or_else(|| {
                respond_error(
                    StatusCode::NOT_FOUND,
                    &format!("unknown market \"{slug_or_address}\": list valid slugs via GET /markets"),
                )
            })
    }
}

fn json_bytes_response(status: StatusCode, body: Bytes) -> Response {
    (
        status,
        [(
            HeaderName::from_static("content-type"),
            HeaderValue::from_static("application/json"),
        )],
        body,
    )
        .into_response()
}

fn respond_json(status: StatusCode, body: &Value) -> Response {
    let encoded = Bytes::from(serde_json::to_vec(body).unwrap_or_default());
    json_bytes_response(status, encoded)
}

fn respond_error(status: StatusCode, message: &str) -> Response {
    eprintln!("[respond_error] {}: {message}", status.as_u16());
    respond_json(status, &json!({ "error": message }))
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn header_str<'headers>(headers: &'headers HeaderMap, name: &str) -> Option<&'headers str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

fn check_rate_limit(state: &AppState, headers: &HeaderMap, peer: SocketAddr) -> Option<Response> {
    let peer_ip = peer.ip().to_string();
    let client_key = select_client_ip(
        state.config.trust_proxy,
        header_str(headers, "x-forwarded-for"),
        Some(&peer_ip),
    );
    let decision = state.limiter.check(&client_key, now_unix_ms());
    if decision.allowed {
        return None;
    }
    let message = format!(
        "too many requests from this address: retry in {}s",
        decision.retry_after_seconds
    );
    eprintln!("[check_rate_limit] 429: {message}");
    let mut response = respond_json(StatusCode::TOO_MANY_REQUESTS, &json!({ "error": message }));
    if let Ok(header_val) = HeaderValue::from_str(&decision.retry_after_seconds.to_string()) {
        response
            .headers_mut()
            .insert(HeaderName::from_static("retry-after"), header_val);
    }
    Some(response)
}

fn parse_json_object(body: &Bytes) -> Result<serde_json::Map<String, Value>, Response> {
    let parsed: Value = serde_json::from_slice(body)
        .map_err(|_| respond_error(StatusCode::BAD_REQUEST, "request body is not valid JSON"))?;
    match parsed {
        Value::Object(map) => Ok(map),
        _ => Err(respond_error(
            StatusCode::BAD_REQUEST,
            "request body must be a JSON object",
        )),
    }
}

fn read_duration_minutes(value: Option<&Value>, minimum: u32) -> Result<u32, Response> {
    let invalid = || {
        respond_error(
            StatusCode::BAD_REQUEST,
            &format!("\"duration_minutes\" is required: an integer from {minimum} to {MAX_RENT_MINUTES}"),
        )
    };
    let Some(raw) = value else {
        return Err(invalid());
    };
    let Some(as_u64) = raw.as_u64() else {
        return Err(invalid());
    };
    let Ok(minutes) = u32::try_from(as_u64) else {
        return Err(invalid());
    };
    if minutes < minimum || minutes > MAX_RENT_MINUTES {
        return Err(invalid());
    }
    Ok(minutes)
}

fn availability_note(availability: MarketAvailability) -> String {
    match availability.status {
        AvailabilityStatus::NodesAvailable => format!(
            "{} GPU host(s) idle now; a paid job starts immediately",
            availability.nodes_available
        ),
        AvailabilityStatus::Queued => format!(
            "no idle host; {} job(s) queued ahead; renting here needs \"require_available\": false and waits for a host",
            availability.jobs_queued
        ),
        AvailabilityStatus::NoNodesAvailable => {
            "no idle host right now; renting here needs \"require_available\": false and waits for the next host".to_owned()
        }
    }
}

fn format_availability(availability: Result<MarketAvailability, &str>) -> Value {
    match availability {
        Ok(avail) => json!({
            "status": avail.status,
            "nodes_available": avail.nodes_available,
            "jobs_queued": avail.jobs_queued,
            "note": availability_note(avail),
        }),
        Err(_) => json!({
            "status": "unknown",
            "nodes_available": 0,
            "jobs_queued": 0,
            "note": "market queue could not be read right now; availability is unknown",
        }),
    }
}

fn describe_payment(receipt: &PaidReceipt) -> Value {
    json!({
        "tx_signature": receipt.tx_signature,
        "amount_atomic": receipt.amount_atomic.to_string(),
        "amount_usd": format_atomic_usd(receipt.amount_atomic),
    })
}

fn build_rent_next_steps(deployment_id: &str) -> Value {
    json!({
        "status": format!("GET /rent/{deployment_id} with header \"Authorization: Bearer <session>\" to poll status, endpoints, timeout_minutes and result."),
        "extend": format!("POST /rent/{deployment_id}/extend {{\"duration_minutes\": N}} with the session to add time (another x402 payment)."),
        "stop": format!("POST /rent/{deployment_id}/stop with the session to end the rental."),
        "results": "If the job definition exposes a port, endpoints[] carries its live service URL (answers once status is RUNNING). Once the job ends, GET /rent/:id carries result.url, the job's output document on IPFS.",
    })
}

fn build_resource_url(headers: &HeaderMap, path: &str) -> String {
    let host = header_str(headers, "host").unwrap_or("localhost");
    let scheme = header_str(headers, "x-forwarded-proto").unwrap_or("http");
    format!("{scheme}://{host}{path}")
}

fn build_rent_success_response(
    state: &AppState,
    receipt: &PaidReceipt,
    job_definition: &Value,
) -> Response {
    let session = sign_session(
        &SessionClaims {
            deployment_id: receipt.deployment_id.clone(),
            tx_signature: receipt.tx_signature.clone(),
            payer: receipt.payer.clone(),
            started_at: receipt.provisioned_at_seconds,
            minutes: receipt.duration_minutes,
        },
        &state.config.jwt_secret,
        now_unix_seconds(),
    );
    let endpoints = derive_service_endpoints(
        job_definition,
        &receipt.deployment_id,
        state.config.network.expose_domain,
    );
    respond_json(
        StatusCode::OK,
        &json!({
            "deployment_id": receipt.deployment_id,
            "status": if receipt.replayed { "replayed" } else { "QUEUED" },
            "endpoints": endpoints,
            "session": session,
            "payment": describe_payment(receipt),
            "next": build_rent_next_steps(&receipt.deployment_id),
        }),
    )
}

fn build_extend_success_response(
    state: &AppState,
    deployment_id: &str,
    fallback_started_at: i64,
    fallback_minutes: u32,
    receipt: &PaidReceipt,
) -> Response {
    let (started_at, total_minutes) = match state.ledger.deployment_session_summary(deployment_id) {
        Some(summary) => (summary.started_at_seconds, summary.total_paid_minutes),
        None => (
            fallback_started_at,
            if receipt.replayed {
                fallback_minutes
            } else {
                fallback_minutes.saturating_add(receipt.duration_minutes)
            },
        ),
    };
    let session = sign_session(
        &SessionClaims {
            deployment_id: deployment_id.to_owned(),
            tx_signature: receipt.tx_signature.clone(),
            payer: receipt.payer.clone(),
            started_at,
            minutes: total_minutes,
        },
        &state.config.jwt_secret,
        now_unix_seconds(),
    );
    respond_json(
        StatusCode::OK,
        &json!({
            "deployment_id": deployment_id,
            "status": if receipt.replayed { "replayed" } else { "extended" },
            "timeout_minutes": total_minutes,
            "session": session,
            "payment": describe_payment(receipt),
        }),
    )
}

async fn respond_challenge(
    state: &AppState,
    quote: &RentQuote,
    resource_url: &str,
    availability: Option<Result<MarketAvailability, &str>>,
) -> Response {
    if state.nosana.has_api_key() {
        let available_usd = match state.read_quote_credits().await {
            Ok(usd) => usd,
            Err(reason) => return respond_error(StatusCode::SERVICE_UNAVAILABLE, &reason),
        };
        if !credits_cover_quote(
            available_usd,
            quote.nosana_cost_atomic,
            state.config.min_credits_floor_cents,
        ) {
            return respond_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway credits balance cannot cover this rental right now: retry later or pick a cheaper market",
            );
        }
    }
    let requirements = match state
        .facilitator
        .build_requirements(quote, resource_url)
        .await
    {
        Ok(req) => req,
        Err(reason) => return respond_error(StatusCode::BAD_GATEWAY, &reason),
    };
    let challenge = build_payment_required_body(requirements);
    let header_encoded = encode_payment_required_header(&challenge);
    println!(
        "[respond_challenge] 402 quote: market={} minutes={} amountAtomic={}",
        quote.market.slug, quote.duration_minutes, quote.amount_atomic
    );
    let mut body_val = serde_json::to_value(&challenge).unwrap_or(Value::Null);
    if let Some(obj) = body_val.as_object_mut() {
        obj.insert("hint".to_owned(), state.challenge_hint.clone());
        if let Some(avail) = availability {
            obj.insert("availability".to_owned(), format_availability(avail));
        }
    }
    let mut response = respond_json(StatusCode::PAYMENT_REQUIRED, &body_val);
    if let Ok(header_val) = HeaderValue::from_str(&header_encoded) {
        response.headers_mut().insert(
            HeaderName::from_static("payment-required"),
            header_val,
        );
    }
    response
}

async fn get_guide(State(state): State<Arc<AppState>>) -> Response {
    json_bytes_response(StatusCode::OK, state.guide_body.clone())
}

async fn get_health(State(state): State<Arc<AppState>>) -> Response {
    json_bytes_response(StatusCode::OK, state.health_body.clone())
}

async fn list_markets(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if let Some(refusal) = check_rate_limit(&state, &headers, peer) {
        return refusal;
    }
    let (markets_res, avail_res) = tokio::join!(state.read_markets(), state.read_availability());
    let market_index = match markets_res {
        Ok(entry) => entry,
        Err(reason) => return respond_error(StatusCode::BAD_GATEWAY, &reason),
    };
    let avail_gen = avail_res.as_ref().map(|entry| entry.generation).unwrap_or(0);

    {
        let memo_guard = match state.markets_memo.lock() {
            Ok(locked) => locked,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(memo) = memo_guard.as_ref()
            && memo.markets_gen == market_index.generation
            && memo.availability_gen == avail_gen
        {
            return json_bytes_response(StatusCode::OK, memo.body.clone());
        }
    }

    let markup_bps = state.config.operator_markup_basis_points;
    let markets_json: Vec<Value> = market_index
        .value
        .markets
        .iter()
        .map(|market| {
            let quote = compute_rent_quote(market, 60, markup_bps);
            let usd_per_hour: f64 = format_atomic_usd(quote.amount_atomic)
                .parse()
                .unwrap_or(market.usd_per_hour);
            let availability = match &avail_res {
                Ok(avail_entry) => avail_entry
                    .value
                    .get(&market.address)
                    .copied()
                    .ok_or("no queue"),
                Err(_) => Err("read failed"),
            };
            json!({
                "slug": market.slug,
                "name": market.name,
                "address": market.address,
                "type": market.market_type,
                "usd_per_hour": usd_per_hour,
                "nosana_usd_per_hour": market.usd_per_hour,
                "availability": format_availability(availability),
            })
        })
        .collect();
    let payload = json!({
        "operator_markup_percent": f64::from(markup_bps) / 100.0,
        "markets": markets_json,
    });
    let encoded = Bytes::from(serde_json::to_vec(&payload).unwrap_or_default());
    {
        let mut memo_guard = match state.markets_memo.lock() {
            Ok(locked) => locked,
            Err(poisoned) => poisoned.into_inner(),
        };
        *memo_guard = Some(MarketsMemo {
            markets_gen: market_index.generation,
            availability_gen: avail_gen,
            body: encoded.clone(),
        });
    }
    json_bytes_response(StatusCode::OK, encoded)
}

async fn answer_or_join_known_payment(
    state: &AppState,
    known: PaymentRecord,
    fulfillment: &Fulfillment,
    request_hash: &str,
    market_address: Option<&str>,
    duration_minutes: u32,
) -> Result<PaidReceipt, CheckoutFailure> {
    if matches!(
        known.status,
        PaymentStatus::Reserved | PaymentStatus::SettlementPending | PaymentStatus::Settled
    ) {
        if let Some(joined) = state
            .checkout_ctx
            .try_join_in_flight(&known.payment_key, request_hash)
            .await
        {
            return joined;
        }
        if let Some(refreshed) = state.ledger.find(&known.payment_key) {
            return answer_known_payment(
                &refreshed,
                fulfillment,
                request_hash,
                market_address,
                duration_minutes,
            );
        }
    }
    answer_known_payment(
        &known,
        fulfillment,
        request_hash,
        market_address,
        duration_minutes,
    )
}

async fn post_rent(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(refusal) = check_rate_limit(&state, &headers, peer) {
        return refusal;
    }
    let body_map = match parse_json_object(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    let market_key = match body_map
        .get("market")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        Some(key) => key.to_owned(),
        None => {
            return respond_error(
                StatusCode::BAD_REQUEST,
                "\"market\" is required: a market slug (see GET /markets) or address",
            );
        }
    };
    let duration_minutes = match read_duration_minutes(body_map.get("duration_minutes"), MIN_RENT_MINUTES) {
        Ok(minutes) => minutes,
        Err(response) => return response,
    };
    let is_idle_host_required = match body_map.get("require_available") {
        None => true,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => {
            return respond_error(
                StatusCode::BAD_REQUEST,
                "\"require_available\" must be a boolean when provided",
            );
        }
    };
    let job_definition = body_map.get("job_definition").cloned().unwrap_or(Value::Null);
    if let Err(reason) = validate_job_definition(&job_definition) {
        return respond_error(
            StatusCode::BAD_REQUEST,
            &format!("invalid job_definition: {reason}"),
        );
    }

    let fulfillment = Fulfillment::Rent {
        job_definition: job_definition.clone(),
    };
    let payment_header = header_str(&headers, PAYMENT_SIGNATURE_HEADER)
        .or_else(|| header_str(&headers, "payment-signature"));

    let decoded_payment = match payment_header {
        Some(raw_header) => match decode_payment_header(raw_header) {
            Ok(payload) => {
                let payment_key = canonical_payment_key(&payload);
                if let Some(known) = state.ledger.find(&payment_key) {
                    let market_addr_for_hash = known
                        .market_address
                        .as_deref()
                        .filter(|addr| *addr == market_key || known.market_slug == market_key)
                        .unwrap_or(&market_key);
                    let request_hash =
                        compute_request_hash(&fulfillment, market_addr_for_hash, duration_minutes);
                    let known_market = known.market_address.clone();
                    return match answer_or_join_known_payment(
                        &state,
                        known,
                        &fulfillment,
                        &request_hash,
                        known_market.as_deref(),
                        duration_minutes,
                    )
                    .await
                    {
                        Ok(receipt) => build_rent_success_response(&state, &receipt, &job_definition),
                        Err(failure) => respond_error(
                            StatusCode::from_u16(failure.status).unwrap_or(StatusCode::CONFLICT),
                            &failure.message,
                        ),
                    };
                }
                Some((payload, payment_key))
            }
            Err(reason) => return respond_error(StatusCode::PAYMENT_REQUIRED, &reason),
        },
        None => None,
    };

    let market = match state.find_market(&market_key).await {
        Ok(found) => found,
        Err(response) => return response,
    };
    let quote = compute_rent_quote(
        &market,
        duration_minutes,
        state.config.operator_markup_basis_points,
    );
    let availability = match state.read_availability().await {
        Ok(avail_entry) => avail_entry
            .value
            .get(&market.address)
            .copied()
            .ok_or_else(|| format!("market {} has no on-chain queue", market.address)),
        Err(reason) => Err(reason),
    };

    if is_idle_host_required {
        match &availability {
            Err(reason) => {
                return respond_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &format!(
                        "GPU host availability could not be read ({reason}): retry shortly, or send \"require_available\": false to pay without this check"
                    ),
                );
            }
            Ok(avail) if avail.status != AvailabilityStatus::NodesAvailable => {
                return respond_error(
                    StatusCode::CONFLICT,
                    &format!(
                        "no GPU host is idle in this market right now ({}): pick a market with idle hosts from GET /markets, or send \"require_available\": false to pay and wait",
                        availability_note(*avail)
                    ),
                );
            }
            Ok(_) => {}
        }
    }

    let resource_url = build_resource_url(&headers, "/rent");
    let Some((payment_payload, payment_key)) = decoded_payment else {
        let avail_ref = availability.as_ref().copied().map_err(String::as_str);
        return respond_challenge(&state, &quote, &resource_url, Some(avail_ref)).await;
    };

    let requirements = match state
        .facilitator
        .build_requirements(&quote, &resource_url)
        .await
    {
        Ok(req) => req,
        Err(reason) => return respond_error(StatusCode::BAD_GATEWAY, &reason),
    };
    let request_hash = compute_request_hash(&fulfillment, &market.address, duration_minutes);
    match checkout(
        Arc::clone(&state.checkout_ctx),
        payment_payload,
        payment_key,
        request_hash,
        requirements,
        quote,
        fulfillment,
        None,
        None,
    )
    .await
    {
        Ok(receipt) => build_rent_success_response(&state, &receipt, &job_definition),
        Err(failure) => respond_error(
            StatusCode::from_u16(failure.status).unwrap_or(StatusCode::BAD_GATEWAY),
            &failure.message,
        ),
    }
}

async fn get_rental(
    State(state): State<Arc<AppState>>,
    Path(deployment_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(reason) = verify_session(
        header_str(&headers, "authorization"),
        &deployment_id,
        &state.config.jwt_secret,
        now_unix_seconds(),
    ) {
        return respond_error(StatusCode::UNAUTHORIZED, &reason);
    }
    let job = match state.nosana.get_job(&deployment_id).await {
        Ok(snapshot) => snapshot,
        Err(reason) => return respond_error(StatusCode::BAD_GATEWAY, &reason),
    };
    let endpoints = derive_service_endpoints(
        &job.job_definition,
        &job.address,
        state.config.network.expose_domain,
    );
    let result_json = job.result_cid.map(|cid| {
        json!({
            "ipfs_cid": cid,
            "url": format!("{}{cid}", state.config.network.ipfs_gateway_url),
            "fetch_note": RESULT_FETCH_NOTE,
        })
    });
    respond_json(
        StatusCode::OK,
        &json!({
            "deployment_id": job.address,
            "status": job.state,
            "endpoints": endpoints,
            "timeout_minutes": job.timeout_minutes,
            "result": result_json,
        }),
    )
}

fn refuse_if_job_ended(job: &JobSnapshot) -> Option<Response> {
    if job.state == "COMPLETED" || job.state == "STOPPED" {
        return Some(respond_error(
            StatusCode::CONFLICT,
            &format!(
                "deployment has ended ({}): rent a new one instead of extending",
                job.state
            ),
        ));
    }
    None
}

fn respond_extend_checkout(
    state: &AppState,
    deployment_id: &str,
    session: &RentSession,
    result: Result<PaidReceipt, CheckoutFailure>,
) -> Response {
    match result {
        Ok(receipt) => build_extend_success_response(
            state,
            deployment_id,
            session.started_at,
            session.minutes,
            &receipt,
        ),
        Err(failure) => respond_error(
            StatusCode::from_u16(failure.status).unwrap_or(StatusCode::BAD_GATEWAY),
            &failure.message,
        ),
    }
}

async fn post_extend(
    State(state): State<Arc<AppState>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(deployment_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let session = match verify_session(
        header_str(&headers, "authorization"),
        &deployment_id,
        &state.config.jwt_secret,
        now_unix_seconds(),
    ) {
        Ok(verified) => verified,
        Err(reason) => return respond_error(StatusCode::UNAUTHORIZED, &reason),
    };
    if let Some(refusal) = check_rate_limit(&state, &headers, peer) {
        return refusal;
    }
    let body_map = match parse_json_object(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    let added_minutes = match read_duration_minutes(body_map.get("duration_minutes"), MIN_EXTEND_MINUTES) {
        Ok(minutes) => minutes,
        Err(response) => return response,
    };
    let fulfillment = Fulfillment::Extend {
        deployment_id: deployment_id.clone(),
    };
    let request_hash = compute_request_hash(&fulfillment, "", added_minutes);
    let payment_header = header_str(&headers, PAYMENT_SIGNATURE_HEADER)
        .or_else(|| header_str(&headers, "payment-signature"));

    let decoded_payment = match payment_header {
        Some(raw_header) => match decode_payment_header(raw_header) {
            Ok(payload) => {
                let payment_key = canonical_payment_key(&payload);
                if let Some(known) = state.ledger.find(&payment_key) {
                    let known_result = answer_or_join_known_payment(
                        &state,
                        known,
                        &fulfillment,
                        &request_hash,
                        None,
                        added_minutes,
                    )
                    .await;
                    return respond_extend_checkout(&state, &deployment_id, &session, known_result);
                }
                Some((payload, payment_key))
            }
            Err(reason) => return respond_error(StatusCode::PAYMENT_REQUIRED, &reason),
        },
        None => None,
    };

    let resource_url = build_resource_url(&headers, &format!("/rent/{deployment_id}/extend"));

    let mut preloaded_job = None;
    if let Some((payment_payload, payment_key)) = decoded_payment {
        if !state.nosana.has_api_key() {
            return respond_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway is not configured for fulfillment (no Nosana API key): payment refused before any money moved",
            );
        }
        let ledger_market = state
            .ledger
            .deployment_session_summary(&deployment_id)
            .and_then(|summary| summary.market_address);
        if let Some(cached_market_addr) = ledger_market
            && let Ok(market) = state.find_market(&cached_market_addr).await
        {
            let quote = compute_rent_quote(
                &market,
                added_minutes,
                state.config.operator_markup_basis_points,
            );
            if let Ok(requirements) = state
                .facilitator
                .build_requirements(&quote, &resource_url)
                .await
            {
                let read_epoch = state.ledger.credit_epoch();
                let (job_res, verify_res, credits_res) = tokio::join!(
                    state.nosana.get_job(&deployment_id),
                    state.facilitator.verify(&payment_payload, &requirements),
                    state.nosana.read_available_credits_usd()
                );
                let job = match job_res {
                    Ok(snapshot) => snapshot,
                    Err(reason) => return respond_error(StatusCode::BAD_GATEWAY, &reason),
                };
                if let Some(ended_response) = refuse_if_job_ended(&job) {
                    return ended_response;
                }
                if job.market_address == cached_market_addr {
                    let outcome = checkout(
                        Arc::clone(&state.checkout_ctx),
                        payment_payload,
                        payment_key,
                        request_hash,
                        requirements,
                        quote,
                        fulfillment,
                        Some(verify_res),
                        Some((read_epoch, credits_res)),
                    )
                    .await;
                    return respond_extend_checkout(&state, &deployment_id, &session, outcome);
                }
                preloaded_job = Some(job);
            }
        }

        let job = match preloaded_job {
            Some(snapshot) => snapshot,
            None => match state.nosana.get_job(&deployment_id).await {
                Ok(snapshot) => snapshot,
                Err(reason) => return respond_error(StatusCode::BAD_GATEWAY, &reason),
            },
        };
        if let Some(ended_response) = refuse_if_job_ended(&job) {
            return ended_response;
        }
        let market = match state.find_market(&job.market_address).await {
            Ok(found) => found,
            Err(response) => return response,
        };
        let quote = compute_rent_quote(
            &market,
            added_minutes,
            state.config.operator_markup_basis_points,
        );
        let requirements = match state
            .facilitator
            .build_requirements(&quote, &resource_url)
            .await
        {
            Ok(req) => req,
            Err(reason) => return respond_error(StatusCode::BAD_GATEWAY, &reason),
        };
        let outcome = checkout(
            Arc::clone(&state.checkout_ctx),
            payment_payload,
            payment_key,
            request_hash,
            requirements,
            quote,
            fulfillment,
            None,
            None,
        )
        .await;
        return respond_extend_checkout(&state, &deployment_id, &session, outcome);
    }

    let job = match state.nosana.get_job(&deployment_id).await {
        Ok(snapshot) => snapshot,
        Err(reason) => return respond_error(StatusCode::BAD_GATEWAY, &reason),
    };
    if let Some(ended_response) = refuse_if_job_ended(&job) {
        return ended_response;
    }
    let market = match state.find_market(&job.market_address).await {
        Ok(found) => found,
        Err(response) => return response,
    };
    let quote = compute_rent_quote(
        &market,
        added_minutes,
        state.config.operator_markup_basis_points,
    );
    respond_challenge(&state, &quote, &resource_url, None).await
}

async fn post_stop(
    State(state): State<Arc<AppState>>,
    Path(deployment_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(reason) = verify_session(
        header_str(&headers, "authorization"),
        &deployment_id,
        &state.config.jwt_secret,
        now_unix_seconds(),
    ) {
        return respond_error(StatusCode::UNAUTHORIZED, &reason);
    }
    let outcome = match state.nosana.stop_job(&deployment_id).await {
        Ok(stop_outcome) => stop_outcome,
        Err(reason) => return respond_error(StatusCode::BAD_GATEWAY, &reason),
    };
    state.ledger.mark_job_closed(&deployment_id, now_unix_seconds());
    println!("[post_stop] stopped: deployment={deployment_id} outcome={outcome}");
    respond_json(
        StatusCode::OK,
        &json!({
            "deployment_id": deployment_id,
            "status": "STOPPED",
            "outcome": outcome,
        }),
    )
}

fn check_admin(state: &AppState, headers: &HeaderMap) -> Option<Response> {
    let Some(expected) = state.config.admin_token.as_deref() else {
        return Some(respond_error(StatusCode::NOT_FOUND, "not found"));
    };
    let provided = header_str(headers, "x-admin-token").unwrap_or("");
    let is_valid = provided.len() == expected.len()
        && bool::from(provided.as_bytes().ct_eq(expected.as_bytes()));
    if is_valid {
        None
    } else {
        Some(respond_error(
            StatusCode::UNAUTHORIZED,
            "admin token missing or invalid",
        ))
    }
}

fn build_refund_command(usdc_mint: &str, record: &PaymentRecord) -> Option<String> {
    record.payer.as_deref().map(|payer| {
        format!(
            "spl-token transfer {usdc_mint} {} {payer} --fund-recipient",
            format_atomic_usd(record.amount_atomic)
        )
    })
}

fn format_unix_iso8601(unix_seconds: i64) -> String {
    let days_since_epoch = unix_seconds.div_euclid(86_400);
    let seconds_of_day = unix_seconds.rem_euclid(86_400);
    let hour = seconds_of_day / 3600;
    let minute = (seconds_of_day % 3600) / 60;
    let second = seconds_of_day % 60;
    // Howard Hinnant's civil-from-days algorithm (public domain).
    let shifted_days = days_since_epoch + 719_468;
    let era = if shifted_days >= 0 {
        shifted_days
    } else {
        shifted_days - 146_096
    } / 146_097;
    let day_of_era = (shifted_days - era * 146_097) as u64;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = (year_of_era as i64) + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    };
    let final_year = if month <= 2 { year + 1 } else { year };
    format!("{final_year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z")
}

async fn admin_ledger(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(refusal) = check_admin(&state, &headers) {
        return refusal;
    }
    let totals = state.ledger.totals_by_status();
    let recon = compute_reconciliation(&totals);
    let credits = state.nosana.read_available_credits_usd().await;
    let mut ledger_counts = serde_json::Map::new();
    for status in ALL_PAYMENT_STATUSES {
        let count = totals.get(&status).map(|total| total.count).unwrap_or(0);
        ledger_counts.insert(format!("{}_count", status.as_str()), json!(count));
    }
    respond_json(
        StatusCode::OK,
        &json!({
            "ledger": ledger_counts,
            "reconciliation": {
                "usdc_in_atomic": recon.usdc_in_atomic.to_string(),
                "usdc_in_usd": format_atomic_usd(recon.usdc_in_atomic),
                "credits_spent_atomic": recon.credits_spent_atomic.to_string(),
                "custodial_float_atomic": recon.custodial_float_atomic.to_string(),
                "custodial_float_usd": format_atomic_usd(recon.custodial_float_atomic),
                "refunded_atomic": recon.refunded_atomic.to_string(),
                "refunded_usd": format_atomic_usd(recon.refunded_atomic),
                "refund_owed_count": recon.refund_owed_count,
            },
            "nosana_credits": match credits {
                Ok(available) => json!({ "available_usd": available }),
                Err(reason) => json!({ "error": reason }),
            },
        }),
    )
}

async fn admin_refunds(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Some(refusal) = check_admin(&state, &headers) {
        return refusal;
    }
    let usdc_mint = state.config.network.usdc_mint;
    let refunds: Vec<Value> = state
        .ledger
        .list_by_status(&OWED_STATUSES)
        .into_iter()
        .map(|record| {
            let refundable_after = if record.status == PaymentStatus::Settled {
                Some(format_unix_iso8601(
                    record.updated_at_seconds + SETTLED_RESUME_WINDOW_SECONDS,
                ))
            } else {
                None
            };
            let refund_command = build_refund_command(usdc_mint, &record);
            json!({
                "payment_key": record.payment_key,
                "status": record.status.as_str(),
                "tx_signature": record.tx_signature,
                "payer": record.payer,
                "market_slug": record.market_slug,
                "amount_atomic": record.amount_atomic.to_string(),
                "amount_usd": format_atomic_usd(record.amount_atomic),
                "deployment_id": record.deployment_id,
                "ipfs_hash": record.ipfs_hash,
                "refundable_after": refundable_after,
                "refund_command": refund_command,
            })
        })
        .collect();
    let stale: Vec<Value> = state
        .ledger
        .list_stale_reservations(now_unix_seconds())
        .into_iter()
        .map(|record| {
            json!({
                "payment_key": record.payment_key,
                "market_slug": record.market_slug,
                "amount_atomic": record.amount_atomic.to_string(),
                "amount_usd": format_atomic_usd(record.amount_atomic),
                "note": "reservation stuck mid-settle: check the treasury on-chain for a transfer of this amount; if it landed, refund the sender and record it here",
            })
        })
        .collect();
    respond_json(
        StatusCode::OK,
        &json!({
            "refunds": refunds,
            "stale_reservations": stale,
            "how_to": REFUNDS_HOW_TO,
        }),
    )
}

async fn admin_mark_refunded(
    State(state): State<Arc<AppState>>,
    Path(payment_key): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(refusal) = check_admin(&state, &headers) {
        return refusal;
    }
    let body_map = match parse_json_object(&body) {
        Ok(map) => map,
        Err(response) => return response,
    };
    let refund_tx = match body_map
        .get("refund_tx_signature")
        .and_then(Value::as_str)
        .filter(|sig| is_plausible_signature(sig))
    {
        Some(sig) => sig.to_owned(),
        None => {
            return respond_error(
                StatusCode::BAD_REQUEST,
                "\"refund_tx_signature\" is required: the base58 signature of the refund transfer",
            );
        }
    };
    match state
        .ledger
        .mark_refunded(&payment_key, &refund_tx, now_unix_seconds())
    {
        Ok(()) => {
            println!("[admin_mark_refunded] refund recorded: payment={payment_key} refundTx={refund_tx}");
            respond_json(
                StatusCode::OK,
                &json!({
                    "payment_key": payment_key,
                    "status": "refunded",
                    "refund_tx_signature": refund_tx,
                }),
            )
        }
        Err(MarkRefundedError::NotFound(message)) => respond_error(StatusCode::NOT_FOUND, &message),
        Err(MarkRefundedError::NotRefundable(message))
        | Err(MarkRefundedError::DuplicateRefundTx(message)) => {
            respond_error(StatusCode::CONFLICT, &message)
        }
    }
}

async fn fallback_not_found() -> Response {
    respond_error(StatusCode::NOT_FOUND, "not found")
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(get_guide))
        .route("/health", get(get_health))
        .route("/markets", get(list_markets))
        .route("/rent", post(post_rent))
        .route("/rent/{id}", get(get_rental))
        .route("/rent/{id}/extend", post(post_extend))
        .route("/rent/{id}/stop", post(post_stop))
        .route("/admin/ledger", get(admin_ledger))
        .route("/admin/refunds", get(admin_refunds))
        .route(
            "/admin/refunds/{payment_key}/mark-refunded",
            post(admin_mark_refunded),
        )
        .fallback(fallback_not_found)
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES))
        .with_state(state)
}
