import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { createRateLimiter } from "../src/http/rateLimit.ts";

const LIMIT = 6;
const WINDOW_MS = 60_000;

const requestStream = fc.array(
  fc.record({ client: fc.constantFrom("a", "b", "c"), gapMs: fc.integer({ min: 0, max: 20_000 }) }),
  { maxLength: 200 },
);

test("no client ever gets more than the burst at once or twice the limit in any window", () => {
  fc.assert(
    fc.property(requestStream, (requests) => {
      const limiter = createRateLimiter(LIMIT, WINDOW_MS);
      const allowedTimesByClient = new Map<string, number[]>();
      let nowMs = 1_000_000;
      for (const request of requests) {
        nowMs += request.gapMs;
        if (limiter.check(request.client, nowMs).allowed) {
          allowedTimesByClient.set(request.client, [...(allowedTimesByClient.get(request.client) ?? []), nowMs]);
        }
      }
      for (const allowedTimes of allowedTimesByClient.values()) {
        for (const windowStart of allowedTimes) {
          const inWindow = allowedTimes.filter((time) => time >= windowStart && time < windowStart + WINDOW_MS).length;
          expect(inWindow).toBeLessThanOrEqual(2 * LIMIT - 1);
          expect(allowedTimes.filter((time) => time === windowStart).length).toBeLessThanOrEqual(LIMIT);
        }
      }
    }),
  );
});

test("a fresh client may burst exactly the limit, then waits one interval", () => {
  const limiter = createRateLimiter(LIMIT, WINDOW_MS);
  const decisions = Array.from({ length: LIMIT + 1 }, () => limiter.check("agent", 0));
  expect(decisions.filter((decision) => decision.allowed)).toHaveLength(LIMIT);
  expect(decisions.at(-1)).toEqual({ allowed: false, retryAfterSeconds: 10 });
  expect(limiter.check("agent", WINDOW_MS / LIMIT).allowed).toBe(true);
});

test("tracked clients never exceed the memory ceiling", () => {
  fc.assert(
    fc.property(fc.array(fc.tuple(fc.string({ maxLength: 6 }), fc.integer({ min: 0, max: 5_000 })), { maxLength: 400 }), (requests) => {
      const limiter = createRateLimiter(LIMIT, WINDOW_MS, 20);
      let nowMs = 0;
      for (const [client, gapMs] of requests) {
        nowMs += gapMs;
        limiter.check(client, nowMs);
        expect(limiter.trackedClients()).toBeLessThanOrEqual(20);
      }
    }),
  );
});
