use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::pricing::credits_cover_quote;

pub const STALE_RESERVATION_SECONDS: i64 = 900;
pub const PENDING_SETTLE_TIMEOUT_SECONDS: i64 = 180;
pub const SETTLED_RESUME_WINDOW_SECONDS: i64 = 86_400;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PaymentStatus {
    Reserved,
    SettlementPending,
    Settled,
    Provisioned,
    ProvisionFailed,
    SettleUnknown,
    SettleRejected,
    Refunded,
}

pub const ALL_PAYMENT_STATUSES: [PaymentStatus; 8] = [
    PaymentStatus::Reserved,
    PaymentStatus::SettlementPending,
    PaymentStatus::Settled,
    PaymentStatus::Provisioned,
    PaymentStatus::ProvisionFailed,
    PaymentStatus::SettleUnknown,
    PaymentStatus::SettleRejected,
    PaymentStatus::Refunded,
];

pub const OWED_STATUSES: [PaymentStatus; 4] = [
    PaymentStatus::SettlementPending,
    PaymentStatus::Settled,
    PaymentStatus::ProvisionFailed,
    PaymentStatus::SettleUnknown,
];

impl PaymentStatus {
    pub const fn index(self) -> usize {
        match self {
            Self::Reserved => 0,
            Self::SettlementPending => 1,
            Self::Settled => 2,
            Self::Provisioned => 3,
            Self::ProvisionFailed => 4,
            Self::SettleUnknown => 5,
            Self::SettleRejected => 6,
            Self::Refunded => 7,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Reserved => "reserved",
            Self::SettlementPending => "settlement_pending",
            Self::Settled => "settled",
            Self::Provisioned => "provisioned",
            Self::ProvisionFailed => "provision_failed",
            Self::SettleUnknown => "settle_unknown",
            Self::SettleRejected => "settle_rejected",
            Self::Refunded => "refunded",
        }
    }

    pub fn from_str(text: &str) -> Option<Self> {
        match text {
            "reserved" => Some(Self::Reserved),
            "settlement_pending" => Some(Self::SettlementPending),
            "settled" => Some(Self::Settled),
            "provisioned" => Some(Self::Provisioned),
            "provision_failed" => Some(Self::ProvisionFailed),
            "settle_unknown" => Some(Self::SettleUnknown),
            "settle_rejected" => Some(Self::SettleRejected),
            "refunded" => Some(Self::Refunded),
            _ => None,
        }
    }
}

/// Pure transition table enforced by both the SQL WHERE clause and formal verification.
pub const fn can_transition(from: PaymentStatus, target: PaymentStatus) -> bool {
    match target {
        PaymentStatus::Reserved => false,
        PaymentStatus::SettlementPending => matches!(from, PaymentStatus::Reserved),
        PaymentStatus::Settled => matches!(from, PaymentStatus::Reserved | PaymentStatus::SettlementPending),
        PaymentStatus::SettleUnknown => {
            matches!(from, PaymentStatus::Reserved | PaymentStatus::SettlementPending)
        }
        PaymentStatus::SettleRejected => {
            matches!(from, PaymentStatus::Reserved | PaymentStatus::SettlementPending)
        }
        PaymentStatus::Provisioned => matches!(from, PaymentStatus::Settled),
        PaymentStatus::ProvisionFailed => matches!(from, PaymentStatus::Settled),
        PaymentStatus::Refunded => matches!(
            from,
            PaymentStatus::ProvisionFailed
                | PaymentStatus::SettleUnknown
                | PaymentStatus::Settled
                | PaymentStatus::Reserved
                | PaymentStatus::SettlementPending
        ),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FulfillmentKind {
    Rent,
    Extend,
}

impl FulfillmentKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Rent => "rent",
            Self::Extend => "extend",
        }
    }

    pub fn from_str(text: &str) -> Self {
        if text == "extend" {
            Self::Extend
        } else {
            Self::Rent
        }
    }
}

#[derive(Debug, Clone)]
pub struct PaymentRecord {
    pub payment_key: String,
    pub status: PaymentStatus,
    pub kind: FulfillmentKind,
    pub tx_signature: Option<String>,
    pub payer: Option<String>,
    pub market_slug: String,
    pub market_address: Option<String>,
    pub ipfs_hash: Option<String>,
    pub duration_minutes: u32,
    pub amount_atomic: u128,
    pub nosana_cost_atomic: u128,
    pub deployment_id: Option<String>,
    pub request_hash: Option<String>,
    pub idempotency_epoch: u32,
    pub updated_at_seconds: i64,
}

#[derive(Debug, Clone)]
pub struct NewPayment {
    pub payment_key: String,
    pub kind: FulfillmentKind,
    pub market_slug: String,
    pub market_address: String,
    pub ipfs_hash: Option<String>,
    pub duration_minutes: u32,
    pub amount_atomic: u128,
    pub nosana_cost_atomic: u128,
    pub deployment_id: Option<String>,
    pub request_hash: String,
}

#[derive(Debug, Clone, Default)]
pub struct AdvanceFields {
    pub tx_signature: Option<String>,
    pub payer: Option<String>,
    pub deployment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdvanceError {
    InvalidTransition(String),
    DuplicateTxSignature {
        owner_payment_key: Option<String>,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarkRefundedError {
    NotFound(String),
    NotRefundable(String),
    DuplicateRefundTx(String),
}

#[derive(Debug, Clone)]
pub enum ReserveOutcome {
    Reserved,
    AlreadyExists(Box<PaymentRecord>),
    InsufficientCredits,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StatusTotal {
    pub count: u64,
    pub total_atomic: u128,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReconciliationTotals {
    pub usdc_in_atomic: u128,
    pub credits_spent_atomic: u128,
    pub custodial_float_atomic: u128,
    pub refunded_atomic: u128,
    pub refund_owed_count: u64,
}

/// Pure zero-allocation reconciliation arithmetic: usdc_in == credits_spent + custodial_float + refunded.
pub fn compute_reconciliation_from_array(totals: &[StatusTotal; 8]) -> ReconciliationTotals {
    let credits_spent_atomic = totals[PaymentStatus::Provisioned.index()].total_atomic;
    let mut custodial_float_atomic = 0u128;
    let mut refund_owed_count = 0u64;
    let mut owed_idx = 0usize;
    while owed_idx < OWED_STATUSES.len() {
        let entry = totals[OWED_STATUSES[owed_idx].index()];
        custodial_float_atomic = custodial_float_atomic.saturating_add(entry.total_atomic);
        refund_owed_count = refund_owed_count.saturating_add(entry.count);
        owed_idx += 1;
    }
    let refunded_atomic = totals[PaymentStatus::Refunded.index()].total_atomic;
    let usdc_in_atomic = credits_spent_atomic
        .saturating_add(custodial_float_atomic)
        .saturating_add(refunded_atomic);
    ReconciliationTotals {
        usdc_in_atomic,
        credits_spent_atomic,
        custodial_float_atomic,
        refunded_atomic,
        refund_owed_count,
    }
}

/// Pure reconciliation arithmetic: usdc_in == credits_spent + custodial_float + refunded.
pub fn compute_reconciliation(totals: &HashMap<PaymentStatus, StatusTotal>) -> ReconciliationTotals {
    let mut by_index = [StatusTotal::default(); 8];
    for status in ALL_PAYMENT_STATUSES {
        if let Some(&entry) = totals.get(&status) {
            by_index[status.index()] = entry;
        }
    }
    compute_reconciliation_from_array(&by_index)
}

#[derive(Debug, Clone)]
pub struct DeploymentSummary {
    pub started_at_seconds: i64,
    pub total_paid_minutes: u32,
    pub market_address: Option<String>,
}

/// RAII guard preventing mark_refunded or a second sweep from touching an in-flight fulfillment.
pub struct FulfillmentGuard {
    payment_key: String,
    inner: Arc<Mutex<LedgerInner>>,
}

impl Drop for FulfillmentGuard {
    fn drop(&mut self) {
        let mut guard = match self.inner.lock() {
            Ok(locked) => locked,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.active_fulfillments.remove(&self.payment_key);
    }
}

pub fn now_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

const SELECT_COLUMNS: &str = "payment_key, status, kind, tx_signature, payer, market_slug, market_address, ipfs_hash, \
    duration_minutes, amount_atomic, nosana_cost_atomic, deployment_id, \
    request_hash, idempotency_epoch, updated_at";

const LATER_COLUMNS: [(&str, &str); 8] = [
    ("refund_tx_signature", "TEXT"),
    ("kind", "TEXT NOT NULL DEFAULT 'rent'"),
    ("market_address", "TEXT"),
    ("ipfs_hash", "TEXT"),
    ("job_closed_at", "INTEGER"),
    ("request_hash", "TEXT"),
    ("nosana_cost_atomic", "TEXT"),
    ("idempotency_epoch", "INTEGER NOT NULL DEFAULT 0"),
];

struct LedgerInner {
    connection: Connection,
    provision_epoch: u64,
    oldest_dropped_epoch: u64,
    recent_provisions: Vec<(u64, u128)>,
    active_fulfillments: HashSet<String>,
}

pub struct Ledger {
    inner: Arc<Mutex<LedgerInner>>,
}

impl Ledger {
    pub fn open(database_path: &str) -> Result<Self, String> {
        if database_path != ":memory:"
            && let Some(parent_dir) = Path::new(database_path).parent()
            && !parent_dir.as_os_str().is_empty()
        {
            fs::create_dir_all(parent_dir)
                .map_err(|io_error| format!("cannot create ledger dir: {io_error}"))?;
        }
        let connection = if database_path == ":memory:" {
            Connection::open_in_memory()
        } else {
            Connection::open(database_path)
        }
        .map_err(|sql_error| format!("cannot open ledger database: {sql_error}"))?;

        connection
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 PRAGMA synchronous = FULL;
                 PRAGMA busy_timeout = 5000;
                 CREATE TABLE IF NOT EXISTS settlements (
                   payment_key         TEXT PRIMARY KEY,
                   status              TEXT NOT NULL,
                   tx_signature        TEXT UNIQUE,
                   payer               TEXT,
                   market_slug         TEXT NOT NULL,
                   duration_minutes    INTEGER NOT NULL,
                   amount_atomic       TEXT NOT NULL,
                   deployment_id       TEXT,
                   created_at          INTEGER NOT NULL,
                   updated_at          INTEGER NOT NULL
                 );",
            )
            .map_err(|sql_error| format!("ledger init failed: {sql_error}"))?;

        let existing_columns: HashSet<String> = {
            let mut stmt = connection
                .prepare("PRAGMA table_info(settlements)")
                .map_err(|sql_error| format!("table_info failed: {sql_error}"))?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .map_err(|sql_error| format!("table_info query failed: {sql_error}"))?;
            let mut set = HashSet::new();
            for column in rows {
                set.insert(column.map_err(|sql_error| format!("column read failed: {sql_error}"))?);
            }
            set
        };

        for (column_name, column_type) in LATER_COLUMNS {
            if !existing_columns.contains(column_name) {
                connection
                    .execute(
                        &format!("ALTER TABLE settlements ADD COLUMN {column_name} {column_type}"),
                        [],
                    )
                    .map_err(|sql_error| format!("alter table {column_name} failed: {sql_error}"))?;
            }
        }

        connection
            .execute_batch(
                "CREATE UNIQUE INDEX IF NOT EXISTS settlements_refund_tx_unique
                   ON settlements(refund_tx_signature) WHERE refund_tx_signature IS NOT NULL;
                 CREATE INDEX IF NOT EXISTS settlements_active_status
                   ON settlements(status, created_at)
                   WHERE status IN ('reserved', 'settlement_pending', 'settled', 'provision_failed', 'settle_unknown');
                 CREATE INDEX IF NOT EXISTS settlements_open_jobs
                   ON settlements(deployment_id, updated_at)
                   WHERE kind = 'rent' AND status = 'provisioned' AND job_closed_at IS NULL;
                 CREATE INDEX IF NOT EXISTS settlements_deployment_provisioned
                   ON settlements(deployment_id)
                   WHERE status = 'provisioned' AND deployment_id IS NOT NULL;",
            )
            .map_err(|sql_error| format!("index creation failed: {sql_error}"))?;

        Ok(Self {
            inner: Arc::new(Mutex::new(LedgerInner {
                connection,
                provision_epoch: 0,
                oldest_dropped_epoch: 0,
                recent_provisions: Vec::new(),
                active_fulfillments: HashSet::new(),
            })),
        })
    }

    fn lock_inner(&self) -> std::sync::MutexGuard<'_, LedgerInner> {
        match self.inner.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    pub fn credit_epoch(&self) -> u64 {
        self.lock_inner().provision_epoch
    }

    fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<PaymentRecord> {
        let status_text: String = row.get(1)?;
        let kind_text: String = row.get(2)?;
        let amount_text: String = row.get(9)?;
        let amount_atomic = amount_text.parse::<u128>().unwrap_or(0);
        let nosana_cost_text: Option<String> = row.get(10)?;
        let nosana_cost_atomic = nosana_cost_text
            .as_deref()
            .and_then(|text| text.parse::<u128>().ok())
            .unwrap_or(amount_atomic);
        let epoch_i64: i64 = row.get(13)?;
        Ok(PaymentRecord {
            payment_key: row.get(0)?,
            status: PaymentStatus::from_str(&status_text).unwrap_or(PaymentStatus::SettleUnknown),
            kind: FulfillmentKind::from_str(&kind_text),
            tx_signature: row.get(3)?,
            payer: row.get(4)?,
            market_slug: row.get(5)?,
            market_address: row.get(6)?,
            ipfs_hash: row.get(7)?,
            duration_minutes: row.get::<_, u32>(8)?,
            amount_atomic,
            nosana_cost_atomic,
            deployment_id: row.get(11)?,
            request_hash: row.get(12)?,
            idempotency_epoch: u32::try_from(epoch_i64).unwrap_or(0),
            updated_at_seconds: row.get(14)?,
        })
    }

    fn find_on_conn(conn: &Connection, payment_key: &str) -> Option<PaymentRecord> {
        let sql = format!("SELECT {SELECT_COLUMNS} FROM settlements WHERE payment_key = ?1");
        conn.prepare_cached(&sql)
            .ok()?
            .query_row(params![payment_key], Self::row_to_record)
            .optional()
            .ok()?
    }

    pub fn find(&self, payment_key: &str) -> Option<PaymentRecord> {
        let inner = self.lock_inner();
        Self::find_on_conn(&inner.connection, payment_key)
    }

    pub fn try_begin_fulfillment(&self, payment_key: &str) -> Option<FulfillmentGuard> {
        let mut inner = self.lock_inner();
        if inner.active_fulfillments.contains(payment_key) {
            return None;
        }
        let is_settled = Self::find_on_conn(&inner.connection, payment_key)
            .is_some_and(|record| record.status == PaymentStatus::Settled);
        if !is_settled {
            return None;
        }
        inner.active_fulfillments.insert(payment_key.to_owned());
        Some(FulfillmentGuard {
            payment_key: payment_key.to_owned(),
            inner: Arc::clone(&self.inner),
        })
    }

    fn pending_nosana_cost_on_conn(conn: &Connection) -> u128 {
        let mut stmt = match conn.prepare_cached(
            "SELECT COALESCE(nosana_cost_atomic, amount_atomic) FROM settlements
             WHERE status IN ('reserved', 'settlement_pending', 'settled')",
        ) {
            Ok(prepared) => prepared,
            Err(_) => return 0,
        };
        let rows = match stmt.query_map([], |row| row.get::<_, String>(0)) {
            Ok(mapped) => mapped,
            Err(_) => return 0,
        };
        let mut total = 0u128;
        for row in rows.flatten() {
            if let Ok(value) = row.parse::<u128>() {
                total = total.saturating_add(value);
            }
        }
        total
    }

    /// Atomically checks replay, subtracts both in-flight pending debits AND any jobs provisioned
    /// after `read_epoch` (when the caller started reading Nosana's credits balance), and reserves
    /// the payment row under one lock so concurrent payments cannot overcommit credits.
    pub fn reserve_if_credits_cover(
        &self,
        payment: &NewPayment,
        available_credits_usd: f64,
        read_epoch: u64,
        min_credits_floor_cents: u64,
        now_seconds: i64,
    ) -> ReserveOutcome {
        let inner = self.lock_inner();
        let conn = &inner.connection;
        if let Some(existing) = Self::find_on_conn(conn, &payment.payment_key) {
            return ReserveOutcome::AlreadyExists(Box::new(existing));
        }
        if read_epoch < inner.oldest_dropped_epoch {
            return ReserveOutcome::InsufficientCredits;
        }
        let pending_atomic = Self::pending_nosana_cost_on_conn(conn);
        let unobserved_provisioned: u128 = inner
            .recent_provisions
            .iter()
            .filter(|(epoch, _cost)| *epoch > read_epoch)
            .fold(0u128, |acc, (_epoch, cost)| acc.saturating_add(*cost));
        let required_atomic = payment
            .nosana_cost_atomic
            .saturating_add(pending_atomic)
            .saturating_add(unobserved_provisioned);
        if !credits_cover_quote(available_credits_usd, required_atomic, min_credits_floor_cents) {
            return ReserveOutcome::InsufficientCredits;
        }
        let inserted = conn.execute(
            "INSERT OR IGNORE INTO settlements
             (payment_key, status, kind, market_slug, market_address, ipfs_hash, duration_minutes,
              amount_atomic, nosana_cost_atomic, deployment_id, request_hash, idempotency_epoch, created_at, updated_at)
             VALUES (?1, 'reserved', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?11)",
            params![
                payment.payment_key,
                payment.kind.as_str(),
                payment.market_slug,
                payment.market_address,
                payment.ipfs_hash,
                payment.duration_minutes,
                payment.amount_atomic.to_string(),
                payment.nosana_cost_atomic.to_string(),
                payment.deployment_id,
                payment.request_hash,
                now_seconds,
            ],
        );
        match inserted {
            Ok(1) => ReserveOutcome::Reserved,
            _ => match Self::find_on_conn(conn, &payment.payment_key) {
                Some(existing) => ReserveOutcome::AlreadyExists(Box::new(existing)),
                None => ReserveOutcome::InsufficientCredits,
            },
        }
    }

    #[cfg(test)]
    pub fn reserve(&self, payment: &NewPayment, now_seconds: i64) -> Result<(), Option<Box<PaymentRecord>>> {
        let epoch = self.credit_epoch();
        match self.reserve_if_credits_cover(payment, 1_000_000_000.0, epoch, 0, now_seconds) {
            ReserveOutcome::Reserved => Ok(()),
            ReserveOutcome::AlreadyExists(existing) => Err(Some(existing)),
            ReserveOutcome::InsufficientCredits => Err(None),
        }
    }

    pub fn advance(
        &self,
        payment_key: &str,
        target: PaymentStatus,
        fields: &AdvanceFields,
        now_seconds: i64,
    ) -> Result<(), AdvanceError> {
        if matches!(target, PaymentStatus::Reserved | PaymentStatus::Refunded) {
            return Err(AdvanceError::InvalidTransition(format!(
                "cannot advance directly to {}",
                target.as_str()
            )));
        }
        let placeholders = ALL_PAYMENT_STATUSES
            .iter()
            .copied()
            .filter(|&source_status| can_transition(source_status, target))
            .map(|source_status| format!("'{}'", source_status.as_str()))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "UPDATE settlements
             SET status = ?1,
                 tx_signature = COALESCE(?2, tx_signature),
                 payer = COALESCE(?3, payer),
                 deployment_id = COALESCE(?4, deployment_id),
                 updated_at = ?5
             WHERE payment_key = ?6 AND status IN ({placeholders})"
        );
        let mut inner = self.lock_inner();
        let execution = inner.connection.execute(
            &sql,
            params![
                target.as_str(),
                fields.tx_signature,
                fields.payer,
                fields.deployment_id,
                now_seconds,
                payment_key,
            ],
        );
        match execution {
            Ok(1) => {
                if target == PaymentStatus::Provisioned
                    && let Some(provisioned_row) = Self::find_on_conn(&inner.connection, payment_key)
                {
                    inner.provision_epoch = inner.provision_epoch.saturating_add(1);
                    let new_epoch = inner.provision_epoch;
                    inner
                        .recent_provisions
                        .push((new_epoch, provisioned_row.nosana_cost_atomic));
                    if inner.recent_provisions.len() > 1024 {
                        let excess = inner.recent_provisions.len() - 1024;
                        if let Some((last_dropped_epoch, _cost)) = inner.recent_provisions.get(excess - 1) {
                            inner.oldest_dropped_epoch = inner.oldest_dropped_epoch.max(*last_dropped_epoch);
                        }
                        inner.recent_provisions.drain(0..excess);
                    }
                }
                Ok(())
            }
            Ok(_) => Err(AdvanceError::InvalidTransition(format!(
                "payment is not in a status that can become {}",
                target.as_str()
            ))),
            Err(sql_error) => {
                let owner_payment_key = fields.tx_signature.as_deref().and_then(|tx_sig| {
                    inner
                        .connection
                        .query_row(
                            "SELECT payment_key FROM settlements WHERE tx_signature = ?1",
                            params![tx_sig],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()
                        .ok()
                        .flatten()
                });
                Err(AdvanceError::DuplicateTxSignature {
                    owner_payment_key,
                    message: format!(
                        "transaction signature already recorded for another payment: {sql_error}"
                    ),
                })
            }
        }
    }

    pub fn bump_idempotency_epoch(&self, payment_key: &str, next_epoch: u32) {
        let inner = self.lock_inner();
        let _ = inner.connection.execute(
            "UPDATE settlements SET idempotency_epoch = MAX(idempotency_epoch, ?1) WHERE payment_key = ?2",
            params![i64::from(next_epoch), payment_key],
        );
    }

    pub fn mark_refunded(
        &self,
        payment_key: &str,
        refund_tx_signature: &str,
        now_seconds: i64,
    ) -> Result<(), MarkRefundedError> {
        let inner = self.lock_inner();
        if inner.active_fulfillments.contains(payment_key) {
            return Err(MarkRefundedError::NotRefundable(
                "payment fulfillment is currently in flight and cannot be refunded".to_owned(),
            ));
        }
        let conn = &inner.connection;
        let stale_before = now_seconds - STALE_RESERVATION_SECONDS;
        let pending_before = now_seconds - PENDING_SETTLE_TIMEOUT_SECONDS;
        let resume_closed_before = now_seconds - SETTLED_RESUME_WINDOW_SECONDS;
        let updated = conn.execute(
            "UPDATE settlements
             SET status = 'refunded', refund_tx_signature = ?1, updated_at = ?2
             WHERE payment_key = ?3
               AND (status IN ('provision_failed', 'settle_unknown')
                    OR (status = 'settled' AND updated_at < ?4)
                    OR (status = 'reserved' AND created_at < ?5)
                    OR (status = 'settlement_pending' AND updated_at < ?6))",
            params![
                refund_tx_signature,
                now_seconds,
                payment_key,
                resume_closed_before,
                stale_before,
                pending_before,
            ],
        );
        match updated {
            Ok(1) => Ok(()),
            Ok(_) => match Self::find_on_conn(conn, payment_key) {
                Some(existing) => Err(MarkRefundedError::NotRefundable(format!(
                    "payment is not awaiting a refund (status: {})",
                    existing.status.as_str()
                ))),
                None => Err(MarkRefundedError::NotFound(
                    "no payment found for this payment key".to_owned(),
                )),
            },
            Err(sql_error) => Err(MarkRefundedError::DuplicateRefundTx(format!(
                "this refund tx signature is already recorded for another payment: {sql_error}"
            ))),
        }
    }

    pub fn list_by_status(&self, statuses: &[PaymentStatus]) -> Vec<PaymentRecord> {
        if statuses.is_empty() {
            return Vec::new();
        }
        let status_list = statuses
            .iter()
            .map(|status| format!("'{}'", status.as_str()))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!("SELECT {SELECT_COLUMNS} FROM settlements WHERE status IN ({status_list})");
        let inner = self.lock_inner();
        let Ok(mut stmt) = inner.connection.prepare(&sql) else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], Self::row_to_record) else {
            return Vec::new();
        };
        rows.flatten().collect()
    }

    pub fn list_stale_reservations(&self, now_seconds: i64) -> Vec<PaymentRecord> {
        let stale_before = now_seconds - STALE_RESERVATION_SECONDS;
        let sql = format!(
            "SELECT {SELECT_COLUMNS} FROM settlements WHERE status = 'reserved' AND created_at < ?1"
        );
        let inner = self.lock_inner();
        let Ok(mut stmt) = inner.connection.prepare_cached(&sql) else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map(params![stale_before], Self::row_to_record) else {
            return Vec::new();
        };
        rows.flatten().collect()
    }

    pub fn totals_by_status(&self) -> HashMap<PaymentStatus, StatusTotal> {
        let inner = self.lock_inner();
        let mut result = HashMap::new();
        let Ok(mut stmt) = inner
            .connection
            .prepare_cached("SELECT status, amount_atomic FROM settlements")
        else {
            return result;
        };
        let Ok(rows) = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }) else {
            return result;
        };
        for row in rows.flatten() {
            if let Some(status) = PaymentStatus::from_str(&row.0) {
                let amount = row.1.parse::<u128>().unwrap_or(0);
                let entry = result.entry(status).or_insert(StatusTotal::default());
                entry.count = entry.count.saturating_add(1);
                entry.total_atomic = entry.total_atomic.saturating_add(amount);
            }
        }
        result
    }

    /// Authoritative total paid minutes, start timestamp, and market address for a deployment.
    pub fn deployment_session_summary(&self, deployment_id: &str) -> Option<DeploymentSummary> {
        let inner = self.lock_inner();
        let mut stmt = inner
            .connection
            .prepare_cached(
                "SELECT kind, duration_minutes, updated_at, market_address
                 FROM settlements
                 WHERE deployment_id = ?1 AND status = 'provisioned'",
            )
            .ok()?;
        let rows = stmt
            .query_map(params![deployment_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, u32>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .ok()?;
        let mut total_minutes: u32 = 0;
        let mut rent_started_at: Option<i64> = None;
        let mut earliest_updated: Option<i64> = None;
        let mut market_address: Option<String> = None;
        let mut row_count = 0usize;
        for row in rows.flatten() {
            row_count += 1;
            total_minutes = total_minutes.saturating_add(row.1);
            earliest_updated = Some(earliest_updated.map_or(row.2, |prev| prev.min(row.2)));
            if row.0 == "rent" {
                rent_started_at = Some(row.2);
                if row.3.is_some() {
                    market_address = row.3;
                }
            } else if market_address.is_none() && row.3.is_some() {
                market_address = row.3;
            }
        }
        if row_count == 0 {
            return None;
        }
        Some(DeploymentSummary {
            started_at_seconds: rent_started_at.or(earliest_updated).unwrap_or(0),
            total_paid_minutes: total_minutes,
            market_address,
        })
    }

    /// Open rent deployments whose total paid runtime (rent + all provisioned extends) ended before paid_end_before_seconds.
    pub fn list_open_jobs(&self, paid_end_before_seconds: i64) -> Vec<String> {
        let inner = self.lock_inner();
        let Ok(mut stmt) = inner.connection.prepare_cached(
            "SELECT r.deployment_id
             FROM settlements r
             WHERE r.kind = 'rent'
               AND r.status = 'provisioned'
               AND r.deployment_id IS NOT NULL
               AND r.job_closed_at IS NULL
               AND r.updated_at + (
                     SELECT COALESCE(SUM(all_rows.duration_minutes), r.duration_minutes)
                     FROM settlements all_rows
                     WHERE all_rows.deployment_id = r.deployment_id AND all_rows.status = 'provisioned'
                   ) * 60 < ?1",
        ) else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map(params![paid_end_before_seconds], |row| {
            row.get::<_, String>(0)
        }) else {
            return Vec::new();
        };
        rows.flatten().collect()
    }

    pub fn mark_job_closed(&self, deployment_id: &str, now_seconds: i64) {
        let inner = self.lock_inner();
        let _ = inner.connection.execute(
            "UPDATE settlements SET job_closed_at = ?1
             WHERE kind = 'rent' AND deployment_id = ?2 AND job_closed_at IS NULL",
            params![now_seconds, deployment_id],
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[derive(Debug, Clone)]
    enum LedgerCmd {
        Reserve(usize),
        Advance(usize, PaymentStatus, Option<usize>),
        Refund(usize, usize),
        Tick(i64),
    }

    fn cmd_strategy() -> impl Strategy<Value = LedgerCmd> {
        prop_oneof![
            (0usize..4).prop_map(LedgerCmd::Reserve),
            (
                0usize..4,
                prop_oneof![
                    Just(PaymentStatus::SettlementPending),
                    Just(PaymentStatus::Settled),
                    Just(PaymentStatus::SettleUnknown),
                    Just(PaymentStatus::SettleRejected),
                    Just(PaymentStatus::Provisioned),
                    Just(PaymentStatus::ProvisionFailed),
                ],
                prop::option::of(0usize..3),
            )
                .prop_map(|(key_idx, target, tx_idx)| LedgerCmd::Advance(key_idx, target, tx_idx)),
            (0usize..5, 0usize..2).prop_map(|(key_idx, rtx_idx)| LedgerCmd::Refund(key_idx, rtx_idx)),
            prop_oneof![
                0i64..=1000,
                Just(PENDING_SETTLE_TIMEOUT_SECONDS + 1),
                Just(SETTLED_RESUME_WINDOW_SECONDS + 1),
            ]
            .prop_map(LedgerCmd::Tick),
        ]
    }

    #[derive(Debug, Clone)]
    struct ModelRow {
        status: PaymentStatus,
        tx_sig: Option<String>,
        refund_tx: Option<String>,
        created_at: i64,
        updated_at: i64,
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(300))]
        #[test]
        fn sqlite_ledger_matches_transition_model(commands in prop::collection::vec(cmd_strategy(), 0..60)) {
            let keys = ["k0", "k1", "k2", "k3", "missing"];
            let txs = ["tx0", "tx1", "tx2"];
            let rtxs = ["r0", "r1"];
            let mut now = 1_000_000i64;
            let ledger = Ledger::open(":memory:").expect("mem db");
            let mut model: HashMap<&str, ModelRow> = HashMap::new();

            for cmd in commands {
                match cmd {
                    LedgerCmd::Tick(delta) => now += delta,
                    LedgerCmd::Reserve(key_idx) => {
                        let key = keys[key_idx];
                        let payment = NewPayment {
                            payment_key: key.to_owned(),
                            kind: FulfillmentKind::Rent,
                            market_slug: "m".to_owned(),
                            market_address: "addr".to_owned(),
                            ipfs_hash: Some("Qm".to_owned()),
                            duration_minutes: 60,
                            amount_atomic: 1000,
                            nosana_cost_atomic: 1000,
                            deployment_id: None,
                            request_hash: "req".to_owned(),
                        };
                        let outcome = ledger.reserve(&payment, now);
                        prop_assert_eq!(outcome.is_ok(), !model.contains_key(key));
                        model.entry(key).or_insert(ModelRow {
                            status: PaymentStatus::Reserved,
                            tx_sig: None,
                            refund_tx: None,
                            created_at: now,
                            updated_at: now,
                        });
                    }
                    LedgerCmd::Advance(key_idx, target, tx_idx) => {
                        let key = keys[key_idx];
                        let tx_sig = tx_idx.map(|index| txs[index].to_owned());
                        let taken_elsewhere = tx_sig.as_deref().is_some_and(|sig| {
                            model.iter().any(|(&other_key, row)| {
                                other_key != key && row.tx_sig.as_deref() == Some(sig)
                            })
                        });
                        let can_move = model.get(key).is_some_and(|row| {
                            can_transition(row.status, target) && !taken_elsewhere
                        });
                        let result = ledger.advance(
                            key,
                            target,
                            &AdvanceFields { tx_signature: tx_sig.clone(), payer: None, deployment_id: None },
                            now,
                        );
                        prop_assert_eq!(result.is_ok(), can_move);
                        if can_move && let Some(row) = model.get_mut(key) {
                            row.status = target;
                            if tx_sig.is_some() {
                                row.tx_sig = tx_sig;
                            }
                            row.updated_at = now;
                        }
                    }
                    LedgerCmd::Refund(key_idx, rtx_idx) => {
                        let key = keys[key_idx];
                        let rtx = rtxs[rtx_idx];
                        let taken_elsewhere = model.iter().any(|(&other_key, row)| {
                            other_key != key && row.refund_tx.as_deref() == Some(rtx)
                        });
                        let row_opt = model.get(key);
                        let is_owed = row_opt.is_some_and(|row| match row.status {
                            PaymentStatus::ProvisionFailed | PaymentStatus::SettleUnknown => true,
                            PaymentStatus::Settled => row.updated_at < now - SETTLED_RESUME_WINDOW_SECONDS,
                            PaymentStatus::Reserved => row.created_at < now - STALE_RESERVATION_SECONDS,
                            PaymentStatus::SettlementPending => row.updated_at < now - PENDING_SETTLE_TIMEOUT_SECONDS,
                            _ => false,
                        });
                        let can_refund = is_owed && !taken_elsewhere;
                        let result = ledger.mark_refunded(key, rtx, now);
                        prop_assert_eq!(result.is_ok(), can_refund);
                        if can_refund && let Some(row) = model.get_mut(key) {
                            row.status = PaymentStatus::Refunded;
                            row.refund_tx = Some(rtx.to_owned());
                            row.updated_at = now;
                        }
                    }
                }
                let totals = ledger.totals_by_status();
                let recon = compute_reconciliation(&totals);
                prop_assert_eq!(
                    recon.usdc_in_atomic,
                    recon.credits_spent_atomic + recon.custodial_float_atomic + recon.refunded_atomic
                );
            }
        }
    }

    #[test]
    fn active_fulfillment_guard_blocks_concurrent_refund() {
        let ledger = Ledger::open(":memory:").expect("mem db");
        let payment = NewPayment {
            payment_key: "race-k".to_owned(),
            kind: FulfillmentKind::Rent,
            market_slug: "nvidia-3060".to_owned(),
            market_address: "Market1".to_owned(),
            ipfs_hash: Some("Qm".to_owned()),
            duration_minutes: 60,
            amount_atomic: 47_960,
            nosana_cost_atomic: 44_000,
            deployment_id: None,
            request_hash: "req".to_owned(),
        };
        ledger.reserve(&payment, 1000).expect("reserve");
        ledger
            .advance(
                "race-k",
                PaymentStatus::Settled,
                &AdvanceFields {
                    tx_signature: Some("tx1".to_owned()),
                    payer: Some("payer".to_owned()),
                    deployment_id: None,
                },
                1000,
            )
            .expect("settle");
        let guard = ledger.try_begin_fulfillment("race-k").expect("guard acquired");
        assert!(ledger.try_begin_fulfillment("race-k").is_none());
        let refund_while_active = ledger.mark_refunded("race-k", "rtx1", 1000 + SETTLED_RESUME_WINDOW_SECONDS + 10);
        assert!(matches!(refund_while_active, Err(MarkRefundedError::NotRefundable(_))));
        drop(guard);
        assert!(
            ledger
                .mark_refunded("race-k", "rtx1", 1000 + SETTLED_RESUME_WINDOW_SECONDS + 10)
                .is_ok()
        );
        assert!(ledger.try_begin_fulfillment("race-k").is_none());
    }

    #[test]
    fn opens_and_migrates_legacy_mainnet_ledger() {
        let temp_dir = std::env::temp_dir().join(format!("nosana-x402-legacy-{}", now_unix_seconds()));
        fs::create_dir_all(&temp_dir).expect("mkdir");
        let db_path = temp_dir.join("gateway.db");
        let db_path_str = db_path.to_string_lossy().to_string();
        {
            let legacy = Connection::open(&db_path).expect("open legacy");
            legacy
                .execute_batch(
                    "CREATE TABLE settlements (payment_key TEXT PRIMARY KEY, status TEXT NOT NULL, tx_signature TEXT UNIQUE, payer TEXT,
                      market_slug TEXT NOT NULL, duration_minutes INTEGER NOT NULL, amount_atomic TEXT NOT NULL, deployment_id TEXT,
                      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
                     INSERT INTO settlements VALUES ('old', 'provision_failed', 'txOld', 'payer', 'nvidia-3060', 5, '727', NULL, 1, 1);",
                )
                .expect("seed legacy");
        }
        let ledger = Ledger::open(&db_path_str).expect("migrate");
        let record = ledger.find("old").expect("found");
        assert_eq!(record.status, PaymentStatus::ProvisionFailed);
        assert_eq!(record.kind, FulfillmentKind::Rent);
        assert_eq!(record.amount_atomic, 727);
        assert!(ledger.mark_refunded("old", "refundTx", 100).is_ok());
        drop(ledger);
        let _ = fs::remove_dir_all(&temp_dir);
    }
}
