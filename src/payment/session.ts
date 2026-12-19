import { createHmac, timingSafeEqual } from "node:crypto";
import { type Result, ok, err } from "../lib/result.ts";
import { isRecord } from "../lib/requestJson.ts";

// After the paid time ends the session still answers status and stop calls.
export const SESSION_GRACE_SECONDS = 3600;

export interface RentSession {
  readonly deployment_id: string;
  readonly tx_signature: string;
  readonly payer: string | null;
  readonly started_at: number;
  readonly minutes: number;
  readonly iat: number;
  readonly exp: number;
}

export const sessionExpiry = (startedAtSeconds: number, totalMinutes: number): number =>
  startedAtSeconds + totalMinutes * 60 + SESSION_GRACE_SECONDS;

// RFC 7519 JWT with the header fixed to HS256: a token whose header differs in
// any byte is refused, so no algorithm can be chosen by the token.
const FIXED_HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");

const signPart = (signingInput: string, secret: string): Buffer =>
  createHmac("sha256", secret).update(signingInput).digest();

export const signSession = (
  claims: Omit<RentSession, "iat" | "exp">,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): string => {
  const payload: RentSession = { ...claims, iat: nowSeconds, exp: sessionExpiry(claims.started_at, claims.minutes) };
  const signingInput = `${FIXED_HEADER}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${signingInput}.${signPart(signingInput, secret).toString("base64url")}`;
};

const isWholeNumber = (value: unknown): value is number => Number.isInteger(value);

const readClaims = (payloadPart: string): RentSession | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const { deployment_id, tx_signature, payer, started_at, minutes, iat, exp } = parsed;
  if (
    typeof deployment_id !== "string" ||
    typeof tx_signature !== "string" ||
    !isWholeNumber(started_at) ||
    !isWholeNumber(minutes) ||
    !isWholeNumber(iat) ||
    !isWholeNumber(exp)
  ) {
    return null;
  }
  return { deployment_id, tx_signature, payer: typeof payer === "string" ? payer : null, started_at, minutes, iat, exp };
};

export const verifySession = (
  authorizationHeader: string | null,
  expectedDeploymentId: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Result<RentSession> => {
  if (!authorizationHeader?.startsWith("Bearer ")) {
    return err('missing session: send "Authorization: Bearer <session>" from the rent response');
  }
  const [headerPart, payloadPart, signaturePart, ...extraParts] = authorizationHeader.slice("Bearer ".length).split(".");
  if (headerPart !== FIXED_HEADER || payloadPart === undefined || signaturePart === undefined || extraParts.length > 0) {
    return err("session invalid or expired");
  }
  const expectedSignature = Buffer.from(signPart(`${headerPart}.${payloadPart}`, secret).toString("base64url"));
  const givenSignature = Buffer.from(signaturePart);
  if (givenSignature.length !== expectedSignature.length || !timingSafeEqual(givenSignature, expectedSignature)) {
    return err("session invalid or expired");
  }
  const claims = readClaims(payloadPart);
  if (!claims) {
    return err("session payload is malformed");
  }
  if (claims.exp <= nowSeconds) {
    return err("session invalid or expired");
  }
  if (claims.deployment_id !== expectedDeploymentId) {
    return err("session does not grant access to this deployment");
  }
  return ok(claims);
};
