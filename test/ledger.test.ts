import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import {
  type AdvanceTarget,
  type PaymentStatus,
  OWED_STATUSES,
  PAYMENT_TRANSITIONS,
  SETTLED_RESUME_WINDOW_SECONDS,
  STALE_RESERVATION_SECONDS,
  createLedger,
} from "../src/payment/ledger.ts";

interface ModelRow {
  status: PaymentStatus;
  txSignature: string | null;
  refundTxSignature: string | null;
  createdAtSeconds: number;
  updatedAtSeconds: number;
}

const PAYMENT_KEYS = ["k0", "k1", "k2", "k3"];
const TX_SIGNATURES = ["tx0", "tx1", "tx2"];
const ADVANCE_TARGETS = Object.keys(PAYMENT_TRANSITIONS).filter((target): target is AdvanceTarget => target !== "refunded");

const ledgerCommand = fc.oneof(
  fc.record({ kind: fc.constant("reserve" as const), key: fc.constantFrom(...PAYMENT_KEYS) }),
  fc.record({
    kind: fc.constant("advance" as const),
    key: fc.constantFrom(...PAYMENT_KEYS),
    target: fc.constantFrom(...ADVANCE_TARGETS),
    txSignature: fc.option(fc.constantFrom(...TX_SIGNATURES), { nil: null }),
  }),
  fc.record({ kind: fc.constant("refund" as const), key: fc.constantFrom(...PAYMENT_KEYS, "missing"), refundTx: fc.constantFrom("r0", "r1") }),
  fc.record({ kind: fc.constant("tick" as const), seconds: fc.oneof(fc.integer({ min: 0, max: 1000 }), fc.constant(SETTLED_RESUME_WINDOW_SECONDS)) }),
);

test("the SQLite ledger behaves exactly like the transition table for any command sequence", () => {
  fc.assert(
    fc.property(fc.array(ledgerCommand, { maxLength: 60 }), (commands) => {
      let nowSeconds = 1_000_000;
      const ledger = createLedger(":memory:", () => nowSeconds);
      const model = new Map<string, ModelRow>();
      const isTakenElsewhere = (key: string, field: "txSignature" | "refundTxSignature", value: string) =>
        [...model].some(([otherKey, row]) => otherKey !== key && row[field] === value);

      for (const command of commands) {
        if (command.kind === "tick") {
          nowSeconds += command.seconds;
        } else if (command.kind === "reserve") {
          const reserved = ledger.reserve({
            paymentKey: command.key,
            kind: "rent",
            marketSlug: "m",
            marketAddress: "addr",
            ipfsHash: "Qm",
            durationMinutes: 5,
            amountAtomic: 1000n,
            deploymentId: null,
          });
          expect(reserved.ok).toBe(!model.has(command.key));
          if (!model.has(command.key)) {
            model.set(command.key, { status: "reserved", txSignature: null, refundTxSignature: null, createdAtSeconds: nowSeconds, updatedAtSeconds: nowSeconds });
          }
        } else if (command.kind === "advance") {
          const row = model.get(command.key);
          const allowedSources: readonly PaymentStatus[] = PAYMENT_TRANSITIONS[command.target];
          const canMove =
            row !== undefined &&
            allowedSources.includes(row.status) &&
            !(command.txSignature && isTakenElsewhere(command.key, "txSignature", command.txSignature));
          expect(ledger.advance(command.key, command.target, { txSignature: command.txSignature }).ok).toBe(canMove);
          if (row && canMove) {
            row.status = command.target;
            row.txSignature = command.txSignature ?? row.txSignature;
            row.updatedAtSeconds = nowSeconds;
          }
        } else {
          const row = model.get(command.key);
          const isOwed =
            row !== undefined &&
            (row.status === "provision_failed" ||
              row.status === "settle_unknown" ||
              (row.status === "settled" && row.updatedAtSeconds < nowSeconds - SETTLED_RESUME_WINDOW_SECONDS) ||
              (row.status === "reserved" && row.createdAtSeconds < nowSeconds - STALE_RESERVATION_SECONDS));
          const canRefund = isOwed && !isTakenElsewhere(command.key, "refundTxSignature", command.refundTx);
          const refunded = ledger.markRefunded(command.key, command.refundTx);
          expect(refunded.ok).toBe(canRefund);
          if (!refunded.ok) {
            expect(refunded.reason.code).toBe(!row ? "not_found" : isOwed ? "duplicate_refund_tx" : "not_refundable");
          }
          if (row && canRefund) {
            row.status = "refunded";
            row.refundTxSignature = command.refundTx;
            row.updatedAtSeconds = nowSeconds;
          }
        }
        for (const [key, row] of model) {
          const stored = ledger.find(key);
          expect(stored?.status).toBe(row.status);
          expect(stored?.txSignature).toBe(row.txSignature);
          expect(stored?.refundTxSignature).toBe(row.refundTxSignature);
        }
        const staleKeys = ledger.listStaleReservations().map((record) => record.paymentKey).sort();
        const modelStaleKeys = [...model]
          .filter(([, row]) => row.status === "reserved" && row.createdAtSeconds < nowSeconds - STALE_RESERVATION_SECONDS)
          .map(([key]) => key)
          .sort();
        expect(staleKeys).toEqual(modelStaleKeys);
        const owedTotal = [...ledger.totalsByStatus()].filter(([status]) => OWED_STATUSES.includes(status)).reduce((sum, [, total]) => sum + total.count, 0);
        expect(owedTotal).toBe([...model.values()].filter((row) => OWED_STATUSES.includes(row.status)).length);
      }
      ledger.close();
    }),
    { numRuns: 300 },
  );
});

test("a ledger written by the first mainnet version opens and gains the new columns", () => {
  const scratchFolder = join(import.meta.dir, "..", ".scratch");
  mkdirSync(scratchFolder, { recursive: true });
  const folder = mkdtempSync(join(scratchFolder, "ledger-migration-"));
  const path = join(folder, "gateway.db");
  const legacy = new Database(path);
  legacy.exec(`CREATE TABLE settlements (payment_key TEXT PRIMARY KEY, status TEXT NOT NULL, tx_signature TEXT UNIQUE, payer TEXT,
    market_slug TEXT NOT NULL, duration_minutes INTEGER NOT NULL, amount_atomic TEXT NOT NULL, deployment_id TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  legacy.exec(`INSERT INTO settlements VALUES ('old', 'provision_failed', 'txOld', 'payer', 'nvidia-3060', 5, '727', NULL, 1, 1)`);
  legacy.close();
  const ledger = createLedger(path);
  expect(ledger.find("old")).toMatchObject({ status: "provision_failed", kind: "rent", amountAtomic: 727n, ipfsHash: null });
  expect(ledger.markRefunded("old", "refundTx").ok).toBe(true);
  ledger.close();
  rmSync(folder, { recursive: true, force: true });
});
