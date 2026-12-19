import { defaultIPFSConfig } from "@nosana/ipfs/dist/defaults/index.js";
import { type Result, ok, err } from "../lib/result.ts";
import { type UpstreamFailure, requestJson, isRecord, describeUpstreamFailure } from "../lib/requestJson.ts";
import { type GatewayMarket, parseMarketRecord } from "./pricing.ts";
import { type NetworkConstants, UPSTREAM_TIMEOUTS_MS } from "../config.ts";

const SECONDS_PER_MINUTE = 60;

export interface JobSnapshot {
  readonly address: string;
  readonly state: "QUEUED" | "RUNNING" | "COMPLETED" | "STOPPED" | "UNKNOWN";
  readonly timeoutMinutes: number;
  readonly startedAtSeconds: number | null;
  readonly marketAddress: string;
  readonly jobDefinition: unknown;
  readonly resultCid: string | null;
}

export interface PostedJob {
  readonly jobAddress: string;
  readonly costUsd: number | null;
}

export interface NosanaApi {
  readonly hasApiKey: boolean;
  readonly listMarkets: () => Promise<Result<GatewayMarket[]>>;
  readonly readAvailableCreditsUsd: () => Promise<Result<number>>;
  readonly pinJobDefinition: (jobDefinition: unknown) => Promise<Result<string>>;
  readonly postJob: (
    job: { readonly ipfsHash: string; readonly marketAddress: string; readonly durationMinutes: number },
    idempotencyKey: string,
  ) => Promise<Result<PostedJob, UpstreamFailure>>;
  readonly extendJob: (
    jobAddress: string,
    durationMinutes: number,
    idempotencyKey: string,
  ) => Promise<Result<PostedJob, UpstreamFailure>>;
  readonly stopJob: (jobAddress: string) => Promise<Result<string>>;
  readonly getJob: (jobAddress: string) => Promise<Result<JobSnapshot>>;
}

// A job without a posted result carries the CID of 32 zero bytes (sourceRef:
// @nosana/kit 2.7.0 dist/services/programs/jobs/JobsProgram.js, which maps it to
// no result).
const EMPTY_RESULT_CID = "QmNLei78zWmzUdbeRB3CiUfAizWUrbeeZh5K1rhAQKCh51";

// Credits-API job state numbers (sourceRef: @nosana/kit JobState).
const JOB_STATES = ["QUEUED", "RUNNING", "COMPLETED", "STOPPED"] as const;

const readCostUsd = (body: Record<string, unknown>): number | null =>
  isRecord(body.credits) && typeof body.credits.costUSD === "number" ? body.credits.costUSD : null;

export const createNosanaApi = (network: NetworkConstants, apiKey: string | null): NosanaApi => {
  const keyHeaders = { authorization: `Bearer ${apiKey ?? ""}` };
  const missingKey = "gateway has no NOSANA_API_KEY, so it cannot read credits or post jobs";

  const listMarkets: NosanaApi["listMarkets"] = async () => {
    const response = await requestJson(`${network.hostManagerUrl}/markets/`, { timeoutMs: UPSTREAM_TIMEOUTS_MS.marketsRead });
    if (!response.ok) {
      return err(`markets API unreachable: ${describeUpstreamFailure(response.reason)}`);
    }
    const records = Array.isArray(response.value) ? response.value : [];
    const markets = records.map(parseMarketRecord).flatMap((parsed) => (parsed.ok ? [parsed.value] : []));
    return markets.length > 0 ? ok(markets) : err("markets API returned no usable market");
  };

  const readAvailableCreditsUsd: NosanaApi["readAvailableCreditsUsd"] = async () => {
    if (!apiKey) {
      return err(missingKey);
    }
    const response = await requestJson(`${network.clientManagerUrl}/credits/balance`, {
      headers: keyHeaders,
      timeoutMs: UPSTREAM_TIMEOUTS_MS.creditsRead,
    });
    if (!response.ok) {
      return err(`credits balance check failed: ${describeUpstreamFailure(response.reason)}`);
    }
    const balance = isRecord(response.value) ? response.value : {};
    const { assignedCredits, reservedCredits, settledCredits } = balance;
    if (typeof assignedCredits !== "number" || typeof reservedCredits !== "number" || typeof settledCredits !== "number") {
      return err("credits balance answer has no numeric assigned, reserved and settled credits");
    }
    return ok(assignedCredits - reservedCredits - settledCredits);
  };

  const pinJobDefinition: NosanaApi["pinJobDefinition"] = async (jobDefinition) => {
    const response = await requestJson(`${network.ipfsApiUrl}/pinning/pinJSONToIPFS`, {
      method: "POST",
      headers: { authorization: `Bearer ${defaultIPFSConfig.jwt}` },
      body: jobDefinition,
      timeoutMs: UPSTREAM_TIMEOUTS_MS.pin,
    });
    if (!response.ok) {
      return err(`job definition IPFS pin failed: ${describeUpstreamFailure(response.reason)}`);
    }
    const ipfsHash = isRecord(response.value) ? response.value.IpfsHash : undefined;
    return typeof ipfsHash === "string" && ipfsHash !== "" ? ok(ipfsHash) : err("IPFS pin answered without a hash");
  };

  const readPostedJob = (
    response: Result<unknown, UpstreamFailure>,
    fallbackAddress: string,
  ): Result<PostedJob, UpstreamFailure> => {
    if (!response.ok) {
      return response;
    }
    const body = isRecord(response.value) ? response.value : {};
    if (body.tx === null) {
      return err({
        kind: "status",
        status: 409,
        message: "the job had already ended, so nothing was extended or charged",
        code: "ALREADY_TERMINAL",
        retryAfterSeconds: null,
      });
    }
    const jobAddress = typeof body.job === "string" && body.job.trim() !== "" ? body.job : fallbackAddress;
    if (jobAddress === "") {
      return err({ kind: "no_answer", message: "job create answered success without a job address" });
    }
    return ok({ jobAddress, costUsd: readCostUsd(body) });
  };

  const postJob: NosanaApi["postJob"] = async (job, idempotencyKey) =>
    readPostedJob(
      await requestJson(`${network.clientManagerUrl}/jobs/list`, {
        method: "POST",
        headers: { ...keyHeaders, "idempotency-key": idempotencyKey },
        body: {
          ipfsHash: job.ipfsHash,
          market: job.marketAddress,
          timeout: job.durationMinutes * SECONDS_PER_MINUTE,
        },
        timeoutMs: UPSTREAM_TIMEOUTS_MS.fulfillAttempt,
      }),
      "",
    );

  const extendJob: NosanaApi["extendJob"] = async (jobAddress, durationMinutes, idempotencyKey) =>
    readPostedJob(
      await requestJson(`${network.clientManagerUrl}/jobs/${encodeURIComponent(jobAddress)}/extend`, {
        method: "POST",
        headers: { ...keyHeaders, "idempotency-key": idempotencyKey },
        body: { seconds: durationMinutes * SECONDS_PER_MINUTE },
        timeoutMs: UPSTREAM_TIMEOUTS_MS.fulfillAttempt,
      }),
      jobAddress,
    );

  const stopJob: NosanaApi["stopJob"] = async (jobAddress) => {
    const stopped = await callWithIdempotencyKey(
      `nosana-x402:stop:${jobAddress}`,
      Date.now() + UPSTREAM_TIMEOUTS_MS.stopTotal,
      async (idempotencyKey): Promise<Result<string, UpstreamFailure>> => {
        const response = await requestJson(`${network.clientManagerUrl}/jobs/${encodeURIComponent(jobAddress)}/stop`, {
          method: "POST",
          headers: { ...keyHeaders, "idempotency-key": idempotencyKey },
          timeoutMs: UPSTREAM_TIMEOUTS_MS.stop,
        });
        const outcome = response.ok && isRecord(response.value) ? response.value.outcome : undefined;
        return response.ok ? ok(typeof outcome === "string" ? outcome : "stopped") : response;
      },
    );
    return stopped.ok ? stopped : err(`job stop failed: ${stopped.reason.message}`);
  };

  const getJob: NosanaApi["getJob"] = async (jobAddress) => {
    const response = await requestJson(`${network.indexerUrl}/jobs/${encodeURIComponent(jobAddress)}`, {
      timeoutMs: UPSTREAM_TIMEOUTS_MS.jobRead,
    });
    if (!response.ok) {
      return err(`job lookup failed: ${describeUpstreamFailure(response.reason)}`);
    }
    const record = isRecord(response.value) ? response.value : {};
    const timeoutSeconds = typeof record.timeout === "number" ? record.timeout : 0;
    return ok({
      address: jobAddress,
      state: (typeof record.state === "number" ? JOB_STATES[record.state] : undefined) ?? "UNKNOWN",
      timeoutMinutes: Math.ceil(timeoutSeconds / SECONDS_PER_MINUTE),
      startedAtSeconds: typeof record.timeStart === "number" && record.timeStart > 0 ? record.timeStart : null,
      marketAddress: typeof record.market === "string" ? record.market : "",
      jobDefinition: record.jobDefinition,
      resultCid:
        typeof record.ipfsResult === "string" && record.ipfsResult !== "" && record.ipfsResult !== EMPTY_RESULT_CID
          ? record.ipfsResult
          : null,
    });
  };

  return {
    hasApiKey: apiKey !== null,
    listMarkets,
    readAvailableCreditsUsd,
    pinJobDefinition,
    postJob,
    extendJob,
    stopJob,
    getJob,
  };
};

// Nosana's credits API posts, extends or stops at most once per
// Idempotency-Key and answers 409 with a control code (sourceRef: @nosana/api
// 2.7.0 utils/idempotency.js and the client-manager OpenAPI descriptions):
// IN_PROGRESS means retry the same key, EXPIRED means the prepared transaction
// is provably dead so a fresh key is safe, PAYLOAD_MISMATCH is fatal.
const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 8_000];

const classifyFailure = (failure: UpstreamFailure): "retry" | "fresh_key" | "fatal" => {
  if (failure.kind === "no_answer") {
    return "retry";
  }
  if (failure.code === "IDEMPOTENCY_KEY_EXPIRED") {
    return "fresh_key";
  }
  if (failure.code === "IDEMPOTENCY_KEY_IN_PROGRESS" || failure.status === 429 || failure.status >= 500) {
    return "retry";
  }
  return "fatal";
};

export interface KeyedCallFailure {
  readonly message: string;
  readonly mayHaveLanded: boolean;
}

export const callWithIdempotencyKey = async <Value>(
  baseKey: string,
  deadlineMs: number,
  callOnce: (idempotencyKey: string) => Promise<Result<Value, UpstreamFailure>>,
): Promise<Result<Value, KeyedCallFailure>> => {
  let keyEpoch = 0;
  for (let attempt = 0; ; attempt += 1) {
    const answer = await callOnce(`${baseKey}:${keyEpoch}`);
    if (answer.ok) {
      return answer;
    }
    const nextStep = classifyFailure(answer.reason);
    const retryAfterMs = answer.reason.kind === "status" ? (answer.reason.retryAfterSeconds ?? 0) * 1000 : 0;
    const delayMs = Math.max(retryAfterMs, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)] ?? 0);
    if (nextStep === "fatal" || Date.now() + delayMs + UPSTREAM_TIMEOUTS_MS.fulfillAttempt > deadlineMs) {
      return err({ message: describeUpstreamFailure(answer.reason), mayHaveLanded: nextStep !== "fatal" });
    }
    if (nextStep === "fresh_key") {
      keyEpoch += 1;
    }
    console.warn(`[callWithIdempotencyKey] attempt ${attempt + 1} failed, retrying: ${describeUpstreamFailure(answer.reason)}`);
    await Bun.sleep(delayMs);
  }
};
