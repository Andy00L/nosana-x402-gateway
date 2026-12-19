import { defaultIPFSConfig } from "@nosana/ipfs/dist/defaults/index.js";
import { type Result, ok, err } from "./lib/result.ts";

export type NetworkName = "mainnet" | "devnet";

export interface NetworkConstants {
  readonly name: NetworkName;
  readonly x402Network: string;
  readonly x402LegacyNetwork: "solana" | "solana-devnet";
  readonly usdcMint: string;
  readonly jobsProgram: string;
  readonly solanaRpcUrl: string;
  readonly clientManagerUrl: string;
  readonly hostManagerUrl: string;
  readonly indexerUrl: string;
  readonly exposeDomain: string;
  readonly ipfsApiUrl: string;
}

// sourceRef: x402-solana 2.0.4 dist/server (CAIP-2 ids, USDC mints),
// @nosana/types Common NOSANA_PROGRAM_ADDRESSES, @nosana/api 2.7.0
// dist/defaults (service URLs), nosana-cli FRP_SERVER_ADDRESS (expose
// domains, verified live 2026-07-08), @nosana/ipfs defaults (Pinata API).
export const NETWORKS: Record<NetworkName, NetworkConstants> = {
  mainnet: {
    name: "mainnet",
    x402Network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    x402LegacyNetwork: "solana",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    jobsProgram: "nosJhNRqr2bc9g1nfGDcXXTXvYUmxD4cVwy2pMWhrYM",
    solanaRpcUrl: "https://api.mainnet-beta.solana.com",
    clientManagerUrl: "https://client-manager.k8s.prd.nosana.com",
    hostManagerUrl: "https://host-manager.k8s.prd.nosana.com",
    indexerUrl: "https://blockchain-indexer.k8s.prd.nos.ci",
    exposeDomain: "node.k8s.prd.nos.ci",
    ipfsApiUrl: defaultIPFSConfig.api,
  },
  devnet: {
    name: "devnet",
    x402Network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    x402LegacyNetwork: "solana-devnet",
    usdcMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    jobsProgram: "nosJTmGQxvwXy23vng5UjkTbfv91Bzf9jEuro78dAGR",
    solanaRpcUrl: "https://api.devnet.solana.com",
    clientManagerUrl: "https://client-manager.k8s.dev.nosana.com",
    hostManagerUrl: "https://host-manager.k8s.dev.nosana.com",
    indexerUrl: "https://blockchain-indexer.k8s.dev.nos.ci",
    exposeDomain: "node.k8s.dev.nos.ci",
    ipfsApiUrl: defaultIPFSConfig.api,
  },
};

// Bun caps a connection's idleTimeout at 255 s, and a connection cut after
// settle loses the agent's receipt.
export const UPSTREAM_TIMEOUTS_MS = {
  marketsRead: 10_000,
  queueRead: 8_000,
  jobRead: 10_000,
  feePayerRead: 5_000,
  verify: 15_000,
  creditsRead: 10_000,
  pin: 15_000,
  // PayAI's /settle waits for the on-chain outcome up to 100 s (sourceRef:
  // docs.payai.network/x402/facilitators/capacity-and-limits, read 2026-12-19).
  settle: 110_000,
  fulfillAttempt: 20_000,
  fulfillTotal: 90_000,
  stop: 20_000,
  stopTotal: 45_000,
} as const;
export const CONNECTION_IDLE_TIMEOUT_SECONDS = 250;

// Credit-paid jobs must run at least 3600 seconds and a shorter timeout returns
// 400; extensions carry no minimum (sourceRef: @nosana/api 3.2.4 client-manager
// schema, POST /jobs/list and POST /jobs/{address}/extend). The one-day ceiling
// is gateway policy.
export const MIN_RENT_MINUTES = 60;
export const MIN_EXTEND_MINUTES = 1;
export const MAX_RENT_MINUTES = 1440;

export interface GatewayConfig {
  readonly network: NetworkConstants;
  readonly treasuryAddress: string;
  readonly facilitatorUrl: string;
  readonly nosanaApiKey: string | null;
  readonly jwtSecret: string;
  readonly settlementDbPath: string;
  readonly adminToken: string | null;
  readonly minCreditsFloorCents: number;
  readonly operatorMarkupBasisPoints: number;
  readonly trustProxy: boolean;
  readonly port: number;
}

const BASE58_PUBKEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MIN_JWT_SECRET_LENGTH = 32;
const DEFAULT_OPERATOR_MARKUP_PERCENT = "10";
const MAX_OPERATOR_MARKUP_PERCENT = 100;
const PERCENT_WITH_TWO_DECIMALS_PATTERN = /^\d+(\.\d{1,2})?$/;
const TRUE_VALUES = new Set(["1", "true"]);
const FALSE_VALUES = new Set(["", "0", "false"]);

export const loadGatewayConfig = (environment: Record<string, string | undefined>): Result<GatewayConfig> => {
  const networkName = environment.NOSANA_X402_NETWORK ?? "devnet";
  if (networkName !== "devnet" && networkName !== "mainnet") {
    return err(`NOSANA_X402_NETWORK must be "devnet" or "mainnet", got "${networkName}"`);
  }
  const treasuryAddress = environment.TREASURY_WALLET_ADDRESS ?? "";
  if (!BASE58_PUBKEY_PATTERN.test(treasuryAddress)) {
    return err("TREASURY_WALLET_ADDRESS is required: the base58 Solana pubkey that receives USDC");
  }
  const jwtSecret = environment.JWT_SECRET ?? "";
  if (jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    return err(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters (openssl rand -hex 32)`);
  }
  const floorText = environment.MIN_CREDITS_FLOOR_CENTS || "0";
  const minCreditsFloorCents = Number(floorText);
  if (!Number.isInteger(minCreditsFloorCents) || minCreditsFloorCents < 0) {
    return err(`MIN_CREDITS_FLOOR_CENTS must be a non-negative integer, got "${floorText}"`);
  }
  const markupText = environment.OPERATOR_MARKUP_PERCENT || DEFAULT_OPERATOR_MARKUP_PERCENT;
  if (!PERCENT_WITH_TWO_DECIMALS_PATTERN.test(markupText) || Number(markupText) > MAX_OPERATOR_MARKUP_PERCENT) {
    return err(`OPERATOR_MARKUP_PERCENT must be a percent from 0 to ${MAX_OPERATOR_MARKUP_PERCENT} with at most two decimals, got "${markupText}"`);
  }
  const trustProxyText = environment.TRUST_PROXY ?? "";
  if (!TRUE_VALUES.has(trustProxyText) && !FALSE_VALUES.has(trustProxyText)) {
    return err(`TRUST_PROXY must be "1", "true", "0" or "false", got "${trustProxyText}"`);
  }
  const portText = environment.PORT || "3000";
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) {
    return err(`PORT must be an integer between 1 and 65535, got "${portText}"`);
  }
  const networkConstants = NETWORKS[networkName];
  return ok({
    network: { ...networkConstants, solanaRpcUrl: environment.SOLANA_RPC_URL || networkConstants.solanaRpcUrl },
    treasuryAddress,
    facilitatorUrl: environment.FACILITATOR_URL || "https://facilitator.payai.network",
    nosanaApiKey: environment.NOSANA_API_KEY || null,
    jwtSecret,
    settlementDbPath: environment.SETTLEMENT_DB_PATH || "data/gateway.db",
    adminToken: environment.ADMIN_TOKEN || null,
    minCreditsFloorCents,
    operatorMarkupBasisPoints: Math.round(Number(markupText) * 100),
    trustProxy: TRUE_VALUES.has(trustProxyText),
    port,
  });
};
