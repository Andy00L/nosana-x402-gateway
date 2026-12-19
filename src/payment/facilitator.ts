import { type Result, ok, err } from "../lib/result.ts";
import { requestJson, isRecord, describeUpstreamFailure } from "../lib/requestJson.ts";
import { createRefreshingValue } from "../lib/refreshingValue.ts";
import type { RentQuote } from "../nosana/pricing.ts";
import { type NetworkConstants, UPSTREAM_TIMEOUTS_MS } from "../config.ts";

export const QUOTE_TIMEOUT_SECONDS = 300;

// x402 v2 wire shapes (sourceRef: x402-solana 2.0.4 createPaymentRequirements
// and create402Response, the coinbase/x402 v2 spec).
export interface PaymentRequirements {
  readonly scheme: "exact";
  readonly network: string;
  readonly amount: string;
  readonly payTo: string;
  readonly maxTimeoutSeconds: number;
  readonly asset: string;
  readonly extra: { readonly feePayer: string; readonly description: string; readonly mimeType: string; readonly resource: string };
}

export type SettleOutcome =
  | { readonly kind: "settled"; readonly transaction: string; readonly payer: string | null }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "unknown"; readonly reason: string; readonly transaction: string | null };

export interface VerifyFailure {
  readonly status: 402 | 502;
  readonly message: string;
}

export interface Facilitator {
  readonly readFeePayer: () => Promise<Result<string>>;
  readonly buildRequirements: (quote: RentQuote, resourceUrl: string) => Promise<Result<PaymentRequirements>>;
  readonly verify: (paymentPayload: unknown, requirements: PaymentRequirements) => Promise<Result<string | null, VerifyFailure>>;
  readonly settle: (paymentPayload: unknown, requirements: PaymentRequirements) => Promise<SettleOutcome>;
}

const SOLANA_SIGNATURE_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
export const isPlausibleSignature = (value: unknown): value is string =>
  typeof value === "string" && SOLANA_SIGNATURE_PATTERN.test(value);

export const decodePaymentHeader = (paymentHeader: string): Result<Record<string, unknown>> => {
  try {
    const decoded: unknown = JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf8"));
    return isRecord(decoded) ? ok(decoded) : err("payment header is not a base64 JSON object");
  } catch {
    return err("payment header is not a base64 JSON object");
  }
};

export const buildPaymentRequiredBody = (requirements: PaymentRequirements) => ({
  x402Version: 2,
  resource: {
    url: requirements.extra.resource,
    description: requirements.extra.description,
    mimeType: requirements.extra.mimeType,
  },
  accepts: [requirements],
  error: "Payment required",
});

// The client upgrades to v2 and pays in PAYMENT-SIGNATURE only when the 402
// carries this header (sourceRef: x402-solana createPaymentFetch).
export const PAYMENT_REQUIRED_HEADER = "PAYMENT-REQUIRED";
export const PAYMENT_SIGNATURE_HEADER = "PAYMENT-SIGNATURE";
export const encodePaymentRequiredHeader = (body: unknown): string =>
  Buffer.from(JSON.stringify(body), "utf8").toString("base64");

// The first "exact" kind for this network, matched on its v2 CAIP-2 id or its
// v1 name. x402-solana 2.0.4 matched on the substring "devnet", which the
// devnet CAIP-2 id does not contain, so on devnet it picked the mainnet signer.
export const selectFeePayer = (supported: unknown, network: NetworkConstants): Result<string> => {
  const kinds = isRecord(supported) && Array.isArray(supported.kinds) ? supported.kinds : [];
  for (const kind of kinds) {
    const matchesNetwork =
      isRecord(kind) && (kind.network === network.x402Network || kind.network === network.x402LegacyNetwork);
    if (matchesNetwork && kind.scheme === "exact" && isRecord(kind.extra) && typeof kind.extra.feePayer === "string") {
      return ok(kind.extra.feePayer);
    }
  }
  return err(`facilitator does not support the exact scheme on ${network.x402Network}`);
};

export const classifySettleAnswer = (answer: unknown): SettleOutcome => {
  const body = isRecord(answer) ? answer : {};
  const transaction = typeof body.transaction === "string" && body.transaction !== "" ? body.transaction : null;
  if (body.success === true) {
    return isPlausibleSignature(transaction)
      ? { kind: "settled", transaction, payer: typeof body.payer === "string" ? body.payer : null }
      : { kind: "unknown", reason: "settle reported success without a usable transaction signature", transaction: null };
  }
  const errorReason = typeof body.errorReason === "string" ? body.errorReason : "settlement rejected";
  if (body.success === false && transaction === null && errorReason !== "settlement_pending") {
    return { kind: "rejected", reason: errorReason };
  }
  return { kind: "unknown", reason: `settle outcome not final: ${errorReason}`, transaction };
};

export const createFacilitator = (facilitatorUrl: string, network: NetworkConstants, payTo: string): Facilitator => {
  const readFeePayer = createRefreshingValue(
    async () => {
      const supported = await requestJson(`${facilitatorUrl}/supported`, { timeoutMs: UPSTREAM_TIMEOUTS_MS.feePayerRead });
      return supported.ok
        ? selectFeePayer(supported.value, network)
        : err(`facilitator unreachable: ${describeUpstreamFailure(supported.reason)}`);
    },
    { freshForMs: 5 * 60_000, servableForMs: 30 * 60_000 },
  );

  const buildRequirements: Facilitator["buildRequirements"] = async (quote, resourceUrl) => {
    const feePayer = await readFeePayer();
    if (!feePayer.ok) {
      return feePayer;
    }
    return ok({
      scheme: "exact",
      network: network.x402Network,
      amount: quote.amountAtomic.toString(),
      payTo,
      maxTimeoutSeconds: QUOTE_TIMEOUT_SECONDS,
      asset: network.usdcMint,
      extra: {
        feePayer: feePayer.value,
        description: `Nosana GPU rental: ${quote.market.name} for ${quote.durationMinutes} minutes`,
        mimeType: "application/json",
        resource: resourceUrl,
      },
    });
  };

  const verify: Facilitator["verify"] = async (paymentPayload, requirements) => {
    const answer = await requestJson(`${facilitatorUrl}/verify`, {
      method: "POST",
      body: { paymentPayload, paymentRequirements: requirements },
      timeoutMs: UPSTREAM_TIMEOUTS_MS.verify,
    });
    if (!answer.ok) {
      return err({ status: 502, message: `facilitator unreachable during verification: ${describeUpstreamFailure(answer.reason)}` });
    }
    const body = isRecord(answer.value) ? answer.value : {};
    if (body.isValid !== true) {
      const invalidReason = typeof body.invalidReason === "string" ? body.invalidReason : "invalid payment";
      return err({ status: 402, message: `payment verification failed: ${invalidReason}` });
    }
    return ok(typeof body.payer === "string" ? body.payer : null);
  };

  const settle: Facilitator["settle"] = async (paymentPayload, requirements) => {
    const answer = await requestJson(`${facilitatorUrl}/settle`, {
      method: "POST",
      body: { paymentPayload, paymentRequirements: requirements },
      timeoutMs: UPSTREAM_TIMEOUTS_MS.settle,
    });
    return answer.ok
      ? classifySettleAnswer(answer.value)
      : { kind: "unknown", reason: `settle outcome unknown: ${describeUpstreamFailure(answer.reason)}`, transaction: null };
  };

  return { readFeePayer, buildRequirements, verify, settle };
};
