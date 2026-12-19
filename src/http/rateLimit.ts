export interface RateDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export const REQUESTS_PER_WINDOW = 60;
export const RATE_WINDOW_MS = 60_000;
export const MAX_TRACKED_CLIENTS = 10_000;

// Generic cell rate algorithm (ITU-T I.371): one number per client, the time
// its allowance is next fully spent.
export const createRateLimiter = (
  requestsPerWindow = REQUESTS_PER_WINDOW,
  windowMs = RATE_WINDOW_MS,
  maxTrackedClients = MAX_TRACKED_CLIENTS,
) => {
  const intervalMs = windowMs / requestsPerWindow;
  const allowanceSpentAtByClient = new Map<string, number>();

  const forgetIdleClients = (nowMs: number): void => {
    for (const [clientKey, spentAtMs] of allowanceSpentAtByClient) {
      if (spentAtMs <= nowMs) {
        allowanceSpentAtByClient.delete(clientKey);
      }
    }
    if (allowanceSpentAtByClient.size >= maxTrackedClients) {
      allowanceSpentAtByClient.clear();
    }
  };

  return {
    trackedClients: () => allowanceSpentAtByClient.size,
    check: (clientKey: string, nowMs = Date.now()): RateDecision => {
      const nextSpentAtMs = Math.max(allowanceSpentAtByClient.get(clientKey) ?? nowMs, nowMs) + intervalMs;
      if (nextSpentAtMs - nowMs > windowMs) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((nextSpentAtMs - windowMs - nowMs) / 1000)) };
      }
      if (!allowanceSpentAtByClient.has(clientKey) && allowanceSpentAtByClient.size >= maxTrackedClients) {
        forgetIdleClients(nowMs);
      }
      allowanceSpentAtByClient.set(clientKey, nextSpentAtMs);
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
};

export type RateLimiter = ReturnType<typeof createRateLimiter>;
