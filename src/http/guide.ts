import { PAYMENT_REQUIRED_HEADER, PAYMENT_SIGNATURE_HEADER } from "../payment/facilitator.ts";

const REPOSITORY_URL = "https://github.com/Andy00L/nosana-x402-gateway";

export const PAYMENT_CHALLENGE_HINT = {
  protocol: "x402",
  x402_version: 2,
  what: "Payment is required to continue. This is an x402 challenge, not a charge: no money has moved yet.",
  how: `Sign a USDC transfer of accepts[0].amount to accepts[0].payTo on accepts[0].network, then send this exact request again with the signed x402 payment in the ${PAYMENT_SIGNATURE_HEADER} header. An x402 client library performs these steps for you. Sending the same paid request again returns the same receipt, never a second charge.`,
  payment_header: PAYMENT_SIGNATURE_HEADER,
  amount_units: "accepts[0].amount is USDC in atomic units (6 decimals): 1000000 = 1 USDC.",
} as const;

export const buildRentNextSteps = (deploymentId: string) => ({
  status: `GET /rent/${deploymentId} with header "Authorization: Bearer <session>" to poll status, endpoints, timeout_minutes and result.`,
  extend: `POST /rent/${deploymentId}/extend {"duration_minutes": N} with the session to add time (another x402 payment).`,
  stop: `POST /rent/${deploymentId}/stop with the session to end the rental.`,
  results:
    "If the job definition exposes a port, endpoints[] carries its live service URL (answers once status is RUNNING). Once the job ends, GET /rent/:id carries result.url, the job's output document on IPFS.",
});

export const buildServiceDescription = (x402Network: string, operatorMarkupPercent: number) => ({
  service: "nosana-x402-gateway",
  what: `Rent Nosana GPU compute by paying USDC over HTTP with the x402 protocol on ${x402Network}. No Nosana account, no NOS token and no Solana SDK are needed on the agent side.`,
  protocol: { name: "x402", version: 2, challenge_header: PAYMENT_REQUIRED_HEADER, payment_header: PAYMENT_SIGNATURE_HEADER },
  flow: [
    `1. GET /markets lists GPU tiers with the USD/hour price you pay and the current queue availability. The price is Nosana's market rate plus this gateway operator's ${operatorMarkupPercent}% markup, also on extensions.`,
    "2. POST /rent {market, duration_minutes (60 to 1440, Nosana's minimum for credit jobs is an hour), job_definition} answers 402 with x402 PaymentRequirements (amount, payTo) plus an availability block. A market with no idle GPU host is refused with 409 before any payment; add \"require_available\": false to pay anyway and wait for a host.",
    `3. Sign a USDC transfer for that amount and POST /rent again with the ${PAYMENT_SIGNATURE_HEADER} header: the gateway verifies, settles on Solana, posts the job and returns 200 with deployment_id, endpoints[], a session token and the settlement tx.`,
    "4. GET /rent/:id with the session polls status, endpoints, timeout_minutes and, once the job ends, result.",
    "5. POST /rent/:id/extend adds time (another payment); POST /rent/:id/stop ends the rental.",
  ],
  endpoints: {
    "GET /health": "liveness check, no auth.",
    "GET /markets": "GPU tiers with price and availability, no auth.",
    "POST /rent": "x402-paid: rent a GPU (answers 402 until paid).",
    "GET /rent/:id": "session-auth: deployment status, endpoints and timeout.",
    "POST /rent/:id/extend": "x402-paid and session-auth: add minutes.",
    "POST /rent/:id/stop": "session-auth: stop the rental.",
  },
  docs: REPOSITORY_URL,
});
