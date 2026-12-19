import { randomBytes } from "node:crypto";
import { type GatewayConfig, NETWORKS } from "../src/config.ts";
import { startGateway } from "../src/gateway.ts";
import { UPSTREAM_HOSTS, startFakeUpstreams } from "../dev/fakeUpstreams.ts";

export const SIGN_OFF_JOB_DEFINITION = {
  version: "0.1",
  type: "container",
  ops: [{ type: "container/run", id: "nginx", args: { image: "nginx", expose: 80 } }],
};

export const ADMIN_TOKEN = "admin-token-for-tests-0123456789abcdef";

export const createPaymentHeader = (): string =>
  Buffer.from(
    JSON.stringify({ x402Version: 2, scheme: "exact", payload: { transaction: randomBytes(48).toString("base64") } }),
  ).toString("base64");

export const startTestGateway = (overrides: Partial<GatewayConfig> = {}) => {
  const fakeUpstreams = startFakeUpstreams();
  fakeUpstreams.controls.latencyScale = 0;
  const throughFake = (host: string) => `${fakeUpstreams.url}/${host}`;
  const config: GatewayConfig = {
    network: {
      ...NETWORKS.mainnet,
      solanaRpcUrl: throughFake(UPSTREAM_HOSTS.solanaRpc),
      clientManagerUrl: throughFake(UPSTREAM_HOSTS.clientManager),
      hostManagerUrl: throughFake(UPSTREAM_HOSTS.hostManager),
      indexerUrl: throughFake(UPSTREAM_HOSTS.indexer),
      ipfsApiUrl: throughFake(UPSTREAM_HOSTS.pinata),
    },
    treasuryAddress: "7BF8eaGq9hgJGQcauqZyDwkfF9ZViHomwvnLnjw7ABLw",
    facilitatorUrl: throughFake(UPSTREAM_HOSTS.facilitator),
    nosanaApiKey: "nos_test_key",
    jwtSecret: "s".repeat(64),
    settlementDbPath: ":memory:",
    adminToken: ADMIN_TOKEN,
    minCreditsFloorCents: 0,
    operatorMarkupBasisPoints: 1000,
    trustProxy: false,
    port: 0,
    ...overrides,
  };
  const gateway = startGateway(config, 0);
  const gatewayUrl = `http://127.0.0.1:${gateway.server.port}`;

  const postRent = (paymentHeader?: string, body: unknown = { market: "nvidia-3060", duration_minutes: 60, job_definition: SIGN_OFF_JOB_DEFINITION }) =>
    fetch(`${gatewayUrl}/rent`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(paymentHeader ? { "PAYMENT-SIGNATURE": paymentHeader } : {}) },
      body: JSON.stringify(body),
    });

  const postExtend = (deploymentId: string, session: string, paymentHeader?: string) =>
    fetch(`${gatewayUrl}/rent/${deploymentId}/extend`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${session}`,
        "content-type": "application/json",
        ...(paymentHeader ? { "PAYMENT-SIGNATURE": paymentHeader } : {}),
      },
      body: JSON.stringify({ duration_minutes: 5 }),
    });

  return {
    config,
    fakeUpstreams,
    gateway,
    gatewayUrl,
    postRent,
    postExtend,
    stop: async () => {
      fakeUpstreams.stop();
      await gateway.stop();
    },
  };
};

export type TestGateway = ReturnType<typeof startTestGateway>;
