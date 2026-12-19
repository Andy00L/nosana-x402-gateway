import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import * as fc from "fast-check";
import { verify as verifyWithHono } from "hono/jwt";
import { SESSION_GRACE_SECONDS, sessionExpiry, signSession, verifySession } from "../src/payment/session.ts";

const SECRET = "k".repeat(64);
const NOW = Math.floor(Date.now() / 1000);
const claimsArbitrary = fc.record({
  deployment_id: fc.string({ minLength: 1, maxLength: 44 }),
  tx_signature: fc.string({ minLength: 1, maxLength: 88 }),
  payer: fc.option(fc.string({ maxLength: 44 }), { nil: null }),
  started_at: fc.integer({ min: NOW - 1000, max: NOW }),
  minutes: fc.integer({ min: 1, max: 100_000 }),
});

test("a signed session verifies, and hono/jwt reads the same claims", async () => {
  await fc.assert(
    fc.asyncProperty(claimsArbitrary, async (claims) => {
      const token = signSession(claims, SECRET, NOW);
      const verified = verifySession(`Bearer ${token}`, claims.deployment_id, SECRET, NOW);
      expect(verified.ok && verified.value).toMatchObject(claims);
      expect(await verifyWithHono(token, SECRET, "HS256")).toMatchObject({ ...claims, iat: NOW });
    }),
    { numRuns: 200 },
  );
});

test("changing any character of a session token makes it invalid", () => {
  fc.assert(
    fc.property(claimsArbitrary, fc.nat(), fc.constantFrom(..."ABCabc012-_."), (claims, position, replacement) => {
      const token = signSession(claims, SECRET, NOW);
      const index = position % token.length;
      fc.pre(token[index] !== replacement);
      const tampered = token.slice(0, index) + replacement + token.slice(index + 1);
      expect(verifySession(`Bearer ${tampered}`, claims.deployment_id, SECRET, NOW).ok).toBe(false);
    }),
    { numRuns: 1000 },
  );
});

test("a token signed under another algorithm header is refused even with a valid MAC", () => {
  for (const header of [{ alg: "none", typ: "JWT" }, { alg: "HS512", typ: "JWT" }, { typ: "JWT", alg: "HS256" }]) {
    const payload = { deployment_id: "dep", tx_signature: "tx", payer: null, started_at: NOW, minutes: 5, iat: NOW, exp: NOW + 9999 };
    const signingInput = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
    const mac = createHmac("sha256", SECRET).update(signingInput).digest("base64url");
    expect(verifySession(`Bearer ${signingInput}.${mac}`, "dep", SECRET, NOW).ok).toBe(false);
    expect(verifySession(`Bearer ${signingInput}.`, "dep", SECRET, NOW).ok).toBe(false);
  }
});

test("after any sequence of extends the session expires at rental start + paid minutes + grace (audit M3)", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 1440 }),
      fc.array(fc.record({ delaySeconds: fc.integer({ min: 0, max: 7200 }), addedMinutes: fc.integer({ min: 1, max: 1440 }) }), { maxLength: 6 }),
      (rentMinutes, extensions) => {
        let nowSeconds = NOW;
        let token = signSession({ deployment_id: "dep", tx_signature: "tx0", payer: null, started_at: NOW, minutes: rentMinutes }, SECRET, nowSeconds);
        let paidMinutes = rentMinutes;
        for (const extension of extensions) {
          nowSeconds += extension.delaySeconds;
          const session = verifySession(`Bearer ${token}`, "dep", SECRET, NOW);
          if (!session.ok) {
            throw new Error(session.reason);
          }
          paidMinutes += extension.addedMinutes;
          token = signSession({ ...session.value, tx_signature: "txN", minutes: session.value.minutes + extension.addedMinutes }, SECRET, nowSeconds);
        }
        const finalSession = verifySession(`Bearer ${token}`, "dep", SECRET, NOW);
        expect(finalSession.ok && finalSession.value.exp).toBe(NOW + paidMinutes * 60 + SESSION_GRACE_SECONDS);
        expect(finalSession.ok && finalSession.value.exp).toBe(sessionExpiry(NOW, paidMinutes));
      },
    ),
  );
});

test("expired sessions and sessions for another deployment are refused", () => {
  const token = signSession({ deployment_id: "dep", tx_signature: "tx", payer: null, started_at: NOW, minutes: 1 }, SECRET, NOW);
  const expiry = sessionExpiry(NOW, 1);
  expect(verifySession(`Bearer ${token}`, "dep", SECRET, expiry - 1).ok).toBe(true);
  expect(verifySession(`Bearer ${token}`, "dep", SECRET, expiry).ok).toBe(false);
  expect(verifySession(`Bearer ${token}`, "other", SECRET, NOW).ok).toBe(false);
  expect(verifySession(token, "dep", SECRET, NOW).ok).toBe(false);
  expect(verifySession(`Bearer ${token}`, "dep", "x".repeat(64), NOW).ok).toBe(false);
});
