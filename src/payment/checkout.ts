import { createHash } from "node:crypto";
import { type Result, ok, err } from "../lib/result.ts";
import { type Facilitator, type PaymentRequirements, decodePaymentHeader } from "./facilitator.ts";
import { type Ledger, type PaymentRecord, SETTLED_RESUME_WINDOW_SECONDS } from "./ledger.ts";
import { type NosanaApi, callWithIdempotencyKey } from "../nosana/api.ts";
import { type RentQuote, creditsCoverQuote, formatAtomicUsd } from "../nosana/pricing.ts";
import { UPSTREAM_TIMEOUTS_MS } from "../config.ts";

export const RESUME_AFTER_SECONDS = 300;

export interface InFlightCheckout {
  readonly fulfillmentKey: string;
  readonly receipt: Promise<Result<PaidReceipt, CheckoutFailure>>;
}

export interface CheckoutDependencies {
  readonly facilitator: Facilitator;
  readonly ledger: Ledger;
  readonly nosana: NosanaApi;
  readonly minCreditsFloorCents: number;
  readonly inFlightCheckouts: Map<string, InFlightCheckout>;
}

export type FulfillmentDependencies = Pick<CheckoutDependencies, "ledger" | "nosana">;

export type Fulfillment =
  | { readonly kind: "rent"; readonly jobDefinition: unknown }
  | { readonly kind: "extend"; readonly deploymentId: string };

export interface PaidReceipt {
  readonly kind: PaymentRecord["kind"];
  readonly paymentKey: string;
  readonly durationMinutes: number;
  readonly amountAtomic: bigint;
  readonly deploymentId: string;
  readonly txSignature: string;
  readonly payer: string | null;
  readonly replayed: boolean;
  readonly provisionedAtSeconds: number;
}

export interface CheckoutFailure {
  readonly status: 402 | 409 | 502 | 503;
  readonly message: string;
}

export const hashPaymentHeader = (paymentHeader: string): string =>
  createHash("sha256").update(paymentHeader).digest("hex");

const fail = (status: CheckoutFailure["status"], message: string) => err({ status, message });

const toReceipt = (record: PaymentRecord, deploymentId: string, replayed: boolean, provisionedAtSeconds: number): PaidReceipt => ({
  kind: record.kind,
  paymentKey: record.paymentKey,
  durationMinutes: record.durationMinutes,
  amountAtomic: record.amountAtomic,
  deploymentId,
  txSignature: record.txSignature ?? "",
  payer: record.payer,
  replayed,
  provisionedAtSeconds,
});

const answerKnownPayment = (
  record: PaymentRecord | null,
  fulfillment: Fulfillment,
): Result<PaidReceipt, CheckoutFailure> => {
  const isSameRequest =
    record?.kind === fulfillment.kind && (fulfillment.kind === "rent" || record.deploymentId === fulfillment.deploymentId);
  if (record && !isSameRequest) {
    return fail(409, "this payment was already used for another request");
  }
  if (record?.status === "provisioned" && record.deploymentId) {
    return ok(toReceipt(record, record.deploymentId, true, record.updatedAtSeconds));
  }
  if (record?.status === "reserved" || record?.status === "settled") {
    return fail(409, "this payment is still being processed: send the same request again in a few seconds");
  }
  return fail(409, `this payment was already submitted to the gateway (status: ${record?.status ?? "unknown"})`);
};

export interface FulfillmentFailure {
  readonly message: string;
  readonly stillPending: boolean;
}

export const fulfillSettledPayment = async (
  dependencies: FulfillmentDependencies,
  record: PaymentRecord,
  deadlineMs: number,
): Promise<Result<PaidReceipt, FulfillmentFailure>> => {
  const { nosana, ledger } = dependencies;
  const baseKey = `nosana-x402:${record.paymentKey}`;
  const { ipfsHash, marketAddress, deploymentId, durationMinutes } = record;
  const posted =
    record.kind === "rent" && ipfsHash && marketAddress
      ? await callWithIdempotencyKey(baseKey, deadlineMs, (idempotencyKey) =>
          nosana.postJob({ ipfsHash, marketAddress, durationMinutes }, idempotencyKey),
        )
      : record.kind === "extend" && deploymentId
        ? await callWithIdempotencyKey(baseKey, deadlineMs, (idempotencyKey) =>
            nosana.extendJob(deploymentId, durationMinutes, idempotencyKey),
          )
        : err({ message: "the ledger row lacks the job details needed to fulfil it", mayHaveLanded: false });
  if (!posted.ok) {
    if (posted.reason.mayHaveLanded) {
      console.error(`[fulfillSettledPayment] job post unconfirmed, the sweep retries it: tx=${record.txSignature} reason=${posted.reason.message}`);
      return err({ message: posted.reason.message, stillPending: true });
    }
    ledger.advance(record.paymentKey, "provision_failed", { deploymentId });
    console.error(`[fulfillSettledPayment] PAID BUT NOT FULFILLED tx=${record.txSignature} reason=${posted.reason.message}`);
    return err({ message: posted.reason.message, stillPending: false });
  }
  ledger.advance(record.paymentKey, "provisioned", { deploymentId: posted.value.jobAddress });
  console.log(
    `[fulfillSettledPayment] ${record.kind} ${posted.value.jobAddress}: charged ${formatAtomicUsd(record.amountAtomic)} USD, Nosana cost ${posted.value.costUsd ?? "unreported"} USD, tx=${record.txSignature}`,
  );
  return ok(toReceipt(record, posted.value.jobAddress, false, Math.floor(Date.now() / 1000)));
};

const runCheckout = async (
  dependencies: CheckoutDependencies,
  paymentHeader: string,
  paymentKey: string,
  requirements: PaymentRequirements,
  quote: RentQuote,
  fulfillment: Fulfillment,
): Promise<Result<PaidReceipt, CheckoutFailure>> => {
  const { facilitator, ledger, nosana } = dependencies;
  if (!nosana.hasApiKey) {
    return fail(503, "gateway is not configured for fulfillment (no Nosana API key): payment refused before any money moved");
  }
  const paymentPayload = decodePaymentHeader(paymentHeader);
  if (!paymentPayload.ok) {
    return fail(402, paymentPayload.reason);
  }
  const knownPayment = ledger.find(paymentKey);
  if (knownPayment) {
    return answerKnownPayment(knownPayment, fulfillment);
  }

  const [verified, availableCreditsUsd, pinned] = await Promise.all([
    facilitator.verify(paymentPayload.value, requirements),
    nosana.readAvailableCreditsUsd(),
    fulfillment.kind === "rent" ? nosana.pinJobDefinition(fulfillment.jobDefinition) : Promise.resolve(ok(null)),
  ]);
  if (!verified.ok) {
    return err(verified.reason);
  }
  if (!availableCreditsUsd.ok) {
    return fail(503, availableCreditsUsd.reason);
  }
  if (!creditsCoverQuote(availableCreditsUsd.value, quote.nosanaCostAtomic, dependencies.minCreditsFloorCents)) {
    return fail(503, "gateway credits balance cannot cover this rental right now: retry later or pick a cheaper market");
  }
  if (!pinned.ok) {
    return fail(502, `${pinned.reason}: no money moved`);
  }

  const reservation = ledger.reserve({
    paymentKey,
    kind: fulfillment.kind,
    marketSlug: quote.market.slug,
    marketAddress: quote.market.address,
    ipfsHash: pinned.value,
    durationMinutes: quote.durationMinutes,
    amountAtomic: quote.amountAtomic,
    deploymentId: fulfillment.kind === "extend" ? fulfillment.deploymentId : null,
  });
  if (!reservation.ok) {
    return answerKnownPayment(reservation.reason, fulfillment);
  }

  const settled = await facilitator.settle(paymentPayload.value, requirements);
  if (settled.kind === "rejected") {
    ledger.advance(paymentKey, "settle_rejected");
    return fail(402, `payment settlement failed: ${settled.reason}`);
  }
  if (settled.kind === "unknown") {
    const recorded = ledger.advance(paymentKey, "settle_unknown", { txSignature: settled.transaction });
    if (!recorded.ok) {
      ledger.advance(paymentKey, "settle_unknown");
    }
    console.error(`[checkout] settle outcome unknown, kept for reconciliation: ${settled.reason} tx=${settled.transaction}`);
    return fail(502, `${settled.reason}: the payment is recorded for reconciliation, keep your payment header`);
  }
  const markedSettled = ledger.advance(paymentKey, "settled", {
    txSignature: settled.transaction,
    payer: verified.value ?? settled.payer,
  });
  if (!markedSettled.ok) {
    ledger.advance(paymentKey, "settle_unknown");
    console.error(`[checkout] ${markedSettled.reason} tx=${settled.transaction}`);
    return fail(409, markedSettled.reason);
  }

  const settledRecord = ledger.find(paymentKey);
  const fulfilled = settledRecord
    ? await fulfillSettledPayment(dependencies, settledRecord, Date.now() + UPSTREAM_TIMEOUTS_MS.fulfillTotal)
    : err({ message: "settled payment vanished from the ledger", stillPending: false });
  if (!fulfilled.ok) {
    return fail(
      502,
      fulfilled.reason.stillPending
        ? `payment settled but Nosana has not confirmed the ${fulfillment.kind} yet: the gateway keeps retrying, send the same request again later to get the receipt (tx ${settled.transaction})`
        : `payment settled but the ${fulfillment.kind} failed: the payment is recorded for refund, keep transaction signature ${settled.transaction}`,
    );
  }
  return fulfilled;
};

const describeFulfillment = (fulfillment: Fulfillment): string =>
  fulfillment.kind === "rent" ? "rent" : `extend:${fulfillment.deploymentId}`;

export const checkout = (
  dependencies: CheckoutDependencies,
  paymentHeader: string,
  requirements: PaymentRequirements,
  quote: RentQuote,
  fulfillment: Fulfillment,
): Promise<Result<PaidReceipt, CheckoutFailure>> => {
  const paymentKey = hashPaymentHeader(paymentHeader);
  const fulfillmentKey = describeFulfillment(fulfillment);
  const running = dependencies.inFlightCheckouts.get(paymentKey);
  if (running) {
    return running.fulfillmentKey === fulfillmentKey
      ? running.receipt
      : Promise.resolve(fail(409, "this payment was already used for another request"));
  }
  const receipt = runCheckout(dependencies, paymentHeader, paymentKey, requirements, quote, fulfillment).finally(() =>
    dependencies.inFlightCheckouts.delete(paymentKey),
  );
  dependencies.inFlightCheckouts.set(paymentKey, { fulfillmentKey, receipt });
  return receipt;
};

export const resumeSettledPayments = async (
  dependencies: FulfillmentDependencies,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<number> => {
  const resumable = dependencies.ledger
    .listByStatus(["settled"])
    .filter((record) => {
      const ageSeconds = nowSeconds - record.updatedAtSeconds;
      const hasJobDetails = record.kind === "rent" ? Boolean(record.ipfsHash && record.marketAddress) : Boolean(record.deploymentId);
      return hasJobDetails && ageSeconds >= RESUME_AFTER_SECONDS && ageSeconds <= SETTLED_RESUME_WINDOW_SECONDS;
    });
  for (const record of resumable) {
    await fulfillSettledPayment(dependencies, record, Date.now() + UPSTREAM_TIMEOUTS_MS.fulfillTotal);
  }
  return resumable.length;
};
