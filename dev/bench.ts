import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { MEASURED_LATENCY_MS, startFakeUpstreams } from "./fakeUpstreams.ts";

// Usage: bun dev/bench.ts <entry or binary> <label> [latency scale]
// Supports both Bun JS/TS entries (*.ts, *.js) and native binaries (e.g. target/release/nosana-x402-gateway).
const target = process.argv[2] ?? "./target/release/nosana-x402-gateway";
const runLabel = process.argv[3] ?? "rust";
const latencyScale = Number(process.argv[4] ?? "1");
const BENCH_PORT = 3900 + Math.floor(Math.random() * 90);
const GATEWAY_URL = `http://127.0.0.1:${BENCH_PORT}`;
const OUTPUT_DIR = ".scratch/bench";
const JOB_DEFINITION = {
  version: "0.1",
  type: "container",
  ops: [{ type: "container/run", id: "nginx", args: { image: "nginx", expose: 80 } }],
};

const fakeUpstreams = startFakeUpstreams();
fakeUpstreams.controls.latencyScale = latencyScale;
mkdirSync(OUTPUT_DIR, { recursive: true });
const databasePath = `${OUTPUT_DIR}/bench-${runLabel}-${Date.now()}.db`;

const readMemoryKb = (processId: number): { rssKb: number; peakKb: number } => {
  const status = readFileSync(`/proc/${processId}/status`, "utf8");
  const readField = (fieldName: string) => Number(status.match(new RegExp(`${fieldName}:\\s+(\\d+)`))?.[1] ?? 0);
  return { rssKb: readField("VmRSS"), peakKb: readField("VmHWM") };
};

const isJsEntry = target.endsWith(".ts") || target.endsWith(".js");
const spawnArgs = isJsEntry ? ["bun", "--preload", "./dev/redirectFetch.ts", target] : [target];

const startedAtMs = performance.now();
const gatewayProcess = Bun.spawn(spawnArgs, {
  env: {
    ...process.env,
    FAKE_UPSTREAMS_URL: fakeUpstreams.url,
    PORT: String(BENCH_PORT),
    NOSANA_X402_NETWORK: "mainnet",
    TREASURY_WALLET_ADDRESS: "7BF8eaGq9hgJGQcauqZyDwkfF9ZViHomwvnLnjw7ABLw",
    JWT_SECRET: "a".repeat(64),
    NOSANA_API_KEY: "nos_fake_bench_key",
    SETTLEMENT_DB_PATH: databasePath,
    ADMIN_TOKEN: "bench-admin-token-0123456789abcdef",
  },
  stdout: Bun.file(`${OUTPUT_DIR}/gateway-${runLabel}.log`),
  stderr: Bun.file(`${OUTPUT_DIR}/gateway-${runLabel}.err.log`),
});

const waitForHealth = async (): Promise<number | null> => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const healthResponse = await fetch(`${GATEWAY_URL}/health`).catch(() => null);
    if (healthResponse?.ok) {
      return performance.now() - startedAtMs;
    }
    await Bun.sleep(2);
  }
  return null;
};

const countUpstreamCalls = (): number =>
  [...fakeUpstreams.ledger.callsByRoute.values()].reduce((total, count) => total + count, 0);

interface PathMeasurement {
  readonly path: string;
  readonly requests: number;
  readonly p50Ms: number;
  readonly maxMs: number;
  readonly upstreamCallsPerRequest: number;
  readonly statuses: string;
}

const measurePath = async (
  pathName: string,
  requestCount: number,
  sendRequest: (requestIndex: number) => Promise<Response>,
): Promise<PathMeasurement> => {
  const durationsMs: number[] = [];
  const statusCounts = new Map<number, number>();
  const callsBefore = countUpstreamCalls();
  for (let requestIndex = 0; requestIndex < requestCount; requestIndex += 1) {
    const requestStartMs = performance.now();
    const response = await sendRequest(requestIndex);
    await response.arrayBuffer();
    durationsMs.push(performance.now() - requestStartMs);
    statusCounts.set(response.status, (statusCounts.get(response.status) ?? 0) + 1);
  }
  durationsMs.sort((left, right) => left - right);
  return {
    path: pathName,
    requests: requestCount,
    p50Ms: Number((durationsMs[Math.floor(durationsMs.length / 2)] ?? 0).toFixed(3)),
    maxMs: Number((durationsMs.at(-1) ?? 0).toFixed(3)),
    upstreamCallsPerRequest: Number(((countUpstreamCalls() - callsBefore) / requestCount).toFixed(2)),
    statuses: [...statusCounts].map(([status, count]) => `${status}x${count}`).join(" "),
  };
};

const createPaymentHeader = (): string =>
  Buffer.from(
    JSON.stringify({
      x402Version: 2,
      scheme: "exact",
      network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      payload: { transaction: randomBytes(48).toString("base64") },
    }),
  ).toString("base64");

const rentBody = JSON.stringify({ market: "nvidia-3060", duration_minutes: 60, job_definition: JOB_DEFINITION });
const postRent = (paymentHeader?: string) =>
  fetch(`${GATEWAY_URL}/rent`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(paymentHeader ? { "PAYMENT-SIGNATURE": paymentHeader } : {}) },
    body: rentBody,
  });

const startupMs = await waitForHealth();
if (startupMs === null) {
  console.error("[waitForHealth] gateway never became healthy");
  gatewayProcess.kill();
  fakeUpstreams.stop();
  process.exit(1);
}
const memoryAfterStartup = readMemoryKb(gatewayProcess.pid);
const measurements: PathMeasurement[] = [];
measurements.push(await measurePath("GET /health", 50, () => fetch(`${GATEWAY_URL}/health`)));
measurements.push(await measurePath("GET /markets (cold)", 1, () => fetch(`${GATEWAY_URL}/markets`)));
measurements.push(await measurePath("GET /markets (warm)", 20, () => fetch(`${GATEWAY_URL}/markets`)));
measurements.push(await measurePath("POST /rent quote (warm)", 20, () => postRent()));

const receiptHolder: { latest: { deployment_id: string; session: string } | null } = { latest: null };
measurements.push(
  await measurePath("POST /rent paid", 5, async () => {
    const response = await postRent(createPaymentHeader());
    const receipt = (await response.clone().json()) as { deployment_id?: string; session?: string };
    if (receipt.deployment_id && receipt.session) {
      receiptHolder.latest = { deployment_id: receipt.deployment_id, session: receipt.session };
    }
    return response;
  }),
);
const rentReceipt = receiptHolder.latest;
if (rentReceipt) {
  const authorization = { authorization: `Bearer ${rentReceipt.session}` };
  measurements.push(
    await measurePath("GET /rent/:id", 10, () =>
      fetch(`${GATEWAY_URL}/rent/${rentReceipt.deployment_id}`, { headers: authorization }),
    ),
  );
  measurements.push(
    await measurePath("POST /rent/:id/extend paid", 3, () =>
      fetch(`${GATEWAY_URL}/rent/${rentReceipt.deployment_id}/extend`, {
        method: "POST",
        headers: { ...authorization, "content-type": "application/json", "PAYMENT-SIGNATURE": createPaymentHeader() },
        body: JSON.stringify({ duration_minutes: 5 }),
      }),
    ),
  );
  measurements.push(
    await measurePath("POST /rent/:id/stop", 1, () =>
      fetch(`${GATEWAY_URL}/rent/${rentReceipt.deployment_id}/stop`, { method: "POST", headers: authorization }),
    ),
  );
}
const memoryAfterLoad = readMemoryKb(gatewayProcess.pid);
gatewayProcess.kill("SIGTERM");
await gatewayProcess.exited;
fakeUpstreams.stop();

const report = {
  label: runLabel,
  target,
  latencyScale,
  upstreamLatencyMs: MEASURED_LATENCY_MS,
  startupMs: Number(startupMs.toFixed(2)),
  rssAfterStartupMb: Number((memoryAfterStartup.rssKb / 1024).toFixed(2)),
  rssAfterLoadMb: Number((memoryAfterLoad.rssKb / 1024).toFixed(2)),
  peakRssMb: Number((memoryAfterLoad.peakKb / 1024).toFixed(2)),
  measurements,
};
writeFileSync(`${OUTPUT_DIR}/results-${runLabel}.json`, JSON.stringify(report, null, 2));
console.log(
  `[bench] ${runLabel}: startup ${report.startupMs} ms, RSS ${report.rssAfterStartupMb} MB after start, ${report.rssAfterLoadMb} MB after load, peak ${report.peakRssMb} MB`,
);
console.table(measurements);
