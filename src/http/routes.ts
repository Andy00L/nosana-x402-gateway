import { defaultIPFSConfig } from "@nosana/ipfs/dist/defaults/index.js";
import { validateJobDefinition } from "@nosana/types";
import type { BunRequest, Server } from "bun";
import { type Result, ok, err } from "../lib/result.ts";
import { createRefreshingValue } from "../lib/refreshingValue.ts";
import { type GatewayConfig, MAX_RENT_MINUTES, MIN_EXTEND_MINUTES, MIN_RENT_MINUTES } from "../config.ts";
import { type GatewayMarket, type RentQuote, computeRentQuote, creditsCoverQuote, formatAtomicUsd } from "../nosana/pricing.ts";
import { type MarketAvailability, readMarketAvailability } from "../nosana/chain.ts";
import { deriveServiceEndpoints } from "../nosana/endpoints.ts";
import type { NosanaApi } from "../nosana/api.ts";
import {
  type Facilitator,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  buildPaymentRequiredBody,
  encodePaymentRequiredHeader,
} from "../payment/facilitator.ts";
import { type CheckoutDependencies, type Fulfillment, type PaidReceipt, checkout } from "../payment/checkout.ts";
import { signSession, verifySession } from "../payment/session.ts";
import { type RateLimiter } from "./rateLimit.ts";
import { respondWithJson, respondWithError, readJsonObject } from "./respond.ts";
import { PAYMENT_CHALLENGE_HINT, buildRentNextSteps, buildServiceDescription } from "./guide.ts";

export interface RouteDependencies extends CheckoutDependencies {
  readonly config: GatewayConfig;
  readonly nosana: NosanaApi;
  readonly facilitator: Facilitator;
  readonly limiter: RateLimiter;
}

interface MarketIndex {
  readonly markets: GatewayMarket[];
  readonly bySlugOrAddress: Map<string, GatewayMarket>;
}

const AVAILABILITY_NOTES: Record<MarketAvailability["status"], (availability: MarketAvailability) => string> = {
  nodes_available: (availability) => `${availability.nodesAvailable} GPU host(s) idle now; a paid job starts immediately`,
  queued: (availability) => `no idle host; ${availability.jobsQueued} job(s) queued ahead; renting here needs "require_available": false and waits for a host`,
  no_nodes_available: () => 'no idle host right now; renting here needs "require_available": false and waits for the next host',
};

export const formatAvailability = (availability: Result<MarketAvailability>) =>
  availability.ok
    ? {
        status: availability.value.status,
        nodes_available: availability.value.nodesAvailable,
        jobs_queued: availability.value.jobsQueued,
        note: AVAILABILITY_NOTES[availability.value.status](availability.value),
      }
    : {
        status: "unknown",
        nodes_available: 0,
        jobs_queued: 0,
        note: "market queue could not be read right now; availability is unknown",
      };

const selectAvailability = (
  allAvailability: Result<Map<string, MarketAvailability>>,
  marketAddress: string,
): Result<MarketAvailability> => {
  if (!allAvailability.ok) {
    return allAvailability;
  }
  const availability = allAvailability.value.get(marketAddress);
  return availability ? ok(availability) : err(`market ${marketAddress} has no on-chain queue`);
};

// Measured 2026-12-19: nosana.mypinata.cloud answers 403 to Python-urllib's
// default User-Agent and 200 to curl's.
const RESULT_FETCH_NOTE = "send a User-Agent header other than Python-urllib's default: the IPFS gateway refuses it with 403";

const readDurationMinutes = (value: unknown, minimumMinutes: number): Result<number> =>
  Number.isInteger(value) && typeof value === "number" && value >= minimumMinutes && value <= MAX_RENT_MINUTES
    ? ok(value)
    : err(`"duration_minutes" is required: an integer from ${minimumMinutes} to ${MAX_RENT_MINUTES}`);

const describeJobValidation = (validation: ReturnType<typeof validateJobDefinition>): string =>
  validation.success
    ? ""
    : validation.errors
        .slice(0, 5)
        .map((validationError) => `${validationError.path}: expected ${validationError.expected}`)
        .join("; ");

export const createRoutes = (dependencies: RouteDependencies) => {
  const { config, nosana, facilitator, limiter } = dependencies;

  const readMarkets = createRefreshingValue<MarketIndex>(
    async () => {
      const markets = await nosana.listMarkets();
      if (!markets.ok) {
        return markets;
      }
      const bySlugOrAddress = new Map<string, GatewayMarket>();
      for (const market of markets.value) {
        bySlugOrAddress.set(market.slug, market).set(market.address, market);
      }
      return ok({ markets: markets.value, bySlugOrAddress });
    },
    { freshForMs: 60_000, servableForMs: 180_000 },
  );
  const readAvailability = createRefreshingValue(() => readMarketAvailability(config.network), {
    freshForMs: 10_000,
    servableForMs: 60_000,
  });
  const readQuoteCredits = createRefreshingValue(() => nosana.readAvailableCreditsUsd(), {
    freshForMs: 15_000,
    servableForMs: 60_000,
  });

  const refuseIfRateLimited = (request: Request, server: Server<unknown>): Response | null => {
    const forwardedFor = config.trustProxy ? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() : undefined;
    const decision = limiter.check(forwardedFor || server.requestIP(request)?.address || "unknown");
    return decision.allowed
      ? null
      : respondWithError(429, `too many requests from this address: retry in ${decision.retryAfterSeconds}s`, {
          "retry-after": String(decision.retryAfterSeconds),
        });
  };

  const findMarket = async (slugOrAddress: string): Promise<Result<GatewayMarket, Response>> => {
    const marketIndex = await readMarkets();
    if (!marketIndex.ok) {
      return err(respondWithError(502, marketIndex.reason));
    }
    const market = marketIndex.value.bySlugOrAddress.get(slugOrAddress);
    return market ? ok(market) : err(respondWithError(404, `unknown market "${slugOrAddress}": list valid slugs via GET /markets`));
  };

  const describePayment = (receipt: PaidReceipt) => ({
    tx_signature: receipt.txSignature,
    amount_atomic: receipt.amountAtomic.toString(),
    amount_usd: formatAtomicUsd(receipt.amountAtomic),
  });

  const respondToPaidRequest = async (
    request: Request,
    quote: RentQuote,
    fulfillment: Fulfillment,
    availability: Result<MarketAvailability> | null,
    onPaid: (receipt: PaidReceipt) => Response,
  ): Promise<Response> => {
    const paymentHeader = request.headers.get(PAYMENT_SIGNATURE_HEADER);
    if (!paymentHeader && nosana.hasApiKey) {
      const availableCreditsUsd = await readQuoteCredits();
      if (!availableCreditsUsd.ok) {
        return respondWithError(503, availableCreditsUsd.reason);
      }
      if (!creditsCoverQuote(availableCreditsUsd.value, quote.nosanaCostAtomic, config.minCreditsFloorCents)) {
        return respondWithError(503, "gateway credits balance cannot cover this rental right now: retry later or pick a cheaper market");
      }
    }
    const requirements = await facilitator.buildRequirements(quote, request.url);
    if (!requirements.ok) {
      return respondWithError(502, requirements.reason);
    }
    if (!paymentHeader) {
      const challengeBody = buildPaymentRequiredBody(requirements.value);
      console.log(
        `[respondToPaidRequest] 402 quote: market=${quote.market.slug} minutes=${quote.durationMinutes} amountAtomic=${quote.amountAtomic}`,
      );
      return respondWithJson(
        { ...challengeBody, hint: PAYMENT_CHALLENGE_HINT, ...(availability ? { availability: formatAvailability(availability) } : {}) },
        402,
        { [PAYMENT_REQUIRED_HEADER]: encodePaymentRequiredHeader(challengeBody) },
      );
    }
    const receipt = await checkout(dependencies, paymentHeader, requirements.value, quote, fulfillment);
    return receipt.ok ? onPaid(receipt.value) : respondWithError(receipt.reason.status, receipt.reason.message);
  };

  const rent = async (request: BunRequest<"/rent">, server: Server<unknown>): Promise<Response> => {
    const refusal = refuseIfRateLimited(request, server);
    if (refusal) {
      return refusal;
    }
    const body = await readJsonObject(request);
    if (body instanceof Response) {
      return body;
    }
    const { market: marketKey, duration_minutes, job_definition, require_available } = body;
    if (typeof marketKey !== "string" || marketKey === "") {
      return respondWithError(400, '"market" is required: a market slug (see GET /markets) or address');
    }
    const durationMinutes = readDurationMinutes(duration_minutes, MIN_RENT_MINUTES);
    if (!durationMinutes.ok) {
      return respondWithError(400, durationMinutes.reason);
    }
    if (require_available !== undefined && typeof require_available !== "boolean") {
      return respondWithError(400, '"require_available" must be a boolean when provided');
    }
    const isIdleHostRequired = require_available !== false;
    const market = await findMarket(marketKey);
    if (!market.ok) {
      return market.reason;
    }
    const jobValidation = validateJobDefinition(job_definition);
    if (!jobValidation.success) {
      return respondWithError(400, `invalid job_definition: ${describeJobValidation(jobValidation)}`);
    }
    const quote = computeRentQuote(market.value, durationMinutes.value, config.operatorMarkupBasisPoints);
    const availability = selectAvailability(await readAvailability(), market.value.address);
    if (isIdleHostRequired && !availability.ok) {
      return respondWithError(
        503,
        `GPU host availability could not be read (${availability.reason}): retry shortly, or send "require_available": false to pay without this check`,
      );
    }
    if (isIdleHostRequired && availability.ok && availability.value.status !== "nodes_available") {
      return respondWithError(
        409,
        `no GPU host is idle in this market right now (${AVAILABILITY_NOTES[availability.value.status](availability.value)}): pick a market with idle hosts from GET /markets, or send "require_available": false to pay and wait`,
      );
    }
    return respondToPaidRequest(request, quote, { kind: "rent", jobDefinition: jobValidation.data }, availability, (receipt) => {
      const session = signSession(
        {
          deployment_id: receipt.deploymentId,
          tx_signature: receipt.txSignature,
          payer: receipt.payer,
          started_at: receipt.provisionedAtSeconds,
          minutes: receipt.durationMinutes,
        },
        config.jwtSecret,
      );
      return respondWithJson({
        deployment_id: receipt.deploymentId,
        status: receipt.replayed ? "replayed" : "QUEUED",
        endpoints: receipt.replayed ? [] : deriveServiceEndpoints(jobValidation.data, receipt.deploymentId, config.network.exposeDomain),
        session,
        payment: describePayment(receipt),
        next: buildRentNextSteps(receipt.deploymentId),
      });
    });
  };

  const readRental = async (request: BunRequest<"/rent/:id">): Promise<Response> => {
    const session = verifySession(request.headers.get("authorization"), request.params.id, config.jwtSecret);
    if (!session.ok) {
      return respondWithError(401, session.reason);
    }
    const job = await nosana.getJob(request.params.id);
    if (!job.ok) {
      return respondWithError(502, job.reason);
    }
    return respondWithJson({
      deployment_id: job.value.address,
      status: job.value.state,
      endpoints: deriveServiceEndpoints(
        typeof job.value.jobDefinition === "object" && job.value.jobDefinition !== null ? job.value.jobDefinition : {},
        job.value.address,
        config.network.exposeDomain,
      ),
      timeout_minutes: job.value.timeoutMinutes,
      result: job.value.resultCid
        ? { ipfs_cid: job.value.resultCid, url: `${defaultIPFSConfig.gateway}${job.value.resultCid}`, fetch_note: RESULT_FETCH_NOTE }
        : null,
    });
  };

  const extendRental = async (request: BunRequest<"/rent/:id/extend">, server: Server<unknown>): Promise<Response> => {
    const deploymentId = request.params.id;
    const session = verifySession(request.headers.get("authorization"), deploymentId, config.jwtSecret);
    if (!session.ok) {
      return respondWithError(401, session.reason);
    }
    const refusal = refuseIfRateLimited(request, server);
    if (refusal) {
      return refusal;
    }
    const body = await readJsonObject(request);
    if (body instanceof Response) {
      return body;
    }
    const addedMinutes = readDurationMinutes(body.duration_minutes, MIN_EXTEND_MINUTES);
    if (!addedMinutes.ok) {
      return respondWithError(400, addedMinutes.reason);
    }
    const job = await nosana.getJob(deploymentId);
    if (!job.ok) {
      return respondWithError(502, job.reason);
    }
    if (job.value.state === "COMPLETED" || job.value.state === "STOPPED") {
      return respondWithError(409, `deployment has ended (${job.value.state}): rent a new one instead of extending`);
    }
    const market = await findMarket(job.value.marketAddress);
    if (!market.ok) {
      return market.reason;
    }
    const quote = computeRentQuote(market.value, addedMinutes.value, config.operatorMarkupBasisPoints);
    return respondToPaidRequest(request, quote, { kind: "extend", deploymentId }, null, (receipt) => {
      const totalMinutes = session.value.minutes + receipt.durationMinutes;
      return respondWithJson({
        deployment_id: deploymentId,
        status: receipt.replayed ? "replayed" : "extended",
        timeout_minutes: totalMinutes,
        session: signSession(
          { ...session.value, tx_signature: receipt.txSignature, minutes: totalMinutes },
          config.jwtSecret,
        ),
        payment: describePayment(receipt),
      });
    });
  };

  const stopRental = async (request: BunRequest<"/rent/:id/stop">): Promise<Response> => {
    const session = verifySession(request.headers.get("authorization"), request.params.id, config.jwtSecret);
    if (!session.ok) {
      return respondWithError(401, session.reason);
    }
    const stopped = await nosana.stopJob(request.params.id);
    if (!stopped.ok) {
      return respondWithError(502, stopped.reason);
    }
    console.log(`[stopRental] stopped: deployment=${request.params.id} outcome=${stopped.value}`);
    return respondWithJson({ deployment_id: request.params.id, status: "STOPPED", outcome: stopped.value });
  };

  const listMarkets = async (request: BunRequest<"/markets">, server: Server<unknown>): Promise<Response> => {
    const refusal = refuseIfRateLimited(request, server);
    if (refusal) {
      return refusal;
    }
    const [marketIndex, allAvailability] = await Promise.all([readMarkets(), readAvailability()]);
    if (!marketIndex.ok) {
      return respondWithError(502, marketIndex.reason);
    }
    return respondWithJson({
      operator_markup_percent: config.operatorMarkupBasisPoints / 100,
      markets: marketIndex.value.markets.map((market) => ({
        slug: market.slug,
        name: market.name,
        address: market.address,
        type: market.type,
        usd_per_hour: Number(formatAtomicUsd(computeRentQuote(market, 60, config.operatorMarkupBasisPoints).amountAtomic)),
        nosana_usd_per_hour: market.usdPerHour,
        availability: formatAvailability(selectAvailability(allAvailability, market.address)),
      })),
    });
  };

  const warmCaches = async (): Promise<void> => {
    await Promise.all([readMarkets(), readAvailability(), facilitator.readFeePayer(), nosana.hasApiKey ? readQuoteCredits() : null]);
  };

  return {
    warmCaches,
    routes: {
      "/": { GET: () => respondWithJson(buildServiceDescription(config.network.x402Network, config.operatorMarkupBasisPoints / 100)) },
      "/health": { GET: () => respondWithJson({ status: "ok" }) },
      "/markets": { GET: listMarkets },
      "/rent": { POST: rent },
      "/rent/:id": { GET: readRental },
      "/rent/:id/extend": { POST: extendRental },
      "/rent/:id/stop": { POST: stopRental },
    },
  };
};
