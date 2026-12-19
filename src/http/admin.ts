import { timingSafeEqual } from "node:crypto";
import type { BunRequest } from "bun";
import { type Ledger, type PaymentRecord, type PaymentStatus, OWED_STATUSES, PAYMENT_STATUSES, SETTLED_RESUME_WINDOW_SECONDS } from "../payment/ledger.ts";
import { isPlausibleSignature } from "../payment/facilitator.ts";
import { formatAtomicUsd } from "../nosana/pricing.ts";
import type { NosanaApi } from "../nosana/api.ts";
import type { GatewayConfig } from "../config.ts";
import { respondWithJson, respondWithError, readJsonObject } from "./respond.ts";

const REFUNDS_HOW_TO =
  'A settled row is still being fulfilled until refundable_after; before refunding one, confirm on Nosana that no job was posted for its ipfs_hash on its market. Run each refund_command with the treasury keypair as the signer. When a command is null the payer is unknown: find the sender of tx_signature on-chain first. After a transfer lands, record it with POST /admin/refunds/:payment_key/mark-refunded {"refund_tx_signature": "..."} to close the row.';

const isAdminTokenValid = (providedToken: string | null, expectedToken: string): boolean => {
  const providedBytes = Buffer.from(providedToken ?? "");
  const expectedBytes = Buffer.from(expectedToken);
  return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
};

// A prebuilt unsigned transaction would expire with its blockhash in about two
// minutes; the spl-token command is signed and sent in one step.
const buildRefundCommand = (usdcMint: string, record: PaymentRecord): string | null =>
  record.payer
    ? `spl-token transfer ${usdcMint} ${formatAtomicUsd(record.amountAtomic)} ${record.payer} --fund-recipient`
    : null;

// usdc_in = credits_spent + custodial_float + refunded, exact to the unit.
// settle_rejected moved no money and is left out of all four.
export const buildReconciliation = (totals: Map<PaymentStatus, { count: number; totalAtomic: bigint }>) => {
  const sumOf = (statuses: readonly PaymentStatus[]) =>
    statuses.reduce((sum, status) => sum + (totals.get(status)?.totalAtomic ?? 0n), 0n);
  const countOf = (statuses: readonly PaymentStatus[]) =>
    statuses.reduce((sum, status) => sum + (totals.get(status)?.count ?? 0), 0);
  const usdcIn = sumOf(["settled", "provisioned", "provision_failed", "settle_unknown", "refunded"]);
  const custodialFloat = sumOf(OWED_STATUSES);
  return {
    usdc_in_atomic: usdcIn.toString(),
    usdc_in_usd: formatAtomicUsd(usdcIn),
    credits_spent_atomic: sumOf(["provisioned"]).toString(),
    custodial_float_atomic: custodialFloat.toString(),
    custodial_float_usd: formatAtomicUsd(custodialFloat),
    refunded_atomic: sumOf(["refunded"]).toString(),
    refunded_usd: formatAtomicUsd(sumOf(["refunded"])),
    refund_owed_count: countOf(OWED_STATUSES),
  };
};

export const createAdminRoutes = (config: GatewayConfig, ledger: Ledger, nosana: NosanaApi) => {
  const refuseUnlessAdmin = (request: Request): Response | null => {
    if (!config.adminToken) {
      return respondWithError(404, "not found");
    }
    return isAdminTokenValid(request.headers.get("x-admin-token"), config.adminToken)
      ? null
      : respondWithError(401, "admin token missing or invalid");
  };

  const readLedger = async (request: Request): Promise<Response> => {
    const refusal = refuseUnlessAdmin(request);
    if (refusal) {
      return refusal;
    }
    const totals = ledger.totalsByStatus();
    const credits = await nosana.readAvailableCreditsUsd();
    return respondWithJson({
      ledger: Object.fromEntries(PAYMENT_STATUSES.map((status) => [`${status}_count`, totals.get(status)?.count ?? 0])),
      reconciliation: buildReconciliation(totals),
      nosana_credits: credits.ok ? { available_usd: credits.value } : { error: credits.reason },
    });
  };

  const listRefunds = (request: Request): Response => {
    const refusal = refuseUnlessAdmin(request);
    if (refusal) {
      return refusal;
    }
    return respondWithJson({
      refunds: ledger.listByStatus(OWED_STATUSES).map((record) => ({
        payment_key: record.paymentKey,
        status: record.status,
        tx_signature: record.txSignature,
        payer: record.payer,
        market_slug: record.marketSlug,
        amount_atomic: record.amountAtomic.toString(),
        amount_usd: formatAtomicUsd(record.amountAtomic),
        deployment_id: record.deploymentId,
        ipfs_hash: record.ipfsHash,
        refundable_after:
          record.status === "settled" ? new Date((record.updatedAtSeconds + SETTLED_RESUME_WINDOW_SECONDS) * 1000).toISOString() : null,
        refund_command: buildRefundCommand(config.network.usdcMint, record),
      })),
      stale_reservations: ledger.listStaleReservations().map((record) => ({
        payment_key: record.paymentKey,
        market_slug: record.marketSlug,
        amount_atomic: record.amountAtomic.toString(),
        amount_usd: formatAtomicUsd(record.amountAtomic),
        note: "reservation stuck mid-settle: check the treasury on-chain for a transfer of this amount; if it landed, refund the sender and record it here",
      })),
      how_to: REFUNDS_HOW_TO,
    });
  };

  const markRefunded = async (request: BunRequest<"/admin/refunds/:paymentKey/mark-refunded">): Promise<Response> => {
    const refusal = refuseUnlessAdmin(request);
    if (refusal) {
      return refusal;
    }
    const body = await readJsonObject(request);
    if (body instanceof Response) {
      return body;
    }
    if (!isPlausibleSignature(body.refund_tx_signature)) {
      return respondWithError(400, '"refund_tx_signature" is required: the base58 signature of the refund transfer');
    }
    const marked = ledger.markRefunded(request.params.paymentKey, body.refund_tx_signature);
    if (!marked.ok) {
      return respondWithError(marked.reason.code === "not_found" ? 404 : 409, marked.reason.message);
    }
    console.log(`[markRefunded] refund recorded: payment=${request.params.paymentKey} refundTx=${body.refund_tx_signature}`);
    return respondWithJson({
      payment_key: request.params.paymentKey,
      status: "refunded",
      refund_tx_signature: body.refund_tx_signature,
    });
  };

  return {
    "/admin/ledger": { GET: readLedger },
    "/admin/refunds": { GET: listRefunds },
    "/admin/refunds/:paymentKey/mark-refunded": { POST: markRefunded },
  };
};
