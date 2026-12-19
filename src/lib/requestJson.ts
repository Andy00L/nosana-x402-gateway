import { type Result, ok, err, describeError } from "./result.ts";

export type UpstreamFailure =
  | { readonly kind: "no_answer"; readonly message: string }
  | {
      readonly kind: "status";
      readonly status: number;
      readonly message: string;
      readonly code: string | null;
      readonly retryAfterSeconds: number | null;
    };

export interface JsonRequest {
  readonly method?: "GET" | "POST";
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
  readonly timeoutMs: number;
}

const readErrorCode = (bodyText: string): string | null => {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    return isRecord(parsed) && typeof parsed.code === "string" ? parsed.code : null;
  } catch {
    return null;
  }
};

const parseRetryAfterSeconds = (headerValue: string | null): number | null => {
  const seconds = Number(headerValue ?? "NaN");
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
};

export const describeUpstreamFailure = (failure: UpstreamFailure): string =>
  failure.kind === "no_answer" ? failure.message : `HTTP ${failure.status}: ${failure.message}`;

export const requestJson = async (url: string, request: JsonRequest): Promise<Result<unknown, UpstreamFailure>> => {
  let response: Response;
  try {
    response = await fetch(url, {
      method: request.method ?? "GET",
      headers: { ...(request.body === undefined ? {} : { "content-type": "application/json" }), ...request.headers },
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: AbortSignal.timeout(request.timeoutMs),
    });
  } catch (fetchError) {
    return err({ kind: "no_answer", message: `${url}: ${describeError(fetchError)}` });
  }
  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch (bodyError) {
    return err({ kind: "no_answer", message: `${url}: body read failed: ${describeError(bodyError)}` });
  }
  if (!response.ok) {
    return err({
      kind: "status",
      status: response.status,
      message: bodyText.slice(0, 300),
      code: readErrorCode(bodyText),
      retryAfterSeconds: parseRetryAfterSeconds(response.headers.get("retry-after")),
    });
  }
  try {
    return ok(JSON.parse(bodyText));
  } catch {
    return err({ kind: "no_answer", message: `${url}: answered ${response.status} with a body that is not JSON` });
  }
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
