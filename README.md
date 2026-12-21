<p align="center">
  <img src="docs/assets/icon.svg" width="84" alt="nosana-x402-gateway icon">
</p>

<h1 align="center">nosana-x402-gateway</h1>

<p align="center">
  An HTTP 402 payment gateway written in Rust that lets any AI agent rent Nosana
  GPU compute by paying USDC on Solana: no Nosana account, no NOS token, no
  Solana SDK on the agent side. It prices each job from Nosana's live market
  rate, settles the USDC on chain, then posts the job on Nosana credits.
</p>

<p align="center">A single 6.9 MB native binary with zero runtime dependencies, formally verified with TLA+ and Kani.</p>

<p align="center">
  <img src="https://img.shields.io/badge/protocol-x402%20v2-6B4FA6" alt="protocol x402 v2">
  <img src="https://img.shields.io/badge/payments-USDC%20on%20Solana-9A5B13" alt="payments USDC on Solana">
  <img src="https://img.shields.io/badge/compute-Nosana%20credits%20API-25704F" alt="compute Nosana credits API">
  <img src="https://img.shields.io/badge/runtime-Rust%20native-1C1917" alt="runtime Rust native">
  <img src="https://img.shields.io/badge/verified-TLA%2B%20%26%20Kani-25704F" alt="verified TLA+ and Kani">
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

That run is from 2026-07-08, before the Bun and Rust rewrites. Links under
[Live on Solana mainnet](#live-on-solana-mainnet).

## Who needs what

| | Agent, the renter | Operator, who runs this gateway |
| --- | --- | --- |
| Account | none | a Nosana account with credits and an API key |
| Wallet | a Solana wallet holding USDC | a treasury wallet that receives the USDC |
| Software | any x402 client, or HTTP plus a signed USDC transfer | the compiled binary (6.9 MB) and a `.env` |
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

Prerequisites: Rust (1.85+ / edition 2024) to build the gateway binary. No
Nosana account is needed for quote-only mode. Bun is needed only for the dev
tests, benchmarks, and mock agent script.

```bash
git clone https://github.com/Andy00L/nosana-x402-gateway
cd nosana-x402-gateway
cargo build --release
cp .env.example .env
# Set TREASURY_WALLET_ADDRESS to a base58 pubkey you control, JWT_SECRET to
# `openssl rand -hex 32`, and NOSANA_X402_NETWORK=mainnet to browse real markets.
set -a && . ./.env && set +a
./target/release/nosana-x402-gateway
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
        GW->>Nos: pin job definition to IPFS (or hit pin cache)
    end
    GW->>GW: atomic credit-float check and reserve in SQLite
    GW->>Fac: settle (USDC moves on Solana)
    Fac-->>GW: transaction signature (or settlement_pending reconciled via Solana RPC)
    GW->>Nos: post job with persisted-epoch Idempotency-Key, retried on 5xx
    Nos-->>GW: job address
    GW-->>Agent: 200 (deployment id, service URLs, session JWT, tx signature)
```

Field by field, the four messages look like this:

<p align="center">
  <img src="docs/assets/payment-schema.svg" width="900" alt="The x402 rent exchange field by field: the POST /rent request body; the 402 response with x402 PaymentRequirements, an availability block and a hint; the paid retry carrying the PAYMENT-SIGNATURE header; and the 200 receipt with deployment_id, endpoints, a session JWT, the settlement tx, and next steps.">
</p>

- **Price.** Nosana's `usd_reward_per_hour` plus `OPERATOR_MARKUP_PERCENT`, prorated per minute with `u128` ceiling division in micro-USD. Credits coverage parses decimal USD directly to floored integer cents with no binary float multiplication drift. See [src/pricing.rs](src/pricing.rs).
- **Rentals run 60 to 1,440 minutes.** Nosana refuses credit jobs under an hour (`@nosana/api` 3.2.4 schema), so a shorter rental is refused before any money moves. Extensions start at one minute.
- **Quotes cost no upstream call.** Markets, queue depth, the facilitator's fee payer, and quote credits are cached with stale-while-revalidate and single-flight loading stamped at load start. `GET /health` and `GET /` serve pre-encoded static bytes, and `GET /markets` memoizes serialized JSON per cache generation. See [src/cache.rs](src/cache.rs) and [src/http.rs](src/http.rs).
- **Idle hosts only, by default.** Each market's queue is read from its on-chain account with a 5-byte slice per market (12.7 KB instead of 735 KB per read). A market with no idle GPU host is refused with 409, and an unreadable queue with 503, before any money moves; `"require_available": false` pays anyway and waits for a host. Replays of an already-recorded payment check the ledger before availability so an agent whose own job took the last idle host can always recover its receipt. See [src/chain.rs](src/chain.rs).
- **Concurrent credit float protection.** Before reserving a payment, the gateway records its monotonic `provision_epoch`, then atomically checks available credits minus both pending rows (`reserved`, `settlement_pending`, `settled`) and any jobs provisioned since `provision_epoch`. See [src/ledger.rs](src/ledger.rs).
- **Canonical payment keys and request binding.** Payment keys hash the decoded Solana transaction bytes so whitespace or wrapper changes around the same transaction never create duplicate rows or fake refunds. Each payment binds to a `request_hash` covering market, duration, and canonical job definition so cross-request substitution answers 409.
- **Automatic `settlement_pending` reconciliation.** If the facilitator answers `settlement_pending` with a broadcast transaction signature, the gateway records `settlement_pending` and polls Solana RPC `getSignatureStatuses` (Alpenglow finality is about 220 ms), fulfilling immediately when confirmed or marking `settle_rejected` if the transaction failed on-chain.
- **Persisted idempotency epoch.** Every job post carries `Idempotency-Key: nosana-x402:<key>:<epoch>`. When Nosana answers `IDEMPOTENCY_KEY_EXPIRED`, the incremented epoch persists to SQLite before retrying so crashes or sweeps never revert to epoch 0.
- **Authoritative sessions and closed stops.** Extend responses compute `timeout_minutes` from all provisioned ledger rows for that deployment, so replaying an extend payment never inflates session expiry. Stopping a job via `POST /rent/:id/stop` marks `job_closed_at` immediately.
- **Service URLs and validation.** Service URLs and `job_definition` validation run natively in Rust without `@nosana/types` or `@nosana/endpoints` at runtime, differential-tested against both packages in [test/differential.test.ts](test/differential.test.ts). See [src/endpoints.rs](src/endpoints.rs).
- **Graceful shutdown and cancellation safety.** Active checkouts run as detached tasks tracked by the gateway so a client disconnecting mid-settlement never aborts settlement or hangs retries; reconnecting retries coalesce onto the live checkout. On `SIGTERM` or `SIGINT`, the gateway finishes in-flight HTTP requests, drains detached checkouts, and waits for both independent background sweeps (`sweep_ledger` and `stop_expired_jobs`) to exit before closing SQLite. See [src/checkout.rs](src/checkout.rs) and [src/main.rs](src/main.rs).

### Formal verification (TLA+ and Kani)

Four TLA+ specifications model the concurrent state machines, checked by TLC alongside 9 mutation tests that must each violate their target rule, plus 7 Kani 0.68.0 MIR proofs directly on the compiled Rust code:

- [verification/payment/PaymentLifecycle.tla](verification/payment/PaymentLifecycle.tla): payment lifecycle across concurrency, crashes, `settlement_pending` reconciliation, non-atomic `SweepStarts`/`SweepFinishes`, and persisted `idempotency_epoch`.
- [verification/credits/CreditsFloat.tla](verification/credits/CreditsFloat.tla): concurrent distinct rentals against the shared credits float with monotonic `provision_epoch`.
- [verification/session/JobSessionExpiry.tla](verification/session/JobSessionExpiry.tla): ledger-authoritative session minutes on extend replays and immediate job closure on stop.
- [verification/shutdown/ShutdownAndSweeps.tla](verification/shutdown/ShutdownAndSweeps.tla): independent sweep tasks and SQLite close ordering under SIGTERM.
- [src/kani_proofs.rs](src/kani_proofs.rs): MIR proofs of ceiling division (`divide_rounding_up`), quote overflow freedom, integer cent credits coverage, GCRA bounds, terminal transition isolation, reconciliation conservation (`compute_reconciliation_from_array`), and 5-byte Solana queue decoding.

```mermaid
stateDiagram-v2
  s0: No payment yet
  s1: Payment reserved, settling
  s2: Payment refused, no money moved
  s3: Settle outcome unknown, reconcile on-chain
  s4: Settle pending on-chain
  s5: Paid, job not confirmed yet
  s6: Paid, job post failed, refund owed
  s7: Refunded
  s8: Paid, GPU job posted
  [*] --> s0
  s0 --> s1: the gateway reserves the payment header
  s1 --> s2: the facilitator refuses the transfer
  s1 --> s3: the facilitator answers 5xx or the connection drops
  s1 --> s4: the facilitator answers settlement_pending with a tx signature
  s1 --> s5: the facilitator settles the USDC transfer
  s4 --> s3: 180 s pass without on-chain confirmation
  s4 --> s5: Solana RPC confirms the pending transfer
  s4 --> s2: Solana RPC confirms the pending transfer failed
  s3 --> s7: the operator sends the USDC back
  s5 --> s6: Nosana refuses the job post
  s5 --> s8: Nosana confirms the job
  s6 --> s7: the operator sends the USDC back
  s1 --> s7: the operator refunds a stale reservation after checking the chain
  s5 --> s7: the operator refunds after 24 h with no job on Nosana
  s4 --> s7: the operator sends the USDC back
  classDef noMoney fill:#efece3,stroke:#736e64,color:#1c1917
  classDef moneyHeld fill:#f6ead6,stroke:#9a5b13,color:#1c1917
  classDef delivered fill:#e3efe8,stroke:#25704f,color:#1c1917
  classDef returned fill:#ebe6f4,stroke:#6b4fa6,color:#1c1917
  class s0,s2 noMoney
  class s4,s5,s6 moneyHeld
  class s8 delivered
  class s7 returned
```

## Performance and reliability

<p align="center">
  <img src="docs/assets/benchmarks.svg" width="920" alt="Benchmarks and verification summary: Rust binary 0.3.0 uses 8.8 MB peak RSS (4.4x less than Bun, 8.6x less than Hono), ships as a 6.9 MB binary with zero runtime dependencies, cuts 340 ms off paid extend, speeds up warm GET /markets 1.80x, and passes 4 TLA+ models with 9 mutants, 7 Kani MIR proofs, and 66 automated tests.">
</p>

Measured on 2026-12-20 on WSL2 (8 cores, busy host at load average 6.5 to 10.2)
by 5 alternating A/B runs per side of [dev/bench.ts](dev/bench.ts) against
[dev/fakeUpstreams.ts](dev/fakeUpstreams.ts) with zero errors across all 10 runs.

| Metric | Original (Hono/TS) | Bun rewrite (`4521448`, bundle) | Rust binary (`0.3.0`, median and range) |
| --- | --- | --- | --- |
| Startup | 564 ms | 141.7 ms (102.2 to 363.7) | 197.2 ms (61.3 to 517.3; inconclusive under host load) |
| RSS after startup | 39.5 MB | 31.1 MB (30.7 to 31.2) | 8.3 MB (8.1 to 8.4) |
| Peak RSS under load | 76.0 MB | 39.1 MB (39.0 to 39.1) | 8.8 MB (8.6 to 8.9) |
| `GET /health` (warm) | - | 0.37 ms (0.36 to 0.51) | 0.29 ms (0.21 to 0.34) |
| `GET /markets` (warm) | 1006 ms (cold) | 0.66 ms (0.52 to 0.76) | 0.37 ms (0.33 to 0.59) |
| `POST /rent` quote (warm, 402) | 538 ms | 0.71 ms (0.60 to 0.87) | 0.45 ms (0.36 to 0.58) |
| `POST /rent` paid (`latencyScale=1`) | 4300 ms | 3466 ms (3457 to 3522; 5.2 calls) | 3492 ms (3452 to 3584; 4.4 calls) |
| `POST /rent/:id/extend` paid | 4478 ms | 3798 ms (3760 to 3812) | 3458 ms (3450 to 3632) |
| `POST /rent/:id/stop` | 1306 ms | 1003 ms (1003 to 1003) | 1014 ms (1006 to 1075; includes durable close write) |
| Runtime artifact | 156 MB `node_modules` + Bun | 390 KB bundle + Bun | 6.9 MB binary, zero runtime deps |

Limiters: warm `GET /health` (0.29 ms) and `GET /markets` (0.37 ms) are bound by
the single-threaded Bun `fetch()` loopback client (~0.25 to 0.30 ms per serial
call). Paid `POST /rent` (3492 ms) is bound by upstream network RTT (425 ms
credits read, 1000 ms settle, 2000 ms job post = 3425 ms); the Rust binary cuts
340 ms off paid `extend` by parallelizing `getJob`, `verify`, and `creditsRead`,
skips repeat Pinata pins via the content-addressed pin cache (4.4 vs 5.2
upstream calls per rent), and cuts peak memory by 4.4x (8.8 MB vs 39.1 MB).

Bugs fixed and turned into property tests or formal counterexamples:

- Sweep-vs-refund overlap at the 24-hour boundary broke `NeverJobAndRefund` when a non-atomic sweep finished after `mark_refunded` unlocked. Fixed with a 5-minute cutoff margin before 24 h plus an RAII active-fulfillment guard serialized under the same mutex as the SQLite ledger.
- Replaying an `extend` payment with each newly returned session JWT inflated `timeout_minutes` and `exp` indefinitely. Fixed by reading total paid minutes from the ledger.
- Retrying a paid `POST /rent` after the agent's own job consumed the last idle GPU returned 409 instead of the receipt. Fixed by checking the ledger before market availability.
- Replaying a payment header with a different market, duration, or job definition returned 200 with the old deployment instead of 409. Fixed by binding each payment to a canonical `request_hash`.
- Concurrent distinct rentals overcommitted the operator's Nosana credits balance (and TLC caught a 5-step stale-snapshot race when an earlier job finished provisioning mid-check). Fixed with atomic pending-plus-post-epoch debit subtraction under the ledger lock.
- Whitespace or key-order variations around the same Solana transaction produced distinct payment keys and fake `settle_unknown` refunds. Fixed by hashing decoded transaction bytes and marking duplicate `tx_signature` collisions `settle_rejected`.
- `creditsCoverQuote(0.29, 290_000n, 0)` returned false from IEEE-754 multiplication drift (`0.29 * 100 == 28.999999999999996`), and huge finite floats threw `RangeError`. Fixed by decimal-to-cent integer parsing and explicit upper bounds.
- `keyEpoch` on `IDEMPOTENCY_KEY_EXPIRED` lived only in memory and reverted to `:0` after crashes. Fixed by persisting `idempotency_epoch` in SQLite.
- `SIGTERM` closed SQLite while background sweeps were running and blocked expiry sweeps behind ledger sweeps, and client disconnects mid-settlement could cancel checkouts or strand in-flight entries. Fixed by detached checkouts with live retry coalescing, independent sweep loops, and draining all of them before ledger drop.
- `TRUST_PROXY=1` read the client-spoofable leftmost `X-Forwarded-For` IP, rate-limiter capacity overflow called `.clear()`, and `POST /rent/:id/stop` left `job_closed_at` null. Fixed by reading the rightmost proxy-appended IP, evicting lowest-timestamp buckets, and marking stopped jobs closed immediately.
- Historical fixes preserved as tests: 60-minute credit-job floor, facilitator 5xx/drop as `settle_unknown`, `PAYMENT-REQUIRED` v2 header, USD vs cents credits balance, `Idempotency-Key` on job posts and stops, devnet fee-payer selection, and terminal-job extend refusal.

## API

| Route | Auth | Success | Failures |
| --- | --- | --- | --- |
| `POST /rent` | x402 payment | 200 deployment, endpoints, session, tx | 400 input, 402 payment, 404 market, 409 no idle host or substitution, 413 body > 128 KiB, 429 rate limit, 502 upstream, 503 credits or queue unreadable |
| `GET /rent/:id` | session JWT | 200 status, endpoints, timeout, result once ended | 401 session, 502 lookup |
| `POST /rent/:id/extend` | session JWT and x402 | 200 new timeout, new session | as `POST /rent`, plus 401 |
| `POST /rent/:id/stop` | session JWT | 200 `STOPPED` with Nosana's outcome | 401 session, 502 upstream |
| `GET /markets` | none | 200 markets with price, markup and availability | 429 rate limit, 502 upstream |
| `GET /` | none | 200 the flow in words, for an agent | none |
| `GET /health` | none | 200 | none |
| `GET /admin/ledger`, `GET /admin/refunds`, `POST /admin/refunds/:key/mark-refunded` | `x-admin-token` | reconciliation, refund worklist with `spl-token` commands, refund record | 401, 404 when `ADMIN_TOKEN` is unset |

## Live on Solana mainnet

The full rent, run, call the service, extend, stop loop ran on 2026-07-08, before
the Bun and Rust rewrites and before Nosana's one-hour minimum for credit jobs:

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

- **The Rust binary has not run on mainnet yet.** Every path above ran against the fake upstreams, with the real compiled binary and SQLite ledger, plus differential tests against `x402-solana`, `@nosana/endpoints`, `@nosana/types`, and `hono/jwt`. The next mainnet rental is the first.
- **Nosana's credit billing is measured, not documented.** Read on 2026-12-19 from `GET /credits/transactions` for four jobs: a job's start debits `usd_reward_per_hour` times its timeout, rounded up to $0.001, and its end refunds the unused time. The 10% `network_fee_percentage` every market lists is not billed on credit jobs, so the gateway does not add it. Top-ups carry a 2% fee, by card and by USDC.
- **Service URLs rest on an undocumented derivation.** It matches `@nosana/endpoints` 3.2.4 and worked on mainnet, but Nosana does not document it as a contract.
- **Refunds are recorded and tooled, not automated.** `GET /admin/refunds` gives a ready `spl-token transfer` command per refund; the operator signs. A settled payment becomes refundable only after its 24-hour retry window, once the operator confirms no job exists on Nosana.
- **Rate limiting is per address and in memory:** 60 requests a minute, reset by a restart. Set `TRUST_PROXY=1` behind a trusted reverse proxy to key on the rightmost `x-forwarded-for` entry.
- **The trust model is custodial.** The operator's wallet receives the USDC and the operator's credits pay for compute.

## Commands

| Command | What it does |
| --- | --- |
| `cargo build --release` | compile the stripped native binary at `target/release/nosana-x402-gateway` |
| `./target/release/nosana-x402-gateway` | run the gateway |
| `bun run check` | typecheck test/dev TS, run Rust unit/proptest suite, and run the 41 Bun E2E and differential tests |
| `TLA2TOOLS=/path/to/tla2tools.jar bun run check:payment` | run all 4 TLA+ models, 9 mutants, Bun tests, and coverage checks |
| `cargo kani` | run the 7 Kani MIR formal proofs directly on Rust source |
| `bun run bench` | measure every path against the fake upstreams |
| `bun run demo:agent` | the mock x402 agent; spends real USDC when `AGENT_WALLET_SECRET` is set |

## Repository layout

```
Cargo.toml         Rust package manifest and release profile
src/
  main.rs          entry: config, HTTP server, background cache warm-up, independent sweeps, graceful drain
  config.rs        environment validation, network constants, FAKE_UPSTREAMS_URL redirection
  http.rs          axum routes, static /health and /, memoized /markets, parallel extend, admin routes
  checkout.rs      payment checkout, settlement_pending polling, sweep resume, expired job stop
  ledger.rs        SQLite WAL+FULL ledger, migrations, partial indexes, atomic float check, active guard
  upstreams.rs     Nosana credits API, Pinata pin cache, x402 facilitator, persisted-epoch retries
  chain.rs         Solana RPC 5-byte market queue slice and getSignatureStatuses reconciliation
  pricing.rs       u128 micro-USD quotes and decimal-to-cent credits coverage
  endpoints.rs     base58 encoder, SHA-512 expose URL derivation, lean job_definition validator
  session.rs       fixed-header HS256 JWT signing and constant-time verification
  rate_limit.rs    GCRA limiter with lowest-timestamp capacity eviction and safe proxy IP parsing
  cache.rs         single-flight stale-while-revalidate cache and TTL pin cache
  kani_proofs.rs   Kani MIR bounded model-checking proofs
test/              Bun E2E tests and differential tests against x402-solana, @nosana/*, and hono/jwt
verification/      TLA+ specs (payment, credits, session, shutdown), views, and check.ts runner
dev/               fake upstreams, fixtures, and benchmark runner
scripts/           agent-demo.ts, the mock x402 agent for mainnet sign-off
skills/            nosana-deploy, an agent skill that rents Nosana GPUs with an API key
docs/              INTEGRATION.md, diagrams, mainnet evidence
```

## License

MIT. See [LICENSE](LICENSE).
