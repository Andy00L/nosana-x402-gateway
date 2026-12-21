import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { verify as verifyWithHono } from "hono/jwt";
import {
  type TestGateway,
  ADMIN_TOKEN,
  SIGN_OFF_JOB_DEFINITION,
  TEST_JWT_SECRET,
  canonicalPaymentKey,
  createPaymentHeader,
  startTestGateway,
} from "./harness.ts";
import { type FakeUpstreamControls, type SettleBehavior, TEST_MARKET_ADDRESS } from "../dev/fakeUpstreams.ts";

let running: TestGateway | null = null;
const start = async (...options: Parameters<typeof startTestGateway>) => {
  running = await startTestGateway(...options);
  return running;
};
afterEach(async () => {
  await running?.stop();
  running = null;
});

const readJson = async (response: Response) => (await response.json()) as Record<string, unknown>;
const callsTo = (harness: TestGateway, route: string) => harness.fakeUpstreams.ledger.callsByRoute.get(route) ?? 0;
const jobsPosted = (harness: TestGateway) =>
  harness.fakeUpstreams.ledger.postedJobsByIdempotencyKey.size + harness.fakeUpstreams.ledger.postedJobsWithoutKey.length;

test("a quote answers 402 with the PAYMENT-REQUIRED header the x402 client needs (commit b430bdf regression)", async () => {
  const harness = await start();
  const response = await harness.postRent();
  expect(response.status).toBe(402);
  const body = await readJson(response);
  const headerBody = JSON.parse(Buffer.from(response.headers.get("PAYMENT-REQUIRED") ?? "", "base64").toString("utf8"));
  const { hint, availability, ...protocolBody } = body;
  expect(headerBody).toEqual(protocolBody);
  expect(hint).toBeDefined();
  expect(availability).toMatchObject({ status: expect.any(String) });
  expect(jobsPosted(harness)).toBe(0);
});

test("the operator markup sets both the GET /markets price and the amount the 402 quote asks for", async () => {
  const cases = [
    { operatorMarkupPercent: "0", usdPerHour: 0.0436, amountAtomic: "43600" },
    { operatorMarkupPercent: "10", usdPerHour: 0.04796, amountAtomic: "47960" },
  ];
  for (const markupCase of cases) {
    const harness = await start({ operatorMarkupPercent: markupCase.operatorMarkupPercent });
    const marketsBody = await readJson(await fetch(`${harness.gatewayUrl}/markets`));
    const markets = marketsBody.markets as { slug: string; usd_per_hour: number; nosana_usd_per_hour: number }[];
    expect(marketsBody.operator_markup_percent).toBe(Number(markupCase.operatorMarkupPercent));
    expect(markets.find((market) => market.slug === "nvidia-3060")).toMatchObject({
      usd_per_hour: markupCase.usdPerHour,
      nosana_usd_per_hour: 0.0436,
    });
    const quoteBody = await readJson(await harness.postRent());
    expect((quoteBody.accepts as { amount: string }[])[0]?.amount).toBe(markupCase.amountAtomic);
    await harness.stop();
    running = null;
  }
});

test("a paid rent settles once, posts one job under an idempotency key and returns a hono-compatible session", async () => {
  const harness = await start();
  const paymentHeader = createPaymentHeader();
  const response = await harness.postRent(paymentHeader);
  const body = await readJson(response);
  expect(response.status).toBe(200);
  const deploymentId = String(body.deployment_id);
  const key = canonicalPaymentKey(paymentHeader);
  expect(harness.fakeUpstreams.ledger.postedJobsByIdempotencyKey.get(`nosana-x402:${key}:0`)).toBe(deploymentId);
  expect(harness.readLedgerRow(key)?.status).toBe("provisioned");
  const claims = await verifyWithHono(String(body.session), TEST_JWT_SECRET, "HS256");
  expect(claims.deployment_id).toBe(deploymentId);
  const status = await fetch(`${harness.gatewayUrl}/rent/${deploymentId}`, {
    headers: { authorization: `Bearer ${body.session}` },
  });
  expect(status.status).toBe(200);
});

const MONEY_MAY_HAVE_MOVED: SettleBehavior[] = ["http-502-after-broadcast", "network-error-after-broadcast", "bad-signature"];

test.each(MONEY_MAY_HAVE_MOVED)("settle answer %s keeps the payment owed, never rejected, and posts no job", async (settleBehavior) => {
  const harness = await start();
  harness.fakeUpstreams.controls.settleBehavior = settleBehavior;
  const paymentHeader = createPaymentHeader();
  const response = await harness.postRent(paymentHeader);
  expect(response.status).toBe(502);
  const record = harness.readLedgerRow(canonicalPaymentKey(paymentHeader));
  expect(record?.status).toBe("settle_unknown");
  expect(jobsPosted(harness)).toBe(0);
  const retry = await harness.postRent(paymentHeader);
  expect(retry.status).toBe(409);
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
});

test("an explicit settle rejection records no debt and posts no job", async () => {
  const harness = await start();
  harness.fakeUpstreams.controls.settleBehavior = "reject";
  const paymentHeader = createPaymentHeader();
  expect((await harness.postRent(paymentHeader)).status).toBe(402);
  expect(harness.readLedgerRow(canonicalPaymentKey(paymentHeader))?.status).toBe("settle_rejected");
  expect(harness.fakeUpstreams.ledger.broadcastTransfers).toHaveLength(0);
  expect(jobsPosted(harness)).toBe(0);
});

test("settlement_pending resolves automatically via Solana RPC getSignatureStatuses (confirmed, failed, pending)", async () => {
  const harness = await start();
  // Confirmed on-chain: resolves in same request to 200 OK
  harness.fakeUpstreams.controls.settleBehavior = "pending-then-confirm";
  const confirmHeader = createPaymentHeader();
  const confirmRes = await harness.postRent(confirmHeader);
  expect(confirmRes.status).toBe(200);
  expect(harness.readLedgerRow(canonicalPaymentKey(confirmHeader))?.status).toBe("provisioned");
  expect(callsTo(harness, "POST rpc/getSignatureStatuses")).toBeGreaterThanOrEqual(1);

  // Failed on-chain: advances to settle_rejected (402), zero refund owed
  harness.fakeUpstreams.controls.settleBehavior = "pending-then-fail";
  const failHeader = createPaymentHeader();
  const failRes = await harness.postRent(failHeader);
  expect(failRes.status).toBe(402);
  expect(harness.readLedgerRow(canonicalPaymentKey(failHeader))?.status).toBe("settle_rejected");

  // Still pending past fast-poll: stays settlement_pending (502, owed in admin refunds)
  harness.fakeUpstreams.controls.settleBehavior = "pending-forever";
  const pendingHeader = createPaymentHeader();
  const pendingRes = await harness.postRent(pendingHeader);
  expect(pendingRes.status).toBe(502);
  expect(harness.readLedgerRow(canonicalPaymentKey(pendingHeader))?.status).toBe("settlement_pending");
  const refunds = await readJson(await fetch(`${harness.gatewayUrl}/admin/refunds`, { headers: { "x-admin-token": ADMIN_TOKEN } }));
  expect((refunds.refunds as { status: string }[]).some((entry) => entry.status === "settlement_pending")).toBe(true);
});

test("sending the same paid request again returns the same deployment with endpoints and no second settle", async () => {
  const harness = await start();
  const paymentHeader = createPaymentHeader();
  const first = await readJson(await harness.postRent(paymentHeader));
  const replay = await harness.postRent(paymentHeader);
  const replayBody = await readJson(replay);
  expect(replay.status).toBe(200);
  expect(replayBody.deployment_id).toBe(first.deployment_id);
  expect(replayBody.status).toBe("replayed");
  expect(replayBody.endpoints).toEqual(first.endpoints);
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
  expect(jobsPosted(harness)).toBe(1);
});

test("CE-3: paid receipt recovery succeeds on replay even when 0 idle GPUs remain or RPC fails", async () => {
  const harness = await start();
  const paymentHeader = createPaymentHeader();
  const first = await readJson(await harness.postRent(paymentHeader));
  // Simulate agent's own job taking the last idle GPU AND queue RPC failing
  harness.fakeUpstreams.controls.idleHostsByMarket = { [TEST_MARKET_ADDRESS]: 0 };
  harness.fakeUpstreams.controls.queueReadFails = true;
  const replay = await harness.postRent(paymentHeader);
  const replayBody = await readJson(replay);
  expect(replay.status).toBe(200);
  expect(replayBody.status).toBe("replayed");
  expect(replayBody.deployment_id).toBe(first.deployment_id);
});

test("CE-4: replaying a payment header with a different duration, market, or job definition is refused with 409", async () => {
  const harness = await start();
  const paymentHeader = createPaymentHeader();
  expect((await harness.postRent(paymentHeader)).status).toBe(200);
  const diffDuration = await harness.postRent(paymentHeader, {
    market: "nvidia-3060",
    duration_minutes: 120,
    job_definition: SIGN_OFF_JOB_DEFINITION,
  });
  expect(diffDuration.status).toBe(409);
  const diffJob = await harness.postRent(paymentHeader, {
    market: "nvidia-3060",
    duration_minutes: 60,
    job_definition: {
      version: "0.1",
      type: "container",
      ops: [{ type: "container/run", id: "other", args: { image: "ubuntu" } }],
    },
  });
  expect(diffJob.status).toBe(409);
});

test("CE-6: whitespace and key-order variants wrapping the same Solana tx share one payment key and create no fake refund", async () => {
  const harness = await start();
  const rawTx = Buffer.from("identical-solana-transaction-bytes-for-ce6-test-0001");
  const txB64 = rawTx.toString("base64");
  const headerA = Buffer.from(JSON.stringify({ x402Version: 2, scheme: "exact", payload: { transaction: txB64 } })).toString("base64");
  const headerB = Buffer.from(`  {"payload":{"transaction":" ${txB64}\\n"},"scheme":"exact","x402Version":2}  `).toString("base64");
  const first = await readJson(await harness.postRent(headerA));
  const second = await harness.postRent(headerB);
  const secondBody = await readJson(second);
  expect(second.status).toBe(200);
  expect(secondBody.status).toBe("replayed");
  expect(secondBody.deployment_id).toBe(first.deployment_id);
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
  const refunds = await readJson(await fetch(`${harness.gatewayUrl}/admin/refunds`, { headers: { "x-admin-token": ADMIN_TOKEN } }));
  expect(refunds.refunds).toHaveLength(0);
});

test("CE-5: five concurrent distinct rentals with $0.05 credits settle at most one and refuse the rest with 503", async () => {
  const harness = await start();
  harness.fakeUpstreams.controls.latencyScale = 0.02;
  harness.fakeUpstreams.controls.availableCreditsUsd = 0.05;
  const responses = await Promise.all(Array.from({ length: 5 }, () => harness.postRent(createPaymentHeader())));
  const statuses = responses.map((res) => res.status).sort();
  expect(statuses.filter((code) => code === 200)).toHaveLength(1);
  expect(statuses.filter((code) => code === 503)).toHaveLength(4);
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
  expect(jobsPosted(harness)).toBe(1);
});

test("eight concurrent copies of one payment settle once, post one job and all get its receipt (audit C1)", async () => {
  const harness = await start();
  harness.fakeUpstreams.controls.latencyScale = 0.02;
  const paymentHeader = createPaymentHeader();
  const responses = await Promise.all(Array.from({ length: 8 }, () => harness.postRent(paymentHeader)));
  const receipts = await Promise.all(responses.map(readJson));
  expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
  expect(new Set(receipts.map((receipt) => receipt.deployment_id)).size).toBe(1);
  expect(callsTo(harness, "POST facilitator/verify")).toBe(1);
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
  expect(jobsPosted(harness)).toBe(1);
});

test("repeat paid rentals with the same job definition reuse the content-addressed IPFS pin cache", async () => {
  const harness = await start();
  expect((await harness.postRent(createPaymentHeader())).status).toBe(200);
  expect((await harness.postRent(createPaymentHeader())).status).toBe(200);
  expect(callsTo(harness, "POST pinata/pin")).toBe(1);
});

test("a job post that fails after landing is retried under the same key and yields one job", async () => {
  const harness = await start();
  harness.fakeUpstreams.controls.jobPostBehavior = "http-503-once";
  const response = await harness.postRent(createPaymentHeader());
  expect(response.status).toBe(200);
  expect(callsTo(harness, "POST client-manager/jobs/list")).toBe(2);
  expect(jobsPosted(harness)).toBe(1);
});

test("CE-8: IDEMPOTENCY_KEY_EXPIRED bumps epoch to :1 and persists idempotency_epoch in SQLite", async () => {
  const harness = await start();
  harness.fakeUpstreams.controls.jobPostBehavior = "expired-key-once";
  const paymentHeader = createPaymentHeader();
  const response = await harness.postRent(paymentHeader);
  expect(response.status).toBe(200);
  const key = canonicalPaymentKey(paymentHeader);
  expect(harness.fakeUpstreams.ledger.postedJobsByIdempotencyKey.has(`nosana-x402:${key}:1`)).toBe(true);
  expect(harness.readLedgerRow(key)?.idempotency_epoch).toBe(1);
});

test("CE-2: replaying an extend payment with each returned JWT never inflates timeout_minutes or exp", async () => {
  const harness = await start();
  const rent = await readJson(await harness.postRent(createPaymentHeader()));
  const extPayment = createPaymentHeader();
  let currentSession = String(rent.session);
  const ext1 = await readJson(await harness.postExtend(String(rent.deployment_id), currentSession, extPayment, 5));
  expect(ext1.timeout_minutes).toBe(65);
  const claims1 = await verifyWithHono(String(ext1.session), TEST_JWT_SECRET, "HS256");
  currentSession = String(ext1.session);

  for (let replayIdx = 0; replayIdx < 4; replayIdx += 1) {
    const replay = await readJson(await harness.postExtend(String(rent.deployment_id), currentSession, extPayment, 5));
    expect(replay.status).toBe("replayed");
    expect(replay.timeout_minutes).toBe(65);
    const claimsN = await verifyWithHono(String(replay.session), TEST_JWT_SECRET, "HS256");
    expect(claimsN.exp).toBe(claims1.exp);
    currentSession = String(replay.session);
  }
  expect(callsTo(harness, "POST facilitator/settle")).toBe(2);
});

test("an agent cannot pay to extend a job that has already ended", async () => {
  const harness = await start();
  const rent = await readJson(await harness.postRent(createPaymentHeader()));
  harness.fakeUpstreams.controls.jobState = 2;
  const extend = await harness.postExtend(String(rent.deployment_id), String(rent.session), createPaymentHeader());
  expect(extend.status).toBe(409);
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
});

test("a job that ends between quote and extend leaves the extension payment owed, not delivered", async () => {
  const harness = await start();
  const rent = await readJson(await harness.postRent(createPaymentHeader()));
  harness.fakeUpstreams.controls.jobIsTerminal = true;
  const paymentHeader = createPaymentHeader();
  const extend = await harness.postExtend(String(rent.deployment_id), String(rent.session), paymentHeader);
  expect(extend.status).toBe(502);
  expect(harness.readLedgerRow(canonicalPaymentKey(paymentHeader))?.status).toBe("provision_failed");
});

test("a paid extend replay cannot be reused on another deployment", async () => {
  const harness = await start();
  const rent = await readJson(await harness.postRent(createPaymentHeader()));
  const paymentHeader = createPaymentHeader();
  const extend = await readJson(await harness.postExtend(String(rent.deployment_id), String(rent.session), paymentHeader));
  expect(extend.timeout_minutes).toBe(65);
  const otherRent = await readJson(await harness.postRent(createPaymentHeader()));
  const misuse = await harness.postExtend(String(otherRent.deployment_id), String(otherRent.session), paymentHeader);
  expect(misuse.status).toBe(409);
});

test("a rental's result is offered only once its node has posted one", async () => {
  const harness = await start();
  const rent = await readJson(await harness.postRent(createPaymentHeader()));
  const readRental = async () =>
    readJson(await fetch(`${harness.gatewayUrl}/rent/${String(rent.deployment_id)}`, { headers: { authorization: `Bearer ${String(rent.session)}` } }));
  expect((await readRental()).result).toBeNull();
  harness.fakeUpstreams.controls.jobState = 2;
  expect((await readRental()).result).toEqual({
    ipfs_cid: "QmakwWZGymDcKxxfUnZTJgNvVsHmYC2kSvV2mxJYJrKEng",
    url: "https://nosana.mypinata.cloud/ipfs/QmakwWZGymDcKxxfUnZTJgNvVsHmYC2kSvV2mxJYJrKEng",
    fetch_note: expect.stringContaining("User-Agent"),
  });
});

test("CE-10c: a stop retries on 503 under one key and marks job_closed_at in SQLite", async () => {
  const harness = await start();
  const paymentHeader = createPaymentHeader();
  const rent = await readJson(await harness.postRent(paymentHeader));
  harness.fakeUpstreams.controls.stopFailuresLeft = 2;
  const stopped = await fetch(`${harness.gatewayUrl}/rent/${String(rent.deployment_id)}/stop`, {
    method: "POST",
    headers: { authorization: `Bearer ${String(rent.session)}` },
  });
  expect(stopped.status).toBe(200);
  expect((await readJson(stopped)).status).toBe("STOPPED");
  expect(callsTo(harness, "POST client-manager/jobs/stop")).toBe(3);
  expect(harness.readLedgerRow(canonicalPaymentKey(paymentHeader))?.job_closed_at).not.toBeNull();
});

test("garbage payment headers buy no exemption from the rate limit (audit A1)", async () => {
  const harness = await start();
  const statuses: number[] = [];
  for (let requestIndex = 0; requestIndex < 61; requestIndex += 1) {
    statuses.push((await harness.postRent(requestIndex % 2 === 0 ? "garbage" : undefined)).status);
  }
  expect(statuses.slice(0, 60).includes(429)).toBe(false);
  expect(statuses[60]).toBe(429);
});

test("CE-10a: TRUST_PROXY=1 keys rate limit on rightmost proxy-appended IP, ignoring spoofed leftmost IPs", async () => {
  const harness = await start({ trustProxy: true });
  const statuses: number[] = [];
  for (let requestIndex = 0; requestIndex < 61; requestIndex += 1) {
    statuses.push(
      (await harness.postRent(undefined, undefined, { "x-forwarded-for": `10.0.0.${requestIndex}, 203.0.113.55` })).status,
    );
  }
  expect(statuses.slice(0, 60).includes(429)).toBe(false);
  expect(statuses[60]).toBe(429);
});

test("a body over 128 KiB is refused with 413 before any handler reads it", async () => {
  const harness = await start();
  const response = await fetch(`${harness.gatewayUrl}/rent`, { method: "POST", body: "x".repeat(129 * 1024) });
  expect(response.status).toBe(413);
});

test.each([1, 5, 59])(
  "a %i-minute rental is refused before any money moves, because Nosana refuses credit jobs under an hour",
  async (durationMinutes) => {
    const harness = await start();
    const body = { market: "nvidia-3060", duration_minutes: durationMinutes, job_definition: SIGN_OFF_JOB_DEFINITION };
    expect((await harness.postRent(undefined, body)).status).toBe(400);
    expect((await harness.postRent(createPaymentHeader(), body)).status).toBe(400);
    expect(callsTo(harness, "POST facilitator/settle")).toBe(0);
    expect(jobsPosted(harness)).toBe(0);
  },
);

const UNAVAILABLE_MARKET_CASES: Array<{ situation: string; makeUnavailable: (controls: FakeUpstreamControls) => void; refusalStatus: number }> = [
  { situation: "has jobs queued and no idle host", makeUnavailable: (controls) => { controls.idleHostsByMarket = {}; }, refusalStatus: 409 },
  { situation: "has no host online", makeUnavailable: (controls) => { controls.idleHostsByMarket = { [TEST_MARKET_ADDRESS]: 0 }; }, refusalStatus: 409 },
  { situation: "cannot have its queue read", makeUnavailable: (controls) => { controls.queueReadFails = true; }, refusalStatus: 503 },
];

for (const { situation, makeUnavailable, refusalStatus } of UNAVAILABLE_MARKET_CASES) {
  test(`a market that ${situation} is refused before any money moves, unless the agent opts in to wait`, async () => {
    const harness = await start({ configureFakes: makeUnavailable });
    const refusedQuote = await harness.postRent();
    expect(refusedQuote.status).toBe(refusalStatus);
    expect(String((await readJson(refusedQuote)).error)).toContain('"require_available": false');
    expect((await harness.postRent(createPaymentHeader())).status).toBe(refusalStatus);
    expect(callsTo(harness, "POST facilitator/verify")).toBe(0);
    expect(callsTo(harness, "POST facilitator/settle")).toBe(0);
    const waitingBody = { market: "nvidia-3060", duration_minutes: 60, job_definition: SIGN_OFF_JOB_DEFINITION, require_available: false };
    expect((await harness.postRent(undefined, waitingBody)).status).toBe(402);
    expect((await harness.postRent(createPaymentHeader(), waitingBody)).status).toBe(200);
    expect(jobsPosted(harness)).toBe(1);
  });
}

test("an invalid payment or an uncovered rental moves no money and reserves nothing", async () => {
  const harness = await start();
  harness.fakeUpstreams.controls.verifyIsValid = false;
  const invalidHeader = createPaymentHeader();
  expect((await harness.postRent(invalidHeader)).status).toBe(402);
  expect(harness.readLedgerRow(canonicalPaymentKey(invalidHeader))).toBeNull();
  harness.fakeUpstreams.controls.verifyIsValid = true;
  harness.fakeUpstreams.controls.availableCreditsUsd = 0;
  const uncoveredHeader = createPaymentHeader();
  expect((await harness.postRent(uncoveredHeader)).status).toBe(503);
  expect(harness.readLedgerRow(canonicalPaymentKey(uncoveredHeader))).toBeNull();
  expect(callsTo(harness, "POST facilitator/settle")).toBe(0);
});

test("after a crash between settle and job post, the sweep posts the job once under the same key", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const harness = await start({
    ledgerSweepIntervalMs: 50,
    seedDatabase: (db) => {
      db.exec(`CREATE TABLE settlements (
        payment_key TEXT PRIMARY KEY, status TEXT NOT NULL, tx_signature TEXT UNIQUE, payer TEXT,
        market_slug TEXT NOT NULL, duration_minutes INTEGER NOT NULL, amount_atomic TEXT NOT NULL,
        deployment_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        refund_tx_signature TEXT, kind TEXT NOT NULL DEFAULT 'rent', market_address TEXT,
        ipfs_hash TEXT, job_closed_at INTEGER, request_hash TEXT, nosana_cost_atomic TEXT,
        idempotency_epoch INTEGER NOT NULL DEFAULT 0)`);
      const oldTs = nowSec - 400;
      db.exec(`INSERT INTO settlements VALUES
        ('crashed-before-post', 'settled', 'tx-crashed-before', 'payer', 'nvidia-3060', 60, '47960', NULL, ${oldTs}, ${oldTs}, NULL, 'rent', '${TEST_MARKET_ADDRESS}', 'QmJob', NULL, 'req1', '44000', 0)`);
    },
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (harness.readLedgerRow("crashed-before-post")?.status === "provisioned") break;
    await Bun.sleep(25);
  }
  expect(harness.readLedgerRow("crashed-before-post")?.status).toBe("provisioned");
  expect(jobsPosted(harness)).toBe(1);
});

test("the admin ledger balances: usdc_in equals spent plus float plus refunded", async () => {
  const harness = await start();
  await harness.postRent(createPaymentHeader());
  harness.fakeUpstreams.controls.settleBehavior = "http-502-after-broadcast";
  await harness.postRent(createPaymentHeader());
  const ledgerView = await readJson(await fetch(`${harness.gatewayUrl}/admin/ledger`, { headers: { "x-admin-token": ADMIN_TOKEN } }));
  const reconciliation = ledgerView.reconciliation as Record<string, string>;
  expect(BigInt(reconciliation.usdc_in_atomic ?? "")).toBe(
    BigInt(reconciliation.credits_spent_atomic ?? "") +
      BigInt(reconciliation.custodial_float_atomic ?? "") +
      BigInt(reconciliation.refunded_atomic ?? ""),
  );
  const refunds = await readJson(await fetch(`${harness.gatewayUrl}/admin/refunds`, { headers: { "x-admin-token": ADMIN_TOKEN } }));
  expect(refunds.refunds).toHaveLength(1);
  expect((await fetch(`${harness.gatewayUrl}/admin/ledger`, { headers: { "x-admin-token": "wrong" } })).status).toBe(401);
});

test("a job still running an hour past its timeout is stopped once by the expiry sweep and never polled again", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const harness = await start({
    expirySweepIntervalMs: 50,
    configureFakes: (controls) => {
      controls.jobState = 1;
      controls.jobStartedSecondsAgo = 3 * 3600;
    },
    seedDatabase: (db) => {
      db.exec(`CREATE TABLE settlements (
        payment_key TEXT PRIMARY KEY, status TEXT NOT NULL, tx_signature TEXT UNIQUE, payer TEXT,
        market_slug TEXT NOT NULL, duration_minutes INTEGER NOT NULL, amount_atomic TEXT NOT NULL,
        deployment_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        refund_tx_signature TEXT, kind TEXT NOT NULL DEFAULT 'rent', market_address TEXT,
        ipfs_hash TEXT, job_closed_at INTEGER, request_hash TEXT, nosana_cost_atomic TEXT,
        idempotency_epoch INTEGER NOT NULL DEFAULT 0)`);
      const oldTs = nowSec - 3 * 3600;
      db.exec(`INSERT INTO settlements VALUES
        ('overrun-job', 'provisioned', 'tx-overrun', 'payer', 'nvidia-3060', 60, '47960', 'DepOverrun111', ${oldTs}, ${oldTs}, NULL, 'rent', '${TEST_MARKET_ADDRESS}', 'QmJob', NULL, 'req-ov', '44000', 0)`);
    },
  });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (harness.readLedgerRow("overrun-job")?.job_closed_at !== null) break;
    await Bun.sleep(25);
  }
  expect(harness.readLedgerRow("overrun-job")?.job_closed_at).not.toBeNull();
  expect(callsTo(harness, "POST client-manager/jobs/stop")).toBe(1);
  await Bun.sleep(150);
  expect(callsTo(harness, "GET indexer/jobs")).toBe(1);
});

test("CE-9: SIGTERM finishes an in-flight paid request before closing SQLite", async () => {
  const harness = await start();
  harness.fakeUpstreams.controls.latencyScale = 0.05;
  const paymentHeader = createPaymentHeader();
  const rentPromise = harness.postRent(paymentHeader);
  await Bun.sleep(30);
  harness.proc.kill("SIGTERM");
  const rentResponse = await rentPromise;
  expect(rentResponse.status).toBe(200);
  const exitCode = await harness.proc.exited;
  expect(exitCode).toBe(0);
  const db = new Database(harness.dbPath, { readonly: true });
  const row = db
    .query<{ status: string }, [string]>("SELECT status FROM settlements WHERE payment_key = ?1")
    .get(canonicalPaymentKey(paymentHeader));
  db.close();
  expect(row?.status).toBe("provisioned");
});

test("client disconnect mid-settle finishes checkout cleanly and retry recovers the receipt without hanging", async () => {
  const harness = await start();
  harness.fakeUpstreams.controls.latencyScale = 0.08;
  const paymentHeader = createPaymentHeader();
  const controller = new AbortController();
  const aborted = fetch(`${harness.gatewayUrl}/rent`, {
    method: "POST",
    headers: { "content-type": "application/json", "PAYMENT-SIGNATURE": paymentHeader },
    body: JSON.stringify({ market: "nvidia-3060", duration_minutes: 60, job_definition: SIGN_OFF_JOB_DEFINITION }),
    signal: controller.signal,
  }).catch(() => null);
  await Bun.sleep(40);
  controller.abort();
  await aborted;

  const retry = await harness.postRent(paymentHeader);
  const retryBody = await readJson(retry);
  expect(retry.status).toBe(200);
  expect(typeof retryBody.deployment_id).toBe("string");
  expect(harness.readLedgerRow(canonicalPaymentKey(paymentHeader))?.status).toBe("provisioned");
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
  expect(jobsPosted(harness)).toBe(1);
});
