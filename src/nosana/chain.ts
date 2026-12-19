import { type Result, ok, err } from "../lib/result.ts";
import { requestJson, isRecord, describeUpstreamFailure } from "../lib/requestJson.ts";
import { type NetworkConstants, UPSTREAM_TIMEOUTS_MS } from "../config.ts";

export type AvailabilityStatus = "nodes_available" | "queued" | "no_nodes_available";

export interface MarketAvailability {
  readonly status: AvailabilityStatus;
  readonly nodesAvailable: number;
  readonly jobsQueued: number;
}

// Nosana market account layout (sourceRef: @nosana/jobs-program 2.3.1
// getMarketAccountDecoder): discriminator 8, authority 32, jobExpiration 8,
// jobPrice 8, jobTimeout 8, jobType 1, vault 32, vaultBump 1, nodeAccessKey 32,
// nodeXnosMinimum 16, then queueType u8 at byte 146 and the queue Vec<Pubkey>
// length as u32 little endian at byte 147. Reading those 5 bytes per account
// instead of the whole 10,224-byte account cut the RPC answer from 734,774 to
// 12,702 bytes on mainnet (measured 2026-12-19, 53 markets).
const MARKET_ACCOUNT_DISCRIMINATOR_BASE58 = "afwFqcydEve";
const QUEUE_FIELDS_OFFSET = 146;
const QUEUE_FIELDS_LENGTH = 5;
const JOB_QUEUE = 0;
const NODE_QUEUE = 1;

export const deriveAvailability = (queueType: number, queueLength: number): MarketAvailability => {
  if (queueType === NODE_QUEUE && queueLength > 0) {
    return { status: "nodes_available", nodesAvailable: queueLength, jobsQueued: 0 };
  }
  if (queueType === JOB_QUEUE && queueLength > 0) {
    return { status: "queued", nodesAvailable: 0, jobsQueued: queueLength };
  }
  return { status: "no_nodes_available", nodesAvailable: 0, jobsQueued: 0 };
};

export const decodeQueueFields = (base64Slice: string): MarketAvailability | null => {
  const bytes = Buffer.from(base64Slice, "base64");
  return bytes.length === QUEUE_FIELDS_LENGTH ? deriveAvailability(bytes[0] ?? -1, bytes.readUInt32LE(1)) : null;
};

export const readMarketAvailability = async (
  network: NetworkConstants,
): Promise<Result<Map<string, MarketAvailability>>> => {
  const response = await requestJson(network.solanaRpcUrl, {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "getProgramAccounts",
      params: [
        network.jobsProgram,
        {
          encoding: "base64",
          dataSlice: { offset: QUEUE_FIELDS_OFFSET, length: QUEUE_FIELDS_LENGTH },
          filters: [{ memcmp: { offset: 0, bytes: MARKET_ACCOUNT_DISCRIMINATOR_BASE58 } }],
        },
      ],
    },
    timeoutMs: UPSTREAM_TIMEOUTS_MS.queueRead,
  });
  if (!response.ok) {
    return err(`on-chain market queue read failed: ${describeUpstreamFailure(response.reason)}`);
  }
  const accounts = isRecord(response.value) && Array.isArray(response.value.result) ? response.value.result : null;
  if (!accounts) {
    return err("on-chain market queue read answered without a result list");
  }
  const availabilityByMarket = new Map<string, MarketAvailability>();
  for (const account of accounts) {
    const data = isRecord(account) && isRecord(account.account) && Array.isArray(account.account.data) ? account.account.data[0] : null;
    const availability = typeof data === "string" ? decodeQueueFields(data) : null;
    if (isRecord(account) && typeof account.pubkey === "string" && availability) {
      availabilityByMarket.set(account.pubkey, availability);
    }
  }
  return ok(availabilityByMarket);
};
