use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, broadcast};

use crate::chain::{SignatureChainStatus, read_signature_status};
use crate::config::{FULFILL_ATTEMPT_TIMEOUT, FULFILL_TOTAL_TIMEOUT};
use crate::endpoints::canonical_json;
use crate::ledger::{
    AdvanceError, AdvanceFields, FulfillmentKind, Ledger, NewPayment, OWED_STATUSES, PaymentRecord,
    PaymentStatus, PENDING_SETTLE_TIMEOUT_SECONDS, ReserveOutcome, SETTLED_RESUME_WINDOW_SECONDS,
    now_unix_seconds,
};
use crate::pricing::{RentQuote, format_atomic_usd};
use crate::upstreams::{
    FacilitatorClient, NosanaClient, PaymentRequirements, SettleOutcome, call_with_idempotency_key,
};

pub const RESUME_AFTER_SECONDS: i64 = 300;
pub const RESUME_STOP_SECONDS: i64 = SETTLED_RESUME_WINDOW_SECONDS - 300;
pub const EXPIRY_MARGIN_SECONDS: i64 = 3600;
const FAST_PENDING_POLL_DELAYS_MS: [u64; 3] = [250, 500, 1_000];

#[derive(Debug, Clone)]
pub enum Fulfillment {
    Rent { job_definition: Value },
    Extend { deployment_id: String },
}

impl Fulfillment {
    pub const fn kind(&self) -> FulfillmentKind {
        match self {
            Self::Rent { .. } => FulfillmentKind::Rent,
            Self::Extend { .. } => FulfillmentKind::Extend,
        }
    }

    pub fn deployment_id(&self) -> Option<&str> {
        match self {
            Self::Rent { .. } => None,
            Self::Extend { deployment_id } => Some(deployment_id.as_str()),
        }
    }
}

pub fn compute_request_hash(
    fulfillment: &Fulfillment,
    market_address: &str,
    duration_minutes: u32,
) -> String {
    let preimage = match fulfillment {
        Fulfillment::Rent { job_definition } => {
            format!(
                "rent:{market_address}:{duration_minutes}:{}",
                canonical_json(job_definition)
            )
        }
        Fulfillment::Extend { deployment_id } => {
            format!("extend:{deployment_id}:{duration_minutes}")
        }
    };
    let digest = Sha256::digest(preimage.as_bytes());
    let mut hex_output = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex_output, "{byte:02x}");
    }
    hex_output
}

#[derive(Debug, Clone)]
pub struct PaidReceipt {
    pub duration_minutes: u32,
    pub amount_atomic: u128,
    pub deployment_id: String,
    pub tx_signature: String,
    pub payer: Option<String>,
    pub replayed: bool,
    pub provisioned_at_seconds: i64,
}

#[derive(Debug, Clone)]
pub struct CheckoutFailure {
    pub status: u16,
    pub message: String,
}

#[derive(Debug, Clone, Copy)]
pub struct FulfillmentFailure {
    pub still_pending: bool,
}

#[derive(Clone)]
pub struct InFlightCheckout {
    pub request_hash: String,
    pub sender: broadcast::Sender<Result<PaidReceipt, CheckoutFailure>>,
}

pub struct CheckoutContext {
    pub facilitator: Arc<FacilitatorClient>,
    pub ledger: Arc<Ledger>,
    pub nosana: Arc<NosanaClient>,
    pub min_credits_floor_cents: u64,
    pub in_flight_checkouts: Mutex<HashMap<String, InFlightCheckout>>,
    active_checkouts: AtomicUsize,
    drained_notify: Notify,
}

impl CheckoutContext {
    pub fn new(
        facilitator: Arc<FacilitatorClient>,
        ledger: Arc<Ledger>,
        nosana: Arc<NosanaClient>,
        min_credits_floor_cents: u64,
    ) -> Self {
        Self {
            facilitator,
            ledger,
            nosana,
            min_credits_floor_cents,
            in_flight_checkouts: Mutex::new(HashMap::new()),
            active_checkouts: AtomicUsize::new(0),
            drained_notify: Notify::new(),
        }
    }

    pub async fn drain(&self) {
        loop {
            let notified = self.drained_notify.notified();
            if self.active_checkouts.load(Ordering::Acquire) == 0 {
                return;
            }
            notified.await;
        }
    }

    pub async fn try_join_in_flight(
        &self,
        payment_key: &str,
        request_hash: &str,
    ) -> Option<Result<PaidReceipt, CheckoutFailure>> {
        let mut receiver = {
            let table = match self.in_flight_checkouts.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            let running = table.get(payment_key)?;
            if running.request_hash != request_hash {
                return Some(Err(CheckoutFailure {
                    status: 409,
                    message: "this payment was already used for another request".to_owned(),
                }));
            }
            running.sender.subscribe()
        };
        Some(receiver.recv().await.unwrap_or_else(|_| {
            Err(CheckoutFailure {
                status: 409,
                message: "this payment is still being processed: send the same request again in a few seconds".to_owned(),
            })
        }))
    }
}

struct DetachedCheckoutGuard {
    context: Arc<CheckoutContext>,
    payment_key: String,
    result: Option<Result<PaidReceipt, CheckoutFailure>>,
}

impl Drop for DetachedCheckoutGuard {
    fn drop(&mut self) {
        let sender = {
            let mut table = match self.context.in_flight_checkouts.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            table.remove(&self.payment_key).map(|entry| entry.sender)
        };
        if let Some(tx_channel) = sender {
            let outcome = self.result.take().unwrap_or_else(|| {
                Err(CheckoutFailure {
                    status: 502,
                    message: "checkout task aborted unexpectedly: send the same request again to check the ledger".to_owned(),
                })
            });
            let _ = tx_channel.send(outcome);
        }
        if self.context.active_checkouts.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.context.drained_notify.notify_waiters();
        }
    }
}

fn to_receipt(
    record: &PaymentRecord,
    deployment_id: String,
    replayed: bool,
    provisioned_at_seconds: i64,
) -> PaidReceipt {
    PaidReceipt {
        duration_minutes: record.duration_minutes,
        amount_atomic: record.amount_atomic,
        deployment_id,
        tx_signature: record.tx_signature.clone().unwrap_or_default(),
        payer: record.payer.clone(),
        replayed,
        provisioned_at_seconds,
    }
}

pub fn answer_known_payment(
    record: &PaymentRecord,
    fulfillment: &Fulfillment,
    request_hash: &str,
    market_address: Option<&str>,
    duration_minutes: u32,
) -> Result<PaidReceipt, CheckoutFailure> {
    let matches_request = match record.request_hash.as_deref() {
        Some(stored_hash) => stored_hash == request_hash,
        None => {
            record.kind == fulfillment.kind()
                && record.duration_minutes == duration_minutes
                && (fulfillment.kind() == FulfillmentKind::Rent
                    || record.deployment_id.as_deref() == fulfillment.deployment_id())
                && market_address
                    .zip(record.market_address.as_deref())
                    .is_none_or(|(want, stored)| want == stored)
        }
    };
    if !matches_request {
        return Err(CheckoutFailure {
            status: 409,
            message: "this payment was already used for another request".to_owned(),
        });
    }
    if record.status == PaymentStatus::Provisioned
        && let Some(deployment_id) = &record.deployment_id
    {
        return Ok(to_receipt(
            record,
            deployment_id.clone(),
            true,
            record.updated_at_seconds,
        ));
    }
    if matches!(
        record.status,
        PaymentStatus::Reserved | PaymentStatus::SettlementPending | PaymentStatus::Settled
    ) {
        return Err(CheckoutFailure {
            status: 409,
            message: "this payment is still being processed: send the same request again in a few seconds".to_owned(),
        });
    }
    Err(CheckoutFailure {
        status: 409,
        message: format!(
            "this payment was already submitted to the gateway (status: {})",
            record.status.as_str()
        ),
    })
}

pub async fn fulfill_settled_payment(
    ledger: &Ledger,
    nosana: &NosanaClient,
    record: &PaymentRecord,
    deadline: Instant,
) -> Result<PaidReceipt, FulfillmentFailure> {
    let Some(_guard) = ledger.try_begin_fulfillment(&record.payment_key) else {
        return Err(FulfillmentFailure { still_pending: true });
    };
    let base_key = format!("nosana-x402:{}", record.payment_key);
    let payment_key_for_bump = record.payment_key.clone();
    let posted = match record.kind {
        FulfillmentKind::Rent => match (&record.ipfs_hash, &record.market_address) {
            (Some(ipfs_hash), Some(market_address)) => {
                call_with_idempotency_key(
                    &base_key,
                    record.idempotency_epoch,
                    FULFILL_ATTEMPT_TIMEOUT,
                    deadline,
                    |next_epoch| ledger.bump_idempotency_epoch(&payment_key_for_bump, next_epoch),
                    |idempotency_key| {
                        let hash_ref = ipfs_hash.clone();
                        let market_ref = market_address.clone();
                        let minutes = record.duration_minutes;
                        async move {
                            nosana
                                .post_job(&hash_ref, &market_ref, minutes, &idempotency_key)
                                .await
                        }
                    },
                )
                .await
            }
            _ => Err(crate::upstreams::KeyedCallFailure {
                message: "the ledger row lacks the job details needed to fulfil it".to_owned(),
                may_have_landed: false,
            }),
        },
        FulfillmentKind::Extend => match &record.deployment_id {
            Some(deployment_id) => {
                call_with_idempotency_key(
                    &base_key,
                    record.idempotency_epoch,
                    FULFILL_ATTEMPT_TIMEOUT,
                    deadline,
                    |next_epoch| ledger.bump_idempotency_epoch(&payment_key_for_bump, next_epoch),
                    |idempotency_key| {
                        let dep_ref = deployment_id.clone();
                        let minutes = record.duration_minutes;
                        async move { nosana.extend_job(&dep_ref, minutes, &idempotency_key).await }
                    },
                )
                .await
            }
            None => Err(crate::upstreams::KeyedCallFailure {
                message: "the ledger row lacks the deployment id needed to extend it".to_owned(),
                may_have_landed: false,
            }),
        },
    };

    let now = now_unix_seconds();
    match posted {
        Err(failure) => {
            if failure.may_have_landed {
                eprintln!(
                    "[fulfill_settled_payment] job post unconfirmed, the sweep retries it: tx={:?} reason={}",
                    record.tx_signature, failure.message
                );
                return Err(FulfillmentFailure { still_pending: true });
            }
            if let Err(advance_err) = ledger.advance(
                &record.payment_key,
                PaymentStatus::ProvisionFailed,
                &AdvanceFields {
                    deployment_id: record.deployment_id.clone(),
                    ..AdvanceFields::default()
                },
                now,
            ) {
                eprintln!(
                    "[fulfill_settled_payment] CRITICAL failed to mark provision_failed for {}: {advance_err:?}",
                    record.payment_key
                );
            }
            eprintln!(
                "[fulfill_settled_payment] PAID BUT NOT FULFILLED tx={:?} reason={}",
                record.tx_signature, failure.message
            );
            Err(FulfillmentFailure { still_pending: false })
        }
        Ok(posted_job) => {
            if let Err(advance_err) = ledger.advance(
                &record.payment_key,
                PaymentStatus::Provisioned,
                &AdvanceFields {
                    deployment_id: Some(posted_job.job_address.clone()),
                    ..AdvanceFields::default()
                },
                now,
            ) {
                eprintln!(
                    "[fulfill_settled_payment] CRITICAL job {} posted but ledger advance failed: {advance_err:?}",
                    posted_job.job_address
                );
            }
            let cost_label = posted_job
                .cost_usd
                .map(|cost| format!("{cost}"))
                .unwrap_or_else(|| "unreported".to_owned());
            println!(
                "[fulfill_settled_payment] {} {}: charged {} USD, Nosana cost {} USD, tx={}",
                record.kind.as_str(),
                posted_job.job_address,
                format_atomic_usd(record.amount_atomic),
                cost_label,
                record.tx_signature.as_deref().unwrap_or("")
            );
            Ok(to_receipt(record, posted_job.job_address, false, now))
        }
    }
}

async fn fast_poll_pending_settlement(
    nosana: &NosanaClient,
    tx_signature: &str,
) -> SignatureChainStatus {
    for delay_ms in FAST_PENDING_POLL_DELAYS_MS {
        match read_signature_status(nosana.http_client(), nosana.network(), tx_signature).await {
            Ok(SignatureChainStatus::Confirmed) => return SignatureChainStatus::Confirmed,
            Ok(SignatureChainStatus::Failed(reason)) => return SignatureChainStatus::Failed(reason),
            Ok(SignatureChainStatus::Pending) | Err(_) => {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            }
        }
    }
    read_signature_status(nosana.http_client(), nosana.network(), tx_signature)
        .await
        .unwrap_or(SignatureChainStatus::Pending)
}

#[allow(clippy::too_many_arguments)]
async fn run_checkout(
    context: &CheckoutContext,
    payment_payload: &Value,
    payment_key: &str,
    request_hash: &str,
    requirements: &PaymentRequirements,
    quote: &RentQuote,
    fulfillment: &Fulfillment,
    prechecked_verify: Option<Result<Option<String>, (u16, String)>>,
    prechecked_credits: Option<(u64, Result<f64, String>)>,
) -> Result<PaidReceipt, CheckoutFailure> {
    if !context.nosana.has_api_key() {
        return Err(CheckoutFailure {
            status: 503,
            message: "gateway is not configured for fulfillment (no Nosana API key): payment refused before any money moved".to_owned(),
        });
    }
    if let Some(known) = context.ledger.find(payment_key) {
        return answer_known_payment(
            &known,
            fulfillment,
            request_hash,
            Some(&quote.market.address),
            quote.duration_minutes,
        );
    }

    let (verified, credits_read_epoch, available_credits, pinned) =
        match (prechecked_verify, prechecked_credits) {
            (Some(verify_res), Some((read_epoch, credits_res))) => {
                let pin_res = match fulfillment {
                    Fulfillment::Rent { job_definition } => context
                        .nosana
                        .pin_job_definition(job_definition)
                        .await
                        .map(Some),
                    Fulfillment::Extend { .. } => Ok(None),
                };
                (verify_res, read_epoch, credits_res, pin_res)
            }
            _ => {
                let read_epoch = context.ledger.credit_epoch();
                let verify_fut = context.facilitator.verify(payment_payload, requirements);
                let credits_fut = context.nosana.read_available_credits_usd();
                let pin_fut = async {
                    match fulfillment {
                        Fulfillment::Rent { job_definition } => context
                            .nosana
                            .pin_job_definition(job_definition)
                            .await
                            .map(Some),
                        Fulfillment::Extend { .. } => Ok(None),
                    }
                };
                let (verify_res, credits_res, pin_res) =
                    tokio::join!(verify_fut, credits_fut, pin_fut);
                (verify_res, read_epoch, credits_res, pin_res)
            }
        };

    let verified_payer = verified.map_err(|(status, message)| CheckoutFailure { status, message })?;
    let available_credits_usd = available_credits.map_err(|message| CheckoutFailure {
        status: 503,
        message,
    })?;
    let ipfs_hash = pinned.map_err(|message| CheckoutFailure {
        status: 502,
        message: format!("{message}: no money moved"),
    })?;

    let new_payment = NewPayment {
        payment_key: payment_key.to_owned(),
        kind: fulfillment.kind(),
        market_slug: quote.market.slug.clone(),
        market_address: quote.market.address.clone(),
        ipfs_hash,
        duration_minutes: quote.duration_minutes,
        amount_atomic: quote.amount_atomic,
        nosana_cost_atomic: quote.nosana_cost_atomic,
        deployment_id: fulfillment.deployment_id().map(str::to_owned),
        request_hash: request_hash.to_owned(),
    };

    match context.ledger.reserve_if_credits_cover(
        &new_payment,
        available_credits_usd,
        credits_read_epoch,
        context.min_credits_floor_cents,
        now_unix_seconds(),
    ) {
        ReserveOutcome::Reserved => {}
        ReserveOutcome::AlreadyExists(existing) => {
            return answer_known_payment(
                &existing,
                fulfillment,
                request_hash,
                Some(&quote.market.address),
                quote.duration_minutes,
            );
        }
        ReserveOutcome::InsufficientCredits => {
            return Err(CheckoutFailure {
                status: 503,
                message: "gateway credits balance cannot cover this rental right now: retry later or pick a cheaper market".to_owned(),
            });
        }
    }

    let settle_outcome = context
        .facilitator
        .settle(payment_payload, requirements)
        .await;
    let now = now_unix_seconds();

    let tx_signature = match settle_outcome {
        SettleOutcome::Rejected { reason } => {
            let _ = context.ledger.advance(
                payment_key,
                PaymentStatus::SettleRejected,
                &AdvanceFields::default(),
                now,
            );
            return Err(CheckoutFailure {
                status: 402,
                message: format!("payment settlement failed: {reason}"),
            });
        }
        SettleOutcome::Unknown {
            reason,
            transaction,
        } => {
            let fields = AdvanceFields {
                tx_signature: transaction.clone(),
                ..AdvanceFields::default()
            };
            if context
                .ledger
                .advance(payment_key, PaymentStatus::SettleUnknown, &fields, now)
                .is_err()
            {
                let _ = context.ledger.advance(
                    payment_key,
                    PaymentStatus::SettleUnknown,
                    &AdvanceFields::default(),
                    now,
                );
            }
            eprintln!(
                "[run_checkout] settle outcome unknown, kept for reconciliation: {reason} tx={transaction:?}"
            );
            return Err(CheckoutFailure {
                status: 502,
                message: format!(
                    "{reason}: the payment is recorded for reconciliation, keep your payment header"
                ),
            });
        }
        SettleOutcome::Pending { transaction, payer } => {
            let pending_fields = AdvanceFields {
                tx_signature: Some(transaction.clone()),
                payer: verified_payer.or(payer),
                deployment_id: None,
            };
            match context.ledger.advance(
                payment_key,
                PaymentStatus::SettlementPending,
                &pending_fields,
                now,
            ) {
                Ok(()) => {}
                Err(AdvanceError::DuplicateTxSignature {
                    owner_payment_key: Some(_),
                    message,
                }) => {
                    let _ = context.ledger.advance(
                        payment_key,
                        PaymentStatus::SettleRejected,
                        &AdvanceFields::default(),
                        now,
                    );
                    eprintln!("[run_checkout] duplicate tx_signature on pending: {message} tx={transaction}");
                    return Err(CheckoutFailure { status: 409, message });
                }
                Err(other_error) => {
                    let _ = context.ledger.advance(
                        payment_key,
                        PaymentStatus::SettleUnknown,
                        &AdvanceFields::default(),
                        now,
                    );
                    return Err(CheckoutFailure {
                        status: 409,
                        message: format!("{other_error:?}"),
                    });
                }
            }
            match fast_poll_pending_settlement(&context.nosana, &transaction).await {
                SignatureChainStatus::Confirmed => {
                    let _ = context.ledger.advance(
                        payment_key,
                        PaymentStatus::Settled,
                        &AdvanceFields::default(),
                        now_unix_seconds(),
                    );
                    transaction
                }
                SignatureChainStatus::Failed(chain_reason) => {
                    let _ = context.ledger.advance(
                        payment_key,
                        PaymentStatus::SettleRejected,
                        &AdvanceFields::default(),
                        now_unix_seconds(),
                    );
                    return Err(CheckoutFailure {
                        status: 402,
                        message: format!("payment failed on-chain: {chain_reason}"),
                    });
                }
                SignatureChainStatus::Pending => {
                    eprintln!(
                        "[run_checkout] settlement still pending on-chain, sweep will reconcile: tx={transaction}"
                    );
                    return Err(CheckoutFailure {
                        status: 502,
                        message: format!(
                            "payment settlement is pending on-chain: send the same request again shortly to get the receipt (tx {transaction})"
                        ),
                    });
                }
            }
        }
        SettleOutcome::Settled { transaction, payer } => {
            let settled_fields = AdvanceFields {
                tx_signature: Some(transaction.clone()),
                payer: verified_payer.or(payer),
                deployment_id: None,
            };
            match context.ledger.advance(
                payment_key,
                PaymentStatus::Settled,
                &settled_fields,
                now,
            ) {
                Ok(()) => transaction,
                Err(AdvanceError::DuplicateTxSignature {
                    owner_payment_key: Some(_),
                    message,
                }) => {
                    let _ = context.ledger.advance(
                        payment_key,
                        PaymentStatus::SettleRejected,
                        &AdvanceFields::default(),
                        now,
                    );
                    eprintln!("[run_checkout] duplicate tx_signature rejected: {message} tx={transaction}");
                    return Err(CheckoutFailure { status: 409, message });
                }
                Err(AdvanceError::DuplicateTxSignature {
                    owner_payment_key: None,
                    message,
                })
                | Err(AdvanceError::InvalidTransition(message)) => {
                    let _ = context.ledger.advance(
                        payment_key,
                        PaymentStatus::SettleUnknown,
                        &AdvanceFields::default(),
                        now,
                    );
                    eprintln!("[run_checkout] {message} tx={transaction}");
                    return Err(CheckoutFailure { status: 409, message });
                }
            }
        }
    };

    let Some(settled_record) = context.ledger.find(payment_key) else {
        return Err(CheckoutFailure {
            status: 502,
            message: format!(
                "payment settled but disappeared from ledger: keep transaction signature {tx_signature}"
            ),
        });
    };

    let fulfilled = fulfill_settled_payment(
        &context.ledger,
        &context.nosana,
        &settled_record,
        Instant::now() + FULFILL_TOTAL_TIMEOUT,
    )
    .await;

    match fulfilled {
        Ok(receipt) => Ok(receipt),
        Err(failure) => {
            let kind_name = fulfillment.kind().as_str();
            let message = if failure.still_pending {
                format!(
                    "payment settled but Nosana has not confirmed the {kind_name} yet: the gateway keeps retrying, send the same request again later to get the receipt (tx {tx_signature})"
                )
            } else {
                format!(
                    "payment settled but the {kind_name} failed: the payment is recorded for refund, keep transaction signature {tx_signature}"
                )
            };
            Err(CheckoutFailure {
                status: 502,
                message,
            })
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn checkout(
    context: Arc<CheckoutContext>,
    payment_payload: Value,
    payment_key: String,
    request_hash: String,
    requirements: PaymentRequirements,
    quote: RentQuote,
    fulfillment: Fulfillment,
    prechecked_verify: Option<Result<Option<String>, (u16, String)>>,
    prechecked_credits: Option<(u64, Result<f64, String>)>,
) -> Result<PaidReceipt, CheckoutFailure> {
    let (mut receiver, should_spawn) = {
        let mut table = match context.in_flight_checkouts.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(running) = table.get(&payment_key) {
            if running.request_hash != request_hash {
                return Err(CheckoutFailure {
                    status: 409,
                    message: "this payment was already used for another request".to_owned(),
                });
            }
            (running.sender.subscribe(), false)
        } else {
            let (sender, rx) = broadcast::channel(1);
            table.insert(
                payment_key.clone(),
                InFlightCheckout {
                    request_hash: request_hash.clone(),
                    sender,
                },
            );
            context.active_checkouts.fetch_add(1, Ordering::AcqRel);
            (rx, true)
        }
    };

    if should_spawn {
        let task_context = Arc::clone(&context);
        let task_key = payment_key.clone();
        tokio::spawn(async move {
            let mut guard = DetachedCheckoutGuard {
                context: Arc::clone(&task_context),
                payment_key: task_key.clone(),
                result: None,
            };
            let outcome = run_checkout(
                &task_context,
                &payment_payload,
                &task_key,
                &request_hash,
                &requirements,
                &quote,
                &fulfillment,
                prechecked_verify,
                prechecked_credits,
            )
            .await;
            guard.result = Some(outcome);
        });
    }

    receiver.recv().await.unwrap_or_else(|_| {
        Err(CheckoutFailure {
            status: 409,
            message: "this payment is still being processed: send the same request again in a few seconds".to_owned(),
        })
    })
}

pub async fn reconcile_pending_settlements(
    ledger: &Ledger,
    nosana: &NosanaClient,
    now_seconds: i64,
) -> usize {
    let pending_rows = ledger.list_by_status(&[PaymentStatus::SettlementPending]);
    let mut reconciled_count = 0usize;
    for record in pending_rows {
        let Some(tx_sig) = record.tx_signature.as_deref() else {
            let _ = ledger.advance(
                &record.payment_key,
                PaymentStatus::SettleUnknown,
                &AdvanceFields::default(),
                now_seconds,
            );
            reconciled_count += 1;
            continue;
        };
        match read_signature_status(nosana.http_client(), nosana.network(), tx_sig).await {
            Ok(SignatureChainStatus::Confirmed) => {
                if ledger
                    .advance(
                        &record.payment_key,
                        PaymentStatus::Settled,
                        &AdvanceFields::default(),
                        now_seconds,
                    )
                    .is_ok()
                {
                    if let Some(settled_row) = ledger.find(&record.payment_key) {
                        let _ = fulfill_settled_payment(
                            ledger,
                            nosana,
                            &settled_row,
                            Instant::now() + FULFILL_TOTAL_TIMEOUT,
                        )
                        .await;
                    }
                    reconciled_count += 1;
                }
            }
            Ok(SignatureChainStatus::Failed(reason)) => {
                eprintln!(
                    "[reconcile_pending_settlements] on-chain failure for {}: {reason}",
                    record.payment_key
                );
                let _ = ledger.advance(
                    &record.payment_key,
                    PaymentStatus::SettleRejected,
                    &AdvanceFields::default(),
                    now_seconds,
                );
                reconciled_count += 1;
            }
            Ok(SignatureChainStatus::Pending) | Err(_) => {
                if now_seconds - record.updated_at_seconds >= PENDING_SETTLE_TIMEOUT_SECONDS {
                    let _ = ledger.advance(
                        &record.payment_key,
                        PaymentStatus::SettleUnknown,
                        &AdvanceFields::default(),
                        now_seconds,
                    );
                    reconciled_count += 1;
                }
            }
        }
    }
    reconciled_count
}

pub async fn resume_settled_payments(
    ledger: &Ledger,
    nosana: &NosanaClient,
    now_seconds: i64,
) -> usize {
    let resumable: Vec<PaymentRecord> = ledger
        .list_by_status(&[PaymentStatus::Settled])
        .into_iter()
        .filter(|record| {
            let age_seconds = now_seconds - record.updated_at_seconds;
            let has_details = match record.kind {
                FulfillmentKind::Rent => record.ipfs_hash.is_some() && record.market_address.is_some(),
                FulfillmentKind::Extend => record.deployment_id.is_some(),
            };
            has_details && (RESUME_AFTER_SECONDS..=RESUME_STOP_SECONDS).contains(&age_seconds)
        })
        .collect();
    let count = resumable.len();
    for record in resumable {
        let _ = fulfill_settled_payment(
            ledger,
            nosana,
            &record,
            Instant::now() + FULFILL_TOTAL_TIMEOUT,
        )
        .await;
    }
    count
}

pub async fn sweep_ledger(ledger: &Ledger, nosana: &NosanaClient) -> (usize, usize, usize, usize) {
    let now = now_unix_seconds();
    let reconciled = reconcile_pending_settlements(ledger, nosana, now).await;
    let resumed = resume_settled_payments(ledger, nosana, now_unix_seconds()).await;
    let owed_count = ledger.list_by_status(&OWED_STATUSES).len();
    let stale_count = ledger.list_stale_reservations(now_unix_seconds()).len();
    if reconciled > 0 || resumed > 0 || owed_count > 0 || stale_count > 0 {
        eprintln!(
            "[sweep_ledger] reconciled={reconciled} resumed={resumed} owed={owed_count} staleReservations={stale_count}: details in GET /admin/refunds"
        );
    }
    (reconciled, resumed, owed_count, stale_count)
}

pub async fn stop_expired_jobs(ledger: &Ledger, nosana: &NosanaClient, now_seconds: i64) -> usize {
    let mut stopped_count = 0usize;
    for deployment_id in ledger.list_open_jobs(now_seconds - EXPIRY_MARGIN_SECONDS) {
        let Ok(job) = nosana.get_job(&deployment_id).await else {
            continue;
        };
        if job.state == "COMPLETED" || job.state == "STOPPED" {
            ledger.mark_job_closed(&deployment_id, now_seconds);
            continue;
        }
        let overrun_seconds = match job.started_at_seconds {
            Some(started_at) => now_seconds - (started_at + i64::from(job.timeout_minutes) * 60),
            None => 0,
        };
        if job.state != "RUNNING" || overrun_seconds < EXPIRY_MARGIN_SECONDS {
            continue;
        }
        if let Ok(outcome) = nosana.stop_job(&deployment_id).await {
            ledger.mark_job_closed(&deployment_id, now_seconds);
            stopped_count += 1;
            eprintln!(
                "[stop_expired_jobs] stopped {deployment_id}, {:.1} h past its {} min timeout: {outcome}",
                (overrun_seconds as f64) / 3600.0,
                job.timeout_minutes
            );
        }
    }
    stopped_count
}
