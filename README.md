<p align="center">
  <img src="docs/assets/icon.svg" width="84" alt="nosana-x402-gateway icon">
</p>

<h1 align="center">nosana-x402-gateway</h1>

<p align="center">
  An HTTP 402 gateway that lets any AI agent rent Nosana GPU compute by paying
  USDC on Solana: no Nosana account, no NOS token, no Solana SDK on the agent
  side. It prices each job from Nosana's live market rate, settles the USDC on
  chain, then posts the job on Nosana credits.
</p>

<p align="center">A working proposal for native x402 support in Nosana, proven on mainnet.</p>

<p align="center">
  <img src="https://img.shields.io/badge/protocol-x402%20v2-6B4FA6" alt="protocol x402 v2">
  <img src="https://img.shields.io/badge/payments-USDC%20on%20Solana-9A5B13" alt="payments USDC on Solana">
  <img src="https://img.shields.io/badge/compute-Nosana%20credits%20API-25704F" alt="compute Nosana credits API">
  <img src="https://img.shields.io/badge/runtime-Bun%201.4-1C1917" alt="runtime Bun 1.4">
  <img src="https://img.shields.io/badge/payment%20flow-TLA%2B%20model%20checked-25704F" alt="payment flow TLA+ model checked">
  <img src="https://img.shields.io/badge/license-MIT-736E64" alt="license MIT">
</p>

<p align="center">
  <img src="docs/assets/flow.svg" width="920" alt="Architecture: an AI agent pays USDC over HTTP to the x402 gateway (this repo), which prices the job from Nosana's live markets, settles the payment on Solana through the PayAI facilitator, and posts the job on Nosana's existing credits API, which runs it on a GPU host.">
</p>

The violet block is this repo. Everything in green already exists in Nosana and
is untouched. Nosana's on-chain jobs program wants NOS and a signing wallet; the
credits API is USD-denominated and takes an API key, so the gateway posts jobs
there. Settling USDC straight into Nosana's own credit ledger, with no operator
in the middle, is the endgame: [docs/INTEGRATION.md](docs/INTEGRATION.md).

The whole loop, run against Nosana mainnet with the mock agent in
[scripts/agent-demo.ts](scripts/agent-demo.ts):

```console
$ bun run demo:agent        # AGENT_X402_NETWORK=solana, market nvidia-3060
PASS    discover markets         46 markets, using "nvidia-3060"
PASS    rent (pay 402)           deployment=2QBkNYeF... paid=0.003634 USD tx=4nVCqPSq...
PASS    poll until running       RUNNING, endpoint=https://42YDVK63....node.k8s.prd.nos.ci
PASS    hit deployment endpoint  HTTP 200 from https://42YDVK63....node.k8s.prd.nos.ci
PASS    extend (pay 402)         new timeout=10 minutes tx=2BJmQebi...
PASS    stop                     final status=COMPLETED
```

That run is from 2026-07-08, before the 2026-12-19 rewrite. Links under
[Live on Solana mainnet](#live-on-solana-mainnet).

## Who needs what

| | Agent, the renter | Operator, who runs this gateway |
| --- | --- | --- |
| Account | none | a Nosana account with credits and an API key |
| Wallet | a Solana wallet holding USDC | a treasury wallet that receives the USDC |
| Software | any x402 client, or HTTP plus a signed USDC transfer | Bun, this repository and a `.env` |
| Pays for each rental | the quoted USDC | Nosana's credits for the job |

The gateway reaches Nosana through the operator's `NOSANA_API_KEY` on Nosana's
credits API. Agents never see that key. Every job runs on the operator's
credits, and every payment lands in the operator's treasury. Anyone can run
their own gateway with their own key and wallet; nothing in the code is tied to
one operator.

The quote is Nosana's market rate plus the operator's markup,
`OPERATOR_MARKUP_PERCENT`, 10% by default, on rentals and extensions alike.
`GET /markets` shows both prices and the markup. The operator pays Nosana's
market rate for the minutes a job runs, a 2% fee on every credits top-up, and
PayAI's $0.00079 per payment once its 1,000 free settlements are used. At the
default markup the operator keeps about 5.6% of a one-hour `nvidia-3060` rental
($0.048) and about 7.1% of a $0.40 rental. When an agent stops a job early,
Nosana refunds the unused minutes to the operator's credits; the agent gets no
refund.

## Quickstart

Prerequisites: [Bun](https://bun.sh) 1.4 (built and tested on 1.4.3). No Nosana
account is needed for quote-only mode.

```bash
git clone https://github.com/Andy00L/nosana-x402-gateway
cd nosana-x402-gateway
bun install
cp .env.example .env
# Set TREASURY_WALLET_ADDRESS to a base58 pubkey you control, JWT_SECRET to
# `openssl rand -hex 32`, and NOSANA_X402_NETWORK=mainnet to browse real markets.
bun run dev
```

In another terminal:

```bash
curl -s localhost:3000/markets
curl -s -w "\nHTTP %{http_code}\n" -X POST localhost:3000/rent \
  -H "content-type: application/json" \
  -d '{"market":"nvidia-3060","duration_minutes":60,"job_definition":{"version":"0.1","type":"container","ops":[{"type":"container/run","id":"demo","args":{"image":"nginx"}}]}}'
```

The first call lists every market with its price per hour and queue. The second
answers `HTTP 402` with a `PAYMENT-REQUIRED` header and a body whose
`accepts[0].amount` is the price in USDC atomic units, or `HTTP 409` when the
market has no idle GPU host: pick a market whose `availability.status` is
`nodes_available`, or add `"require_available": false` to pay and wait.
Without `NOSANA_API_KEY` the gateway quotes but refuses every payment with 503
before any money moves.

For production, `bun run build` writes one file, `dist/gateway.js`, that runs
with `bun dist/gateway.js` and needs no `node_modules`.

## How it works

```mermaid
sequenceDiagram
    box rgba(154, 91, 19, 0.14) Paying agent
        participant Agent as AI agent
    end
    box rgba(107, 79, 166, 0.16) This gateway
        participant GW as nosana-x402-gateway
    end
    box rgba(115, 110, 100, 0.14) Solana settlement
        participant Fac as PayAI facilitator
    end
    box rgba(37, 112, 79, 0.14) Existing Nosana
        participant Nos as Nosana credits API
    end

    Agent->>GW: POST /rent (market, minutes, job definition)
    GW-->>Agent: 402 from cached prices and queues (amount, payTo, availability, hint)
    Agent->>GW: POST /rent with PAYMENT-SIGNATURE header
    par checks before any money moves
        GW->>Fac: verify payment
        GW->>Nos: read credits balance
        GW->>Nos: pin job definition to IPFS
    end
    GW->>GW: reserve payment key in SQLite (anti-replay)
    GW->>Fac: settle (USDC moves on Solana)
    Fac-->>GW: transaction signature
    GW->>Nos: post job with Idempotency-Key, retried on 5xx
    Nos-->>GW: job address
    GW-->>Agent: 200 (deployment id, service URLs, session JWT, tx signature)
```

Field by field, the four messages look like this:

<p align="center">
  <img src="docs/assets/payment-schema.svg" width="900" alt="The x402 rent exchange field by field: the POST /rent request body; the 402 response with x402 PaymentRequirements, an availability block and a hint; the paid retry carrying the PAYMENT-SIGNATURE header; and the 200 receipt with deployment_id, endpoints, a session JWT, the settlement tx, and next steps.">
</p>

- **Price.** Nosana's `usd_reward_per_hour` plus `OPERATOR_MARKUP_PERCENT`, prorated per minute with one integer ceiling division in micro-USD. No floating point touches money. The credits check compares the balance with what Nosana will debit, the base rate rounded up to $0.001. See [src/nosana/pricing.ts](src/nosana/pricing.ts).
- **Rentals run 60 to 1,440 minutes.** Nosana refuses credit jobs under an hour (`@nosana/api` 3.2.4 schema), so a shorter rental is refused before any money moves. Extensions start at one minute.
- **Quotes cost no upstream call.** Markets, queue depth, the facilitator's fee payer and the credits balance are cached, served stale while one shared refresh runs. See [src/lib/refreshingValue.ts](src/lib/refreshingValue.ts).
- **Idle hosts only, by default.** Each market's queue is read from its on-chain account with a 5-byte slice per market (12.7 KB instead of 735 KB per read). A market with no idle GPU host is refused with 409, and an unreadable queue with 503, before any money moves; `"require_available": false` pays anyway and waits for a host. See [src/nosana/chain.ts](src/nosana/chain.ts).
- **Settle before posting the job.** A GPU handout cannot be taken back, so the USDC settles first. See [src/payment/checkout.ts](src/payment/checkout.ts).
- **One job per payment.** Every job post carries an `Idempotency-Key` derived from the payment, so a retry after a lost answer returns the job that landed instead of posting a second one. See [src/nosana/api.ts](src/nosana/api.ts).
- **Replays return the receipt.** The same paid request sent again, or eight copies at once, get the same deployment with one settle and one job.
- **Service URLs.** The credits API returns no endpoint, so the gateway derives each exposed port's URL the way `@nosana/endpoints` 3.2.4 does. A differential test checks the two agree. See [src/nosana/endpoints.ts](src/nosana/endpoints.ts).
- **Results.** Once the job ends, `GET /rent/:id` carries `result.url`, the job's output document on Nosana's IPFS gateway.
- **Stops land.** A stop that Nosana answers 5xx or drops is sent again under one `Idempotency-Key`. Every 10 minutes the gateway stops its own jobs still running an hour past their timeout, so a job whose host died does not hold credits.
- **Sessions.** Each rental returns an HS256 JWT bound to one deployment, expiring at rental start plus paid minutes plus one hour. See [src/payment/session.ts](src/payment/session.ts).

### Every payment ends in one ledger state

TLC checked this chart against the model in
[verification/payment/PaymentLifecycle.tla](verification/payment/PaymentLifecycle.tla),
with concurrent copies of one payment, process crashes and restarts.

```mermaid
stateDiagram-v2
  s0: No payment yet
  s1: Payment reserved, settling
  s2: Payment refused, no money moved
  s3: Settle outcome unknown, reconcile on-chain
  s4: Paid, job not confirmed yet
  s5: Paid, job post failed, refund owed
  s6: Refunded
  s7: Paid, GPU job posted
  [*] --> s0
  s0 --> s1: the gateway reserves the payment header
  s1 --> s2: the facilitator refuses the transfer
  s1 --> s3: the facilitator answers 5xx or the connection drops
  s1 --> s4: the facilitator settles the USDC transfer
  s4 --> s7: Nosana confirms the job
  s4 --> s5: Nosana refuses the job post
  s3 --> s6: the operator sends the USDC back
  s5 --> s6: the operator sends the USDC back
  s1 --> s6: the operator refunds a stale reservation after checking the chain
  s4 --> s6: the operator refunds after 24 h with no job on Nosana
  classDef noMoney fill:#efece3,stroke:#736e64,color:#1c1917
  classDef moneyHeld fill:#f6ead6,stroke:#9a5b13,color:#1c1917
  classDef delivered fill:#e3efe8,stroke:#25704f,color:#1c1917
  classDef returned fill:#ebe6f4,stroke:#6b4fa6,color:#1c1917
  class s0,s2 noMoney
  class s4,s5 moneyHeld
  class s7 delivered
  class s6 returned
```

Neutral, no money moved; amber, money held; green, compute delivered; violet,
money returned. The two uncolored states may or may not hold money: the gateway
keeps them owed until the operator checks the chain. A payment stuck in
"Paid, job not confirmed yet" is retried by a sweep every 60 s, under the same
`Idempotency-Key`, for 24 hours.

The model checks five rules in every order of steps: at most one job per
payment, no job without a settled payment, money that may have moved is never
recorded as refused, a payment whose job exists is never refunded, and a payment
is refunded at most once. `bun run check:payment` runs the model, the code
before the rewrite (where two rules break), six broken variants that each must
break their rule, and the test suite, in about 12 seconds.

## Performance and reliability

Measured on 2026-12-19 by [dev/bench.ts](dev/bench.ts) against
[dev/fakeUpstreams.ts](dev/fakeUpstreams.ts), which replays upstream latencies
measured from the dev machine (settle, verify, job calls and pin are estimates).

| Path | Before the rewrite | After | Upstream calls |
| --- | --- | --- | --- |
| Quote (`POST /rent`, unpaid) | 538 ms | 0.34 ms | 2.05 to 0 |
| `GET /markets`, first call | 1006 ms | 601 ms | 2 to 0 |
| Paid rent | 4300 ms | 3453 ms | 6.2 to 5.2 |
| Paid extend | 4478 ms | 3772 ms | 7 to 5 |
| Stop | 1306 ms | 1002 ms | 2 to 1 |
| Startup, source | 564 ms | 123 ms | |
| Memory after start, bundle | 39.5 MB | 31.3 MB | |
| Peak memory, bundle | 76 MB | 40.4 MB | |
| Bundle size | 598 KB | 387 KB | |

The paid paths wait on upstreams: a paid rent's critical path of upstream calls
(credits read 425 ms, settle 1000 ms, job post 2000 ms) is 3,425 ms of its 3,453 ms.

Bugs the rewrite fixed, each with a test or a model counterexample:

- A rental under 60 minutes took the agent's USDC, then Nosana refused the job: credit jobs need a timeout of at least 3,600 s. Every such rental left a refund owed.
- A facilitator 5xx or dropped connection during settle was recorded as "refused, no money moved", because `x402-solana` 2.0.4 reports both as `success: false`. A transfer that landed was never owed back.
- A job post whose answer was lost marked the payment "refund owed" while the job ran: the agent could get the GPU and the refund.
- Job posts carried no `Idempotency-Key`, so a retry could post a second job.
- `x402-solana` 2.0.4 picks the mainnet fee payer on devnet.
- The session expiry drifted after the second extend.
- Paying to extend a job that had already ended was recorded as delivered.
- The settle timeout (60 s) was shorter than PayAI's settle budget (100 s).
- A deploy's SIGTERM killed payments mid-settle; the gateway now finishes in-flight requests first.

## API

| Route | Auth | Success | Failures |
| --- | --- | --- | --- |
| `POST /rent` | x402 payment | 200 deployment, endpoints, session, tx | 400 input, 402 payment, 404 market, 409 no idle host or replay, 429 rate limit, 502 upstream, 503 credits or queue unreadable |
| `GET /rent/:id` | session JWT | 200 status, endpoints, timeout, result once ended | 401 session, 502 lookup |
| `POST /rent/:id/extend` | session JWT and x402 | 200 new timeout, new session | as `POST /rent`, plus 401 |
| `POST /rent/:id/stop` | session JWT | 200 `STOPPED` with Nosana's outcome | 401 session, 502 upstream |
| `GET /markets` | none | 200 markets with price, markup and availability | 429 rate limit, 502 upstream |
| `GET /` | none | 200 the flow in words, for an agent | none |
| `GET /health` | none | 200 | none |
| `GET /admin/ledger`, `GET /admin/refunds`, `POST /admin/refunds/:key/mark-refunded` | `x-admin-token` | reconciliation, refund worklist with `spl-token` commands, refund record | 401, 404 when `ADMIN_TOKEN` is unset |

## Live on Solana mainnet

The full rent, run, call the service, extend, stop loop ran on 2026-07-08, before
the rewrite and before Nosana's one-hour minimum for credit jobs:

| Step | Result | Proof |
| --- | --- | --- |
| Rent, pay 402 | 0.003634 USDC settled | tx [4nVCqPSq](https://solscan.io/tx/4nVCqPSq28qcVcbBCYEK84DfKThMdy5JGeofW9r3dMrDprLjS8j6NQBtabR3GewiXtRMpttKUtrHeYJwubTPJ3TE) |
| Post the job on credits | job posted, reached RUNNING | job [2QBkNYeF](https://solscan.io/account/2QBkNYeFY7wrfai5M7Wassy3mymTokFZTuAPiFCkU175) |
| Call the rented service | HTTP 200 from the derived URL | `https://42YDVK63cc1kb2PBQ2NFPzEdFGiyqtaG4z29J1Kybsru.node.k8s.prd.nos.ci` |
| Extend, second payment | timeout 5 to 10 minutes | tx [2BJmQebi](https://solscan.io/tx/2BJmQebiZ6Snk6dzbycDva2yawh6RFxapimirc5nqyPJHsyfhFSr1H6w4FNFjf8qbRdPAf9mZU3eEGirHF4zQFVw) |
| Stop | final status COMPLETED | [full run transcript](docs/evidence/2026-07-08-mainnet-signoff.txt) |

Payment [66rz5eLo](https://solscan.io/tx/66rz5eLoQb1viiX1t8LHKcRyRGqZYb6nfyMuAvi3U92L6AfNRskYMcLS7M35XRxEhBUMtmmk5p6soxALpGt7Ehg6)
settled but its job post failed. The gateway answered 502 with the signature and
recorded a refund owed.

## What is real and what is not

- **The rewrite has not run on mainnet yet.** Every path above ran against the fake upstreams, with the real gateway process and ledger. The next mainnet rental is the first.
- **Nosana's credit billing is measured, not documented.** Read on 2026-12-19 from `GET /credits/transactions` for four jobs: a job's start debits `usd_reward_per_hour` times its timeout, rounded up to $0.001, and its end refunds the unused time. The 10% `network_fee_percentage` every market lists is not billed on credit jobs, so the gateway does not add it. Top-ups carry a 2% fee, by card and by USDC. Each rental logs the amount charged next to the cost Nosana reports, so a billing change shows in the logs.
- **Service URLs rest on an undocumented derivation.** It matches `@nosana/endpoints` 3.2.4 and worked on mainnet, but Nosana does not document it as a contract.
- **Refunds are recorded and tooled, not automated.** `GET /admin/refunds` gives a ready `spl-token transfer` command per refund; the operator signs. A settled payment becomes refundable only after its 24-hour retry window, once the operator confirms no job exists on Nosana.
- **Rate limiting is per address and in memory:** 60 requests a minute, reset by a restart. Set `TRUST_PROXY=1` behind a reverse proxy.
- **The trust model is custodial.** The operator's wallet receives the USDC and the operator's credits pay for compute.

## Commands

| Command | What it does |
| --- | --- |
| `bun run dev` | run the gateway from source, restarting on change |
| `bun run build`, then `bun run start` | bundle to `dist/gateway.js` and run it |
| `bun run check` | typecheck and run the 60 tests |
| `TLA2TOOLS=<path to tla2tools.jar> bun run check:payment` | model-check the payment flow and run the tests |
| `bun run bench` | measure every path against the fake upstreams |
| `bun run demo:agent` | the mock x402 agent; spends real USDC when `AGENT_WALLET_SECRET` is set |

## Repository layout

```
src/
  main.ts          entry: config, start, cache warm-up, 60 s ledger sweep, graceful stop
  gateway.ts       wires the services into Bun.serve
  config.ts        environment and network constants, refused at startup when wrong
  http/            routes, admin routes, rate limiter, agent guide text
  payment/         checkout, SQLite ledger, facilitator client, session JWT
  nosana/          credits API client, pricing, on-chain queues, service URLs
  lib/             Result type, fetch with timeout, cached values, base58
test/              unit, property and end-to-end tests against the fake upstreams
verification/      TLA+ model of the payment flow and its check script
dev/               fake upstreams, fetch redirect preload, benchmark
scripts/           agent-demo.ts, the mock x402 agent for the mainnet sign-off
skills/            nosana-deploy, an agent skill that rents Nosana GPUs with an API key
docs/              INTEGRATION.md, diagrams, mainnet evidence
```

## License

MIT. See [LICENSE](LICENSE).
