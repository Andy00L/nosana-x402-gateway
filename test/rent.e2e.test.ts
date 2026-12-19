import { afterEach, expect, test } from "bun:test";
import { type TestGateway, ADMIN_TOKEN, SIGN_OFF_JOB_DEFINITION, createPaymentHeader, startTestGateway } from "./harness.ts";
import { fulfillSettledPayment, hashPaymentHeader, resumeSettledPayments } from "../src/payment/checkout.ts";
import { createNosanaApi } from "../src/nosana/api.ts";
import { stopExpiredJobs } from "../src/nosana/expiredJobs.ts";
import { OWED_STATUSES } from "../src/payment/ledger.ts";
import { verifySession } from "../src/payment/session.ts";
import { type FakeUpstreamControls, type SettleBehavior, TEST_MARKET_ADDRESS } from "../dev/fakeUpstreams.ts";

let running: TestGateway | null = null;
const start = (...options: Parameters<typeof startTestGateway>) => {
  running = startTestGateway(...options);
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
  const harness = start();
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
    { operatorMarkupBasisPoints: 0, usdPerHour: 0.0436, amountAtomic: "43600" },
    { operatorMarkupBasisPoints: 1000, usdPerHour: 0.04796, amountAtomic: "47960" },
  ];
  for (const markupCase of cases) {
    const harness = start({ operatorMarkupBasisPoints: markupCase.operatorMarkupBasisPoints });
    const marketsBody = await readJson(await fetch(`${harness.gatewayUrl}/markets`));
    const markets = marketsBody.markets as { slug: string; usd_per_hour: number; nosana_usd_per_hour: number }[];
    expect(marketsBody.operator_markup_percent).toBe(markupCase.operatorMarkupBasisPoints / 100);
    expect(markets.find((market) => market.slug === "nvidia-3060")).toMatchObject({ usd_per_hour: markupCase.usdPerHour, nosana_usd_per_hour: 0.0436 });
    const quoteBody = await readJson(await harness.postRent());
    expect((quoteBody.accepts as { amount: string }[])[0]?.amount).toBe(markupCase.amountAtomic);
    await harness.stop();
    running = null;
  }
});

test("a paid rent settles once, posts one job under an idempotency key and returns a working session", async () => {
  const harness = start();
  const paymentHeader = createPaymentHeader();
  const response = await harness.postRent(paymentHeader);
  const body = await readJson(response);
  expect(response.status).toBe(200);
  const deploymentId = String(body.deployment_id);
  expect(harness.fakeUpstreams.ledger.postedJobsByIdempotencyKey.get(`nosana-x402:${hashPaymentHeader(paymentHeader)}:0`)).toBe(deploymentId);
  expect(harness.gateway.ledger.find(hashPaymentHeader(paymentHeader))?.status).toBe("provisioned");
  expect(verifySession(`Bearer ${body.session}`, deploymentId, harness.config.jwtSecret).ok).toBe(true);
  const status = await fetch(`${harness.gatewayUrl}/rent/${deploymentId}`, { headers: { authorization: `Bearer ${body.session}` } });
  expect(status.status).toBe(200);
});

const MONEY_MAY_HAVE_MOVED: SettleBehavior[] = ["http-502-after-broadcast", "network-error-after-broadcast", "bad-signature"];

test.each(MONEY_MAY_HAVE_MOVED)("settle answer %s keeps the payment owed, never rejected, and posts no job", async (settleBehavior) => {
  const harness = start();
  harness.fakeUpstreams.controls.settleBehavior = settleBehavior;
  const paymentHeader = createPaymentHeader();
  const response = await harness.postRent(paymentHeader);
  expect(response.status).toBe(502);
  const record = harness.gateway.ledger.find(hashPaymentHeader(paymentHeader));
  expect(record?.status).toBe("settle_unknown");
  expect(OWED_STATUSES).toContain(record?.status ?? "reserved");
  expect(jobsPosted(harness)).toBe(0);
  const retry = await harness.postRent(paymentHeader);
  expect(retry.status).toBe(409);
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
});

test("an explicit settle rejection records no debt and posts no job", async () => {
  const harness = start();
  harness.fakeUpstreams.controls.settleBehavior = "reject";
  const paymentHeader = createPaymentHeader();
  expect((await harness.postRent(paymentHeader)).status).toBe(402);
  expect(harness.gateway.ledger.find(hashPaymentHeader(paymentHeader))?.status).toBe("settle_rejected");
  expect(harness.fakeUpstreams.ledger.broadcastTransfers).toHaveLength(0);
  expect(jobsPosted(harness)).toBe(0);
});

test("sending the same paid request again returns the same deployment without a second settle or job", async () => {
  const harness = start();
  const paymentHeader = createPaymentHeader();
  const first = await readJson(await harness.postRent(paymentHeader));
  const replay = await harness.postRent(paymentHeader);
  const replayBody = await readJson(replay);
  expect(replay.status).toBe(200);
  expect(replayBody.deployment_id).toBe(first.deployment_id);
  expect(replayBody.status).toBe("replayed");
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
  expect(jobsPosted(harness)).toBe(1);
});

test("eight concurrent copies of one payment settle once, post one job and all get its receipt (audit C1)", async () => {
  const harness = start();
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

test("a job post that fails after landing is retried under the same key and yields one job", async () => {
  const harness = start();
  harness.fakeUpstreams.controls.jobPostBehavior = "http-503-once";
  const response = await harness.postRent(createPaymentHeader());
  expect(response.status).toBe(200);
  expect(callsTo(harness, "POST client-manager/jobs/list")).toBe(2);
  expect(jobsPosted(harness)).toBe(1);
});

test("an agent cannot pay to extend a job that has already ended", async () => {
  const harness = start();
  const rent = await readJson(await harness.postRent(createPaymentHeader()));
  harness.fakeUpstreams.controls.jobState = 2;
  const extend = await harness.postExtend(String(rent.deployment_id), String(rent.session), createPaymentHeader());
  expect(extend.status).toBe(409);
  expect(callsTo(harness, "POST facilitator/settle")).toBe(1);
});

test("a job that ends between quote and extend leaves the extension payment owed, not marked as delivered", async () => {
  const harness = start();
  const rent = await readJson(await harness.postRent(createPaymentHeader()));
  harness.fakeUpstreams.controls.jobIsTerminal = true;
  const paymentHeader = createPaymentHeader();
  const extend = await harness.postExtend(String(rent.deployment_id), String(rent.session), paymentHeader);
  expect(extend.status).toBe(502);
  expect(harness.gateway.ledger.find(hashPaymentHeader(paymentHeader))?.status).toBe("provision_failed");
});

test("a paid extend adds its minutes to the session and the replay of that payment cannot extend another deployment", async () => {
  const harness = start();
  const rent = await readJson(await harness.postRent(createPaymentHeader()));
  const paymentHeader = createPaymentHeader();
  const extend = await readJson(await harness.postExtend(String(rent.deployment_id), String(rent.session), paymentHeader));
  expect(extend.timeout_minutes).toBe(65);
  const otherRent = await readJson(await harness.postRent(createPaymentHeader()));
  const misuse = await harness.postExtend(String(otherRent.deployment_id), String(otherRent.session), paymentHeader);
  expect(misuse.status).toBe(409);
});

test("a rental's result is offered only once its node has posted one", async () => {
  const harness = start();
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

test("a stop Nosana answers 503 to is sent again under the same key until it lands", async () => {
  const harness = start();
  const rent = await readJson(await harness.postRent(createPaymentHeader()));
  harness.fakeUpstreams.controls.stopFailuresLeft = 2;
  const stopped = await fetch(`${harness.gatewayUrl}/rent/${String(rent.deployment_id)}/stop`, {
    method: "POST",
    headers: { authorization: `Bearer ${String(rent.session)}` },
  });
  expect(stopped.status).toBe(200);
  expect((await readJson(stopped)).status).toBe("STOPPED");
  expect(callsTo(harness, "POST client-manager/jobs/stop")).toBe(3);
});

test("garbage payment headers buy no exemption from the rate limit (audit A1)", async () => {
  const harness = start();
  const statuses: number[] = [];
  for (let requestIndex = 0; requestIndex < 61; requestIndex += 1) {
    statuses.push((await harness.postRent(requestIndex % 2 === 0 ? "garbage" : undefined)).status);
  }
  expect(statuses.slice(0, 60).includes(429)).toBe(false);
  expect(statuses[60]).toBe(429);
});

test("a body over 128 KiB is refused before any handler reads it", async () => {
  const harness = start();
  const response = await fetch(`${harness.gatewayUrl}/rent`, { method: "POST", body: "x".repeat(129 * 1024) });
  expect(response.status).toBe(413);
  expect(callsTo(harness, "GET host-manager/markets")).toBeLessThanOrEqual(1);
});

test.each([1, 5, 59])(
  "a %i-minute rental is refused before any money moves, because Nosana refuses credit jobs under an hour",
  async (durationMinutes) => {
    const harness = start();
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
    const harness = start();
    makeUnavailable(harness.fakeUpstreams.controls);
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
  const harness = start();
  harness.fakeUpstreams.controls.verifyIsValid = false;
  const invalidHeader = createPaymentHeader();
  expect((await harness.postRent(invalidHeader)).status).toBe(402);
  expect(harness.gateway.ledger.find(hashPaymentHeader(invalidHeader))).toBeNull();
  harness.fakeUpstreams.controls.verifyIsValid = true;
  harness.fakeUpstreams.controls.availableCreditsUsd = 0;
  const uncoveredHeader = createPaymentHeader();
  expect((await harness.postRent(uncoveredHeader)).status).toBe(503);
  expect(harness.gateway.ledger.find(hashPaymentHeader(uncoveredHeader))).toBeNull();
  expect(callsTo(harness, "POST facilitator/settle")).toBe(0);
});

test("after a crash between settle and job post, the sweep posts the job once under the same key", async () => {
  const harness = start();
  const { ledger } = harness.gateway;
  const resumeDependencies = {
    ledger,
    nosana: createNosanaApi(harness.config.network, harness.config.nosanaApiKey),
  };
  for (const [paymentKey, jobAlreadyLanded] of [["crashed-before-post", false], ["crashed-after-post", true]] as const) {
    ledger.reserve({ paymentKey, kind: "rent", marketSlug: "nvidia-3060", marketAddress: "Market111", ipfsHash: "QmJob", durationMinutes: 60, amountAtomic: 47960n, deploymentId: null });
    ledger.advance(paymentKey, "settled", { txSignature: `tx-${paymentKey}`, payer: "payer" });
    if (jobAlreadyLanded) {
      harness.fakeUpstreams.ledger.postedJobsByIdempotencyKey.set(`nosana-x402:${paymentKey}:0`, "JobThatLandedBeforeTheCrash");
    }
  }
  expect(await resumeSettledPayments(resumeDependencies, Math.floor(Date.now() / 1000) + 10)).toBe(0);
  expect(await resumeSettledPayments(resumeDependencies, Math.floor(Date.now() / 1000) + 400)).toBe(2);
  expect(ledger.find("crashed-before-post")?.status).toBe("provisioned");
  expect(ledger.find("crashed-after-post")).toMatchObject({ status: "provisioned", deploymentId: "JobThatLandedBeforeTheCrash" });
  expect(jobsPosted(harness)).toBe(2);
});

test("the admin ledger balances: usdc_in equals spent plus float plus refunded", async () => {
  const harness = start();
  await harness.postRent(createPaymentHeader());
  harness.fakeUpstreams.controls.settleBehavior = "http-502-after-broadcast";
  await harness.postRent(createPaymentHeader());
  const ledgerView = await readJson(await fetch(`${harness.gatewayUrl}/admin/ledger`, { headers: { "x-admin-token": ADMIN_TOKEN } }));
  const reconciliation = ledgerView.reconciliation as Record<string, string>;
  expect(BigInt(reconciliation.usdc_in_atomic ?? "")).toBe(
    BigInt(reconciliation.credits_spent_atomic ?? "") + BigInt(reconciliation.custodial_float_atomic ?? "") + BigInt(reconciliation.refunded_atomic ?? ""),
  );
  const refunds = await readJson(await fetch(`${harness.gatewayUrl}/admin/refunds`, { headers: { "x-admin-token": ADMIN_TOKEN } }));
  expect(refunds.refunds).toHaveLength(1);
  expect((await fetch(`${harness.gatewayUrl}/admin/ledger`, { headers: { "x-admin-token": "wrong" } })).status).toBe(401);
});

test("an unconfirmed job post leaves the payment settled for the sweep, and only a definite refusal marks it failed", async () => {
  const harness = start();
  const { ledger } = harness.gateway;
  const dependencies = {
    ledger,
    nosana: createNosanaApi(harness.config.network, harness.config.nosanaApiKey),
  };
  for (const paymentKey of ["unconfirmed", "refused"]) {
    ledger.reserve({ paymentKey, kind: "rent", marketSlug: "nvidia-3060", marketAddress: "Market111", ipfsHash: "QmJob", durationMinutes: 60, amountAtomic: 47960n, deploymentId: null });
    ledger.advance(paymentKey, "settled", { txSignature: `tx-${paymentKey}`, payer: "payer" });
  }
  harness.fakeUpstreams.controls.jobPostBehavior = "http-503-always";
  const unconfirmed = ledger.find("unconfirmed");
  const pending = unconfirmed ? await fulfillSettledPayment(dependencies, unconfirmed, Date.now() + 100) : null;
  expect(pending?.ok === false && pending.reason.stillPending).toBe(true);
  expect(ledger.find("unconfirmed")?.status).toBe("settled");
  expect(ledger.markRefunded("unconfirmed", "refundTx").ok).toBe(false);
  harness.fakeUpstreams.controls.jobPostBehavior = "payload-mismatch";
  const refused = ledger.find("refused");
  const failed = refused ? await fulfillSettledPayment(dependencies, refused, Date.now() + 100) : null;
  expect(failed?.ok === false && failed.reason.stillPending).toBe(false);
  expect(ledger.find("refused")?.status).toBe("provision_failed");
  harness.fakeUpstreams.controls.jobPostBehavior = "ok";
  expect(await resumeSettledPayments(dependencies, Math.floor(Date.now() / 1000) + 400)).toBe(1);
  expect(ledger.find("unconfirmed")?.status).toBe("provisioned");
  expect(harness.fakeUpstreams.ledger.postedJobsByIdempotencyKey.size).toBe(1);
});

test("a job still running an hour past its timeout is stopped once and never read again; an ended one is only marked", async () => {
  const harness = start();
  const dependencies = { ledger: harness.gateway.ledger, nosana: createNosanaApi(harness.config.network, harness.config.nosanaApiKey) };
  const nowSeconds = Math.floor(Date.now() / 1000);
  await harness.postRent(createPaymentHeader());
  expect(await stopExpiredJobs(dependencies, nowSeconds + 600)).toBe(0);
  expect(callsTo(harness, "GET indexer/jobs")).toBe(0);
  expect(await stopExpiredJobs(dependencies, nowSeconds + 3 * 3600)).toBe(1);
  expect(callsTo(harness, "POST client-manager/jobs/stop")).toBe(1);
  expect(await stopExpiredJobs(dependencies, nowSeconds + 3 * 3600)).toBe(0);
  expect(callsTo(harness, "GET indexer/jobs")).toBe(1);
  await harness.postRent(createPaymentHeader());
  harness.fakeUpstreams.controls.jobState = 2;
  expect(await stopExpiredJobs(dependencies, nowSeconds + 3 * 3600)).toBe(0);
  expect(await stopExpiredJobs(dependencies, nowSeconds + 3 * 3600)).toBe(0);
  expect(callsTo(harness, "GET indexer/jobs")).toBe(2);
  expect(callsTo(harness, "POST client-manager/jobs/stop")).toBe(1);
});
