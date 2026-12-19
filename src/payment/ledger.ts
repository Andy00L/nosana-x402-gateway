import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type Result, ok, err, describeError } from "../lib/result.ts";

export const PAYMENT_STATUSES = [
  "reserved",
  "settled",
  "provisioned",
  "provision_failed",
  "settle_unknown",
  "settle_rejected",
  "refunded",
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_TRANSITIONS = {
  settled: ["reserved"],
  settle_unknown: ["reserved"],
  settle_rejected: ["reserved"],
  provisioned: ["settled"],
  provision_failed: ["settled"],
  refunded: ["settled", "provision_failed", "settle_unknown"],
} as const satisfies Record<Exclude<PaymentStatus, "reserved">, readonly PaymentStatus[]>;

export type AdvanceTarget = Exclude<keyof typeof PAYMENT_TRANSITIONS, "refunded">;

export const OWED_STATUSES: readonly PaymentStatus[] = PAYMENT_TRANSITIONS.refunded;

export const STALE_RESERVATION_SECONDS = 900;

export const SETTLED_RESUME_WINDOW_SECONDS = 86_400;

export type FulfillmentKind = "rent" | "extend";

export interface PaymentRecord {
  readonly paymentKey: string;
  readonly status: PaymentStatus;
  readonly kind: FulfillmentKind;
  readonly txSignature: string | null;
  readonly payer: string | null;
  readonly marketSlug: string;
  readonly marketAddress: string | null;
  readonly ipfsHash: string | null;
  readonly durationMinutes: number;
  readonly amountAtomic: bigint;
  readonly deploymentId: string | null;
  readonly refundTxSignature: string | null;
  readonly createdAtSeconds: number;
  readonly updatedAtSeconds: number;
}

export type NewPayment = Pick<
  PaymentRecord,
  "paymentKey" | "kind" | "marketSlug" | "marketAddress" | "ipfsHash" | "durationMinutes" | "amountAtomic" | "deploymentId"
>;

export interface MarkRefundedFailure {
  readonly code: "not_found" | "not_refundable" | "duplicate_refund_tx";
  readonly message: string;
}

export interface StatusTotal {
  readonly count: number;
  readonly totalAtomic: bigint;
}

export interface Ledger {
  readonly reserve: (payment: NewPayment) => Result<void, PaymentRecord | null>;
  readonly find: (paymentKey: string) => PaymentRecord | null;
  readonly advance: (
    paymentKey: string,
    target: AdvanceTarget,
    fields?: { readonly txSignature?: string | null; readonly payer?: string | null; readonly deploymentId?: string | null },
  ) => Result<void>;
  readonly markRefunded: (paymentKey: string, refundTxSignature: string) => Result<void, MarkRefundedFailure>;
  readonly listByStatus: (statuses: readonly PaymentStatus[]) => PaymentRecord[];
  readonly listStaleReservations: () => PaymentRecord[];
  readonly totalsByStatus: () => Map<PaymentStatus, StatusTotal>;
  readonly listOpenJobs: (paidEndBeforeSeconds: number) => string[];
  readonly markJobClosed: (deploymentId: string) => void;
  readonly close: () => void;
}

interface PaymentRow {
  payment_key: string;
  status: PaymentStatus;
  kind: FulfillmentKind;
  tx_signature: string | null;
  payer: string | null;
  market_slug: string;
  market_address: string | null;
  ipfs_hash: string | null;
  duration_minutes: number;
  amount_atomic: string;
  deployment_id: string | null;
  refund_tx_signature: string | null;
  created_at: number;
  updated_at: number;
}

const toRecord = (row: PaymentRow): PaymentRecord => ({
  paymentKey: row.payment_key,
  status: row.status,
  kind: row.kind,
  txSignature: row.tx_signature,
  payer: row.payer,
  marketSlug: row.market_slug,
  marketAddress: row.market_address,
  ipfsHash: row.ipfs_hash,
  durationMinutes: row.duration_minutes,
  amountAtomic: BigInt(row.amount_atomic),
  deploymentId: row.deployment_id,
  refundTxSignature: row.refund_tx_signature,
  createdAtSeconds: row.created_at,
  updatedAtSeconds: row.updated_at,
});

// Columns added after the first mainnet ledger was written; CREATE TABLE IF NOT
// EXISTS never alters an existing table, so each is added when missing.
const LATER_COLUMNS = [
  ["refund_tx_signature", "TEXT"],
  ["kind", "TEXT NOT NULL DEFAULT 'rent'"],
  ["market_address", "TEXT"],
  ["ipfs_hash", "TEXT"],
  ["job_closed_at", "INTEGER"],
] as const;

const openDatabase = (databasePath: string): Database => {
  if (databasePath !== ":memory:") {
    mkdirSync(dirname(databasePath), { recursive: true });
  }
  const database = new Database(databasePath, { strict: true });
  database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
  database.exec(`CREATE TABLE IF NOT EXISTS settlements (
    payment_key      TEXT PRIMARY KEY,
    status           TEXT NOT NULL,
    tx_signature     TEXT UNIQUE,
    payer            TEXT,
    market_slug      TEXT NOT NULL,
    duration_minutes INTEGER NOT NULL,
    amount_atomic    TEXT NOT NULL,
    deployment_id    TEXT,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL
  )`);
  const existingColumns = new Set(
    database.query<{ name: string }, []>("PRAGMA table_info(settlements)").all().map((column) => column.name),
  );
  for (const [columnName, columnType] of LATER_COLUMNS) {
    if (!existingColumns.has(columnName)) {
      database.exec(`ALTER TABLE settlements ADD COLUMN ${columnName} ${columnType}`);
    }
  }
  database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS settlements_refund_tx_unique
    ON settlements(refund_tx_signature) WHERE refund_tx_signature IS NOT NULL`);
  return database;
};

const SELECT_COLUMNS = `payment_key, status, kind, tx_signature, payer, market_slug, market_address, ipfs_hash,
  duration_minutes, amount_atomic, deployment_id, refund_tx_signature, created_at, updated_at`;

const quoteStatuses = (statuses: readonly string[]): string => statuses.map((status) => `'${status}'`).join(", ");

export const createLedger = (
  databasePath: string,
  readNowSeconds: () => number = () => Math.floor(Date.now() / 1000),
): Ledger => {
  const database = openDatabase(databasePath);

  const insertPayment = database.query(`INSERT OR IGNORE INTO settlements
    (payment_key, status, kind, market_slug, market_address, ipfs_hash, duration_minutes, amount_atomic, deployment_id, created_at, updated_at)
    VALUES ($paymentKey, 'reserved', $kind, $marketSlug, $marketAddress, $ipfsHash, $durationMinutes, $amountAtomic, $deploymentId, $now, $now)`);
  const selectPayment = database.query<PaymentRow, { paymentKey: string }>(
    `SELECT ${SELECT_COLUMNS} FROM settlements WHERE payment_key = $paymentKey`,
  );
  const advanceStatements = Object.fromEntries(
    Object.entries(PAYMENT_TRANSITIONS).map(([target, sources]) => [
      target,
      database.query(`UPDATE settlements
        SET status = '${target}', tx_signature = COALESCE($txSignature, tx_signature),
            payer = COALESCE($payer, payer), deployment_id = COALESCE($deploymentId, deployment_id), updated_at = $now
        WHERE payment_key = $paymentKey AND status IN (${quoteStatuses(sources)})`),
    ]),
  );
  const refundStatement = database.query(`UPDATE settlements
    SET status = 'refunded', refund_tx_signature = $refundTxSignature, updated_at = $now
    WHERE payment_key = $paymentKey
      AND (status IN ('provision_failed', 'settle_unknown')
           OR (status = 'settled' AND updated_at < $resumeClosedBefore)
           OR (status = 'reserved' AND created_at < $staleBefore))`);
  const staleStatement = database.query<PaymentRow, { staleBefore: number }>(
    `SELECT ${SELECT_COLUMNS} FROM settlements WHERE status = 'reserved' AND created_at < $staleBefore`,
  );
  const openJobsStatement = database.query<{ deployment_id: string }, { paidEndBefore: number }>(
    `SELECT deployment_id FROM settlements
     WHERE kind = 'rent' AND status = 'provisioned' AND deployment_id IS NOT NULL AND job_closed_at IS NULL
       AND updated_at + duration_minutes * 60 < $paidEndBefore`,
  );
  const closeJobStatement = database.query(
    `UPDATE settlements SET job_closed_at = $now WHERE kind = 'rent' AND deployment_id = $deploymentId AND job_closed_at IS NULL`,
  );
  const totalsStatement = database.query<{ status: PaymentStatus; count: number; total: string }, []>(
    `SELECT status, COUNT(*) AS count, CAST(COALESCE(SUM(CAST(amount_atomic AS INTEGER)), 0) AS TEXT) AS total
     FROM settlements GROUP BY status`,
  );

  const reserve: Ledger["reserve"] = (payment) => {
    const insertResult = insertPayment.run({
      ...payment,
      amountAtomic: payment.amountAtomic.toString(),
      now: readNowSeconds(),
    });
    if (insertResult.changes === 1) {
      return ok(undefined);
    }
    return err(find(payment.paymentKey));
  };

  const find: Ledger["find"] = (paymentKey) => {
    const row = selectPayment.get({ paymentKey });
    return row ? toRecord(row) : null;
  };

  const advance: Ledger["advance"] = (paymentKey, target, fields = {}) => {
    const statement = advanceStatements[target];
    if (!statement) {
      return err(`no transition to ${target}`);
    }
    try {
      const updateResult = statement.run({
        paymentKey,
        txSignature: fields.txSignature ?? null,
        payer: fields.payer ?? null,
        deploymentId: fields.deploymentId ?? null,
        now: readNowSeconds(),
      });
      return updateResult.changes === 1 ? ok(undefined) : err(`payment is not in a status that can become ${target}`);
    } catch (constraintError) {
      return err(`transaction signature already recorded for another payment: ${describeError(constraintError)}`);
    }
  };

  const markRefunded: Ledger["markRefunded"] = (paymentKey, refundTxSignature) => {
    try {
      const updateResult = refundStatement.run({
        paymentKey,
        refundTxSignature,
        now: readNowSeconds(),
        staleBefore: readNowSeconds() - STALE_RESERVATION_SECONDS,
        resumeClosedBefore: readNowSeconds() - SETTLED_RESUME_WINDOW_SECONDS,
      });
      if (updateResult.changes === 1) {
        return ok(undefined);
      }
    } catch (constraintError) {
      return err({
        code: "duplicate_refund_tx",
        message: `this refund tx signature is already recorded for another payment: ${describeError(constraintError)}`,
      });
    }
    const existing = find(paymentKey);
    return err(
      existing
        ? { code: "not_refundable", message: `payment is not awaiting a refund (status: ${existing.status})` }
        : { code: "not_found", message: "no payment found for this payment key" },
    );
  };

  const listByStatus: Ledger["listByStatus"] = (statuses) =>
    database
      .query<PaymentRow, []>(`SELECT ${SELECT_COLUMNS} FROM settlements WHERE status IN (${quoteStatuses(statuses)})`)
      .all()
      .map(toRecord);

  const listStaleReservations: Ledger["listStaleReservations"] = () =>
    staleStatement.all({ staleBefore: readNowSeconds() - STALE_RESERVATION_SECONDS }).map(toRecord);

  const totalsByStatus: Ledger["totalsByStatus"] = () =>
    new Map(totalsStatement.all().map((row) => [row.status, { count: row.count, totalAtomic: BigInt(row.total) }]));

  return {
    reserve,
    find,
    advance,
    markRefunded,
    listByStatus,
    listStaleReservations,
    totalsByStatus,
    listOpenJobs: (paidEndBeforeSeconds) =>
      openJobsStatement.all({ paidEndBefore: paidEndBeforeSeconds }).map((row) => row.deployment_id),
    markJobClosed: (deploymentId) => {
      closeJobStatement.run({ deploymentId, now: readNowSeconds() });
    },
    close: () => database.close(),
  };
};
