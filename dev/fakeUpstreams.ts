import { randomBytes } from "node:crypto";
import bs58 from "bs58";
import facilitatorSupported from "./fixtures/facilitator-supported.json";
import nosanaMarkets from "./fixtures/nosana-markets.json";
import marketQueuesSlice from "./fixtures/market-queues-slice.json";

// Stand-in for every upstream the gateway calls: the x402 facilitator, the
// Nosana REST services, Pinata and the Solana RPC. A request's first path
// segment names the real host, so https://facilitator.payai.network/verify is
// served here as /facilitator.payai.network/verify. Default latencies are the
// round trips measured from the dev box on 2026-12-19; rows marked estimate
// could not be measured without spending money.
export const MEASURED_LATENCY_MS: Record<string, number> = {
  "GET facilitator/supported": 105,
  "POST facilitator/verify": 300,
  "POST facilitator/settle": 1000,
  "GET host-manager/markets": 610,
  "POST rpc/getProgramAccounts": 85,
  "GET client-manager/credits/balance": 425,
  "POST client-manager/jobs/list": 2000,
  "POST client-manager/jobs/extend": 2000,
  "POST client-manager/jobs/stop": 1000,
  "GET indexer/jobs": 300,
  "POST pinata/pin": 400,
};
export const ESTIMATED_ROUTES = new Set([
  "POST facilitator/verify",
  "POST facilitator/settle",
  "POST client-manager/jobs/list",
  "POST client-manager/jobs/extend",
  "POST client-manager/jobs/stop",
  "GET indexer/jobs",
  "POST pinata/pin",
]);

export const UPSTREAM_HOSTS = {
  facilitator: "facilitator.payai.network",
  clientManager: "client-manager.k8s.prd.nosana.com",
  hostManager: "host-manager.k8s.prd.nosana.com",
  indexer: "blockchain-indexer.k8s.prd.nos.ci",
  pinata: "api.pinata.cloud",
  solanaRpc: "api.mainnet-beta.solana.com",
  solanaRpcKit: "rpc.ironforge.network",
} as const;

export type SettleBehavior =
  | "ok"
  | "reject"
  | "http-502-after-broadcast"
  | "network-error-after-broadcast"
  | "hang"
  | "bad-signature"
  | "pending-then-confirm"
  | "pending-then-fail"
  | "pending-forever";
export type JobPostBehavior = "ok" | "http-503-once" | "http-503-always" | "payload-mismatch" | "expired-key-once" | "hang";

export interface FakeUpstreamControls {
  settleBehavior: SettleBehavior;
  jobPostBehavior: JobPostBehavior;
  verifyIsValid: boolean;
  availableCreditsUsd: number;
  latencyScale: number;
  jobState: number;
  jobIsTerminal: boolean;
  stopFailuresLeft: number;
  jobStartedSecondsAgo: number;
  idleHostsByMarket: Record<string, number>;
  queueReadFails: boolean;
}

export interface FakeUpstreamLedger {
  readonly callsByRoute: Map<string, number>;
  readonly broadcastTransfers: string[];
  readonly postedJobsByIdempotencyKey: Map<string, string>;
  readonly postedJobsWithoutKey: string[];
}

export interface FakeUpstreams {
  readonly url: string;
  readonly controls: FakeUpstreamControls;
  readonly ledger: FakeUpstreamLedger;
  readonly stop: () => void;
}

const createBase58Id = (byteLength: number): string => bs58.encode(randomBytes(byteLength));

const pauseFor = (milliseconds: number): Promise<void> =>
  milliseconds > 0 ? Bun.sleep(milliseconds) : Promise.resolve();

const HANG_FOREVER_MS = 3_600_000;
// sourceRef: @nosana/api 3.2.4 client-manager schema, POST /jobs/list: "Credit-paid
// jobs must run at least 3600 seconds; a shorter timeout returns 400."
const CREDIT_JOB_MIN_TIMEOUT_SECONDS = 3600;
const SIGN_OFF_RESULT_CID = "QmakwWZGymDcKxxfUnZTJgNvVsHmYC2kSvV2mxJYJrKEng";
const EMPTY_RESULT_CID = "QmNLei78zWmzUdbeRB3CiUfAizWUrbeeZh5K1rhAQKCh51";

const NODE_QUEUE_TYPE = 1;
export const TEST_MARKET_ADDRESS = nosanaMarkets.find((market) => market.slug === "nvidia-3060")?.address ?? "";

const encodeIdleHostQueue = (idleHostCount: number): string => {
  const queueFields = Buffer.alloc(5);
  queueFields[0] = NODE_QUEUE_TYPE;
  queueFields.writeUInt32LE(idleHostCount, 1);
  return queueFields.toString("base64");
};

const SIGN_OFF_JOB_DEFINITION = {
  version: "0.1",
  type: "container",
  ops: [{ type: "container/run", id: "nginx", args: { image: "nginx", expose: 80 } }],
};

export const startFakeUpstreams = (port = 0): FakeUpstreams => {
  const controls: FakeUpstreamControls = {
    settleBehavior: "ok",
    jobPostBehavior: "ok",
    verifyIsValid: true,
    availableCreditsUsd: 1000,
    latencyScale: 1,
    jobState: 1,
    jobIsTerminal: false,
    stopFailuresLeft: 0,
    jobStartedSecondsAgo: 60,
    idleHostsByMarket: { [TEST_MARKET_ADDRESS]: 2 },
    queueReadFails: false,
  };
  const ledger: FakeUpstreamLedger = {
    callsByRoute: new Map(),
    broadcastTransfers: [],
    postedJobsByIdempotencyKey: new Map(),
    postedJobsWithoutKey: [],
  };
  let failedJobPostOnce = false;
  let expiredKeyOnce = false;
  const pendingTxOutcome = new Map<string, "confirm" | "fail" | "pending">();
  const postedMarketByJob = new Map<string, string>();

  const countCall = (routeName: string): Promise<void> => {
    ledger.callsByRoute.set(routeName, (ledger.callsByRoute.get(routeName) ?? 0) + 1);
    return pauseFor((MEASURED_LATENCY_MS[routeName] ?? 0) * controls.latencyScale);
  };

  const respondToSettle = async (): Promise<Response> => {
    await countCall("POST facilitator/settle");
    const transaction = createBase58Id(64);
    switch (controls.settleBehavior) {
      case "ok":
        ledger.broadcastTransfers.push(transaction);
        return Response.json({ success: true, transaction, network: "solana", payer: "AgentPayer1111111111111111111111111111111111" });
      case "reject":
        return Response.json({ success: false, errorReason: "insufficient_funds", transaction: "", network: "solana" });
      case "http-502-after-broadcast":
        ledger.broadcastTransfers.push(transaction);
        return new Response("upstream confirmation timeout", { status: 502 });
      case "network-error-after-broadcast":
        ledger.broadcastTransfers.push(transaction);
        return new Response(
          new ReadableStream({ start: (streamController) => streamController.error(new Error("connection reset")) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      case "hang":
        ledger.broadcastTransfers.push(transaction);
        await pauseFor(HANG_FOREVER_MS);
        return new Response("late", { status: 504 });
      case "bad-signature":
        ledger.broadcastTransfers.push(transaction);
        return Response.json({ success: true, transaction: "", network: "solana" });
      case "pending-then-confirm":
        ledger.broadcastTransfers.push(transaction);
        pendingTxOutcome.set(transaction, "confirm");
        return Response.json({
          success: false,
          errorReason: "settlement_pending",
          transaction,
          network: "solana",
          payer: "AgentPayer1111111111111111111111111111111111",
        });
      case "pending-then-fail":
        pendingTxOutcome.set(transaction, "fail");
        return Response.json({
          success: false,
          errorReason: "settlement_pending",
          transaction,
          network: "solana",
          payer: "AgentPayer1111111111111111111111111111111111",
        });
      case "pending-forever":
        ledger.broadcastTransfers.push(transaction);
        pendingTxOutcome.set(transaction, "pending");
        return Response.json({
          success: false,
          errorReason: "settlement_pending",
          transaction,
          network: "solana",
          payer: "AgentPayer1111111111111111111111111111111111",
        });
    }
  };

  const respondToJobPost = async (request: Request): Promise<Response> => {
    await countCall("POST client-manager/jobs/list");
    if (controls.jobPostBehavior === "hang") {
      await pauseFor(HANG_FOREVER_MS);
    }
    if (controls.jobPostBehavior === "payload-mismatch") {
      return Response.json({ statusCode: 409, code: "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH" }, { status: 409 });
    }
    if (controls.jobPostBehavior === "expired-key-once" && !expiredKeyOnce) {
      expiredKeyOnce = true;
      return Response.json({ statusCode: 409, code: "IDEMPOTENCY_KEY_EXPIRED" }, { status: 409 });
    }
    const { timeout, market } = (await request.json()) as { timeout?: unknown; market?: unknown };
    if (typeof timeout !== "number" || timeout < CREDIT_JOB_MIN_TIMEOUT_SECONDS) {
      return Response.json({ statusCode: 400, message: "Credit-paid jobs must run at least 3600 seconds" }, { status: 400 });
    }
    const idempotencyKey = request.headers.get("idempotency-key");
    const existingJob = idempotencyKey ? ledger.postedJobsByIdempotencyKey.get(idempotencyKey) : undefined;
    const jobAddress = existingJob ?? createBase58Id(32);
    if (!existingJob) {
      if (idempotencyKey) {
        ledger.postedJobsByIdempotencyKey.set(idempotencyKey, jobAddress);
      } else {
        ledger.postedJobsWithoutKey.push(jobAddress);
      }
      if (typeof market === "string" && market !== "") {
        postedMarketByJob.set(jobAddress, market);
      }
    }
    if (controls.jobPostBehavior === "http-503-always") {
      return new Response("gateway timeout after posting", { status: 503 });
    }
    if (controls.jobPostBehavior === "http-503-once" && !failedJobPostOnce) {
      failedJobPostOnce = true;
      return new Response("gateway timeout after posting", { status: 503 });
    }
    return Response.json({
      tx: createBase58Id(64),
      job: jobAddress,
      run: createBase58Id(32),
      credits: { costUSD: 0.01, creditsUsed: 0.01, reservationId: "fake-reservation", project: "fake" },
    });
  };

  const respondToRpc = async (request: Request): Promise<Response> => {
    const rpcRequest = (await request.json()) as { id: unknown; method?: string; params?: unknown[] };
    if (rpcRequest.method === "getSignatureStatuses") {
      await countCall("POST rpc/getSignatureStatuses");
      const signatures = Array.isArray(rpcRequest.params?.[0]) ? (rpcRequest.params[0] as string[]) : [];
      const txSig = signatures[0] ?? "";
      const outcome = pendingTxOutcome.get(txSig);
      const value =
        outcome === "confirm"
          ? [{ confirmationStatus: "finalized", err: null }]
          : outcome === "fail"
            ? [{ confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] } }]
            : [null];
      return Response.json({ jsonrpc: "2.0", id: rpcRequest.id, result: { value } });
    }
    await countCall("POST rpc/getProgramAccounts");
    if (controls.queueReadFails) {
      return new Response("rpc unavailable", { status: 503 });
    }
    const marketAccounts = marketQueuesSlice.result.map((account) => {
      const idleHostCount = controls.idleHostsByMarket[account.pubkey];
      return idleHostCount === undefined ? account : { ...account, account: { ...account.account, data: [encodeIdleHostQueue(idleHostCount), "base64"] } };
    });
    return Response.json({ jsonrpc: "2.0", id: rpcRequest.id, result: marketAccounts });
  };

  const routeRequest = async (request: Request): Promise<Response> => {
    const requestUrl = new URL(request.url);
    const [, upstreamHost = "", ...pathSegments] = requestUrl.pathname.split("/");
    const upstreamPath = `/${pathSegments.join("/")}`;
    const method = request.method;
    if (upstreamHost === "__control") {
      if (method === "POST") {
        Object.assign(controls, await request.json());
      }
      return Response.json({
        controls,
        calls: Object.fromEntries(ledger.callsByRoute),
        broadcastTransfers: ledger.broadcastTransfers.length,
        postedJobsByIdempotencyKey: Object.fromEntries(ledger.postedJobsByIdempotencyKey),
        postedJobsWithoutKey: ledger.postedJobsWithoutKey.length,
      });
    }
    if (upstreamHost === UPSTREAM_HOSTS.facilitator) {
      if (method === "GET" && upstreamPath === "/supported") {
        await countCall("GET facilitator/supported");
        return Response.json(facilitatorSupported);
      }
      if (method === "POST" && upstreamPath === "/verify") {
        await countCall("POST facilitator/verify");
        return Response.json(
          controls.verifyIsValid
            ? { isValid: true, payer: "AgentPayer1111111111111111111111111111111111" }
            : { isValid: false, invalidReason: "invalid_exact_svm_payload_transaction_amount_mismatch" },
        );
      }
      if (method === "POST" && upstreamPath === "/settle") {
        return respondToSettle();
      }
    }
    if (upstreamHost === UPSTREAM_HOSTS.hostManager && upstreamPath.startsWith("/markets")) {
      await countCall("GET host-manager/markets");
      return Response.json(nosanaMarkets);
    }
    if (upstreamHost === UPSTREAM_HOSTS.solanaRpc || upstreamHost === UPSTREAM_HOSTS.solanaRpcKit) {
      return respondToRpc(request);
    }
    if (upstreamHost === UPSTREAM_HOSTS.clientManager) {
      if (method === "GET" && upstreamPath === "/credits/balance") {
        await countCall("GET client-manager/credits/balance");
        return Response.json({ assignedCredits: controls.availableCreditsUsd, reservedCredits: 0, settledCredits: 0 });
      }
      if (method === "POST" && upstreamPath === "/jobs/list") {
        return respondToJobPost(request);
      }
      const jobActionMatch = upstreamPath.match(/^\/jobs\/([^/]+)\/(extend|stop)$/);
      if (method === "POST" && jobActionMatch) {
        await countCall(`POST client-manager/jobs/${jobActionMatch[2]}`);
        if (jobActionMatch[2] === "stop" && controls.stopFailuresLeft > 0) {
          controls.stopFailuresLeft -= 1;
          return new Response("upstream unavailable", { status: 503 });
        }
        return Response.json({
          tx: controls.jobIsTerminal ? null : createBase58Id(64),
          job: jobActionMatch[1],
          ...(controls.jobIsTerminal ? { outcome: "already_terminal" } : { credits: { costUSD: 0.01, creditsUsed: 0.01, reservationId: "fake" } }),
        });
      }
    }
    if (upstreamHost === UPSTREAM_HOSTS.indexer && upstreamPath.startsWith("/jobs/")) {
      await countCall("GET indexer/jobs");
      const jobAddress = upstreamPath.slice("/jobs/".length);
      const firstMarket = nosanaMarkets[0] as { address: string };
      return Response.json({
        address: jobAddress,
        state: controls.jobState,
        timeStart: controls.jobState === 0 ? 0 : Math.floor(Date.now() / 1000) - controls.jobStartedSecondsAgo,
        timeout: 3600,
        market: postedMarketByJob.get(jobAddress) ?? TEST_MARKET_ADDRESS ?? firstMarket.address,
        jobDefinition: SIGN_OFF_JOB_DEFINITION,
        ipfsResult: controls.jobState >= 2 ? SIGN_OFF_RESULT_CID : EMPTY_RESULT_CID,
      });
    }
    if (upstreamHost === UPSTREAM_HOSTS.pinata && upstreamPath === "/pinning/pinJSONToIPFS") {
      await countCall("POST pinata/pin");
      return Response.json({ IpfsHash: "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG" });
    }
    return new Response(`fake upstream has no route for ${method} ${upstreamHost}${upstreamPath}`, { status: 404 });
  };

  const server = Bun.serve({
    port,
    idleTimeout: 0,
    fetch: routeRequest,
    error: () => new Response(null, { status: 599 }),
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    controls,
    ledger,
    stop: () => server.stop(true),
  };
};

if (import.meta.main) {
  const fakeUpstreams = startFakeUpstreams(Number(process.env.FAKE_UPSTREAMS_PORT ?? 0));
  console.log(`[fakeUpstreams] listening on ${fakeUpstreams.url}`);
}
