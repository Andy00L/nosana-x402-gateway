import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { type FakeUpstreamControls, startFakeUpstreams } from "../dev/fakeUpstreams.ts";

export const SIGN_OFF_JOB_DEFINITION = {
  version: "0.1",
  type: "container",
  ops: [{ type: "container/run", id: "nginx", args: { image: "nginx", expose: 80 } }],
};

export const ADMIN_TOKEN = "admin-token-for-tests-0123456789abcdef";
export const TEST_JWT_SECRET = "s".repeat(64);
export const TEST_TREASURY = "7BF8eaGq9hgJGQcauqZyDwkfF9ZViHomwvnLnjw7ABLw";

export const resolveGatewayBinary = (): string => {
  const fromEnv = process.env.GATEWAY_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const projectRoot = join(import.meta.dir, "..");
  const releaseBin = join(projectRoot, "target/release/nosana-x402-gateway");
  if (existsSync(releaseBin)) return releaseBin;
  const debugBin = join(projectRoot, "target/debug/nosana-x402-gateway");
  if (existsSync(debugBin)) return debugBin;
  throw new Error("gateway binary not found: build with cargo build --release first");
};

const pickFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        const chosenPort = address.port;
        server.close(() => resolve(chosenPort));
      } else {
        server.close(() => reject(new Error("could not allocate port")));
      }
    });
    server.on("error", reject);
  });

export const createPaymentHeader = (rawTxBytes: Buffer = randomBytes(48)): string =>
  Buffer.from(
    JSON.stringify({ x402Version: 2, scheme: "exact", payload: { transaction: rawTxBytes.toString("base64") } }),
  ).toString("base64");

export const canonicalPaymentKey = (paymentHeader: string): string => {
  const decoded = JSON.parse(Buffer.from(paymentHeader, "base64").toString("utf8")) as {
    payload?: { transaction?: string };
  };
  const txBase64 = decoded.payload?.transaction?.replace(/\s+/g, "") ?? "";
  const txBytes = Buffer.from(txBase64, "base64");
  return createHash("sha256").update(Buffer.concat([Buffer.from("tx:"), txBytes])).digest("hex");
};

export interface TestGatewayOverrides {
  readonly operatorMarkupPercent?: string;
  readonly trustProxy?: boolean;
  readonly nosanaApiKey?: string | null;
  readonly adminToken?: string | null;
  readonly minCreditsFloorCents?: number;
  readonly ledgerSweepIntervalMs?: number;
  readonly expirySweepIntervalMs?: number;
  readonly seedDatabase?: (db: Database) => void;
  readonly configureFakes?: (controls: FakeUpstreamControls) => void;
}

export const startTestGateway = async (overrides: TestGatewayOverrides = {}) => {
  const fakeUpstreams = startFakeUpstreams();
  fakeUpstreams.controls.latencyScale = 0;
  overrides.configureFakes?.(fakeUpstreams.controls);
  const scratchRoot = join(import.meta.dir, "..", ".scratch");
  mkdirSync(scratchRoot, { recursive: true });
  const tempDir = mkdtempSync(join(scratchRoot, "e2e-"));
  const dbPath = join(tempDir, "gateway.db");

  if (overrides.seedDatabase) {
    const seedDb = new Database(dbPath);
    overrides.seedDatabase(seedDb);
    seedDb.close();
  }

  const port = await pickFreePort();
  const gatewayUrl = `http://127.0.0.1:${port}`;
  const binaryPath = resolveGatewayBinary();

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    NOSANA_X402_NETWORK: "mainnet",
    TREASURY_WALLET_ADDRESS: TEST_TREASURY,
    JWT_SECRET: TEST_JWT_SECRET,
    SETTLEMENT_DB_PATH: dbPath,
    PORT: String(port),
    FAKE_UPSTREAMS_URL: fakeUpstreams.url,
    OPERATOR_MARKUP_PERCENT: overrides.operatorMarkupPercent ?? "10",
    TRUST_PROXY: overrides.trustProxy ? "1" : "0",
    MIN_CREDITS_FLOOR_CENTS: String(overrides.minCreditsFloorCents ?? 0),
    LEDGER_SWEEP_INTERVAL_MS: String(overrides.ledgerSweepIntervalMs ?? 60_000),
    EXPIRY_SWEEP_INTERVAL_MS: String(overrides.expirySweepIntervalMs ?? 600_000),
  };
  if (overrides.nosanaApiKey !== null) {
    env.NOSANA_API_KEY = overrides.nosanaApiKey ?? "nos_test_key";
  }
  if (overrides.adminToken !== null) {
    env.ADMIN_TOKEN = overrides.adminToken ?? ADMIN_TOKEN;
  }

  const proc = Bun.spawn([binaryPath], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  let ready = false;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const res = await fetch(`${gatewayUrl}/health`).catch(() => null);
    if (res?.ok) {
      ready = true;
      break;
    }
    if (proc.exitCode !== null) break;
    await Bun.sleep(10);
  }
  if (!ready) {
    const errText = await new Response(proc.stderr).text();
    fakeUpstreams.stop();
    rmSync(tempDir, { recursive: true, force: true });
    throw new Error(`gateway failed to start: ${errText}`);
  }

  const readLedgerRow = (paymentKey: string): Record<string, unknown> | null => {
    const db = new Database(dbPath, { readonly: true });
    const row = db
      .query<Record<string, unknown>, [string]>("SELECT * FROM settlements WHERE payment_key = ?1")
      .get(paymentKey);
    db.close();
    return row ?? null;
  };

  const postRent = (
    paymentHeader?: string,
    body: unknown = { market: "nvidia-3060", duration_minutes: 60, job_definition: SIGN_OFF_JOB_DEFINITION },
    extraHeaders: Record<string, string> = {},
  ) =>
    fetch(`${gatewayUrl}/rent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(paymentHeader ? { "PAYMENT-SIGNATURE": paymentHeader } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });

  const postExtend = (
    deploymentId: string,
    session: string,
    paymentHeader?: string,
    durationMinutes = 5,
  ) =>
    fetch(`${gatewayUrl}/rent/${deploymentId}/extend`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${session}`,
        "content-type": "application/json",
        ...(paymentHeader ? { "PAYMENT-SIGNATURE": paymentHeader } : {}),
      },
      body: JSON.stringify({ duration_minutes: durationMinutes }),
    });

  return {
    dbPath,
    fakeUpstreams,
    gatewayUrl,
    proc,
    readLedgerRow,
    postRent,
    postExtend,
    stop: async () => {
      proc.kill("SIGTERM");
      await proc.exited;
      fakeUpstreams.stop();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
};

export type TestGateway = Awaited<ReturnType<typeof startTestGateway>>;
