import type { GatewayConfig } from "./config.ts";
import { CONNECTION_IDLE_TIMEOUT_SECONDS } from "./config.ts";
import { createNosanaApi } from "./nosana/api.ts";
import { stopExpiredJobs } from "./nosana/expiredJobs.ts";
import { createFacilitator } from "./payment/facilitator.ts";
import { type Ledger, OWED_STATUSES, createLedger } from "./payment/ledger.ts";
import { resumeSettledPayments } from "./payment/checkout.ts";
import { createRateLimiter } from "./http/rateLimit.ts";
import { createRoutes } from "./http/routes.ts";
import { createAdminRoutes } from "./http/admin.ts";
import { respondWithError } from "./http/respond.ts";

export const MAX_REQUEST_BODY_BYTES = 128 * 1024;

export interface Gateway {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly ledger: Ledger;
  readonly warmCaches: () => Promise<void>;
  readonly sweepLedger: () => Promise<{ resumed: number; owed: number; stale: number }>;
  readonly stopExpiredJobs: () => Promise<number>;
  readonly stop: () => Promise<void>;
}

export const startGateway = (config: GatewayConfig, port = config.port): Gateway => {
  const nosana = createNosanaApi(config.network, config.nosanaApiKey);
  const facilitator = createFacilitator(config.facilitatorUrl, config.network, config.treasuryAddress);
  const ledger = createLedger(config.settlementDbPath);
  const dependencies = {
    config,
    nosana,
    facilitator,
    ledger,
    limiter: createRateLimiter(),
    minCreditsFloorCents: config.minCreditsFloorCents,
    inFlightCheckouts: new Map(),
  };
  const { routes, warmCaches } = createRoutes(dependencies);
  const server = Bun.serve({
    port,
    idleTimeout: CONNECTION_IDLE_TIMEOUT_SECONDS,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    routes: { ...routes, ...createAdminRoutes(config, ledger, nosana) },
    fetch: () => respondWithError(404, "not found"),
    error: (unexpectedError) => {
      console.error("[startGateway] unhandled error:", unexpectedError);
      return respondWithError(500, "internal error");
    },
  });

  const sweepLedger: Gateway["sweepLedger"] = async () => {
    const resumed = await resumeSettledPayments(dependencies);
    const owed = ledger.listByStatus(OWED_STATUSES);
    const stale = ledger.listStaleReservations();
    if (resumed > 0 || owed.length > 0 || stale.length > 0) {
      console.error(
        `[sweepLedger] resumed=${resumed} owed=${owed.length} staleReservations=${stale.length}: details in GET /admin/refunds`,
      );
    }
    return { resumed, owed: owed.length, stale: stale.length };
  };

  return {
    server,
    ledger,
    warmCaches,
    sweepLedger,
    stopExpiredJobs: () => stopExpiredJobs(dependencies),
    stop: async () => {
      await server.stop();
      ledger.close();
    },
  };
};
