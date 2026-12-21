# Integration spec: native x402 on Nosana

For the Nosana team. What the gateway proves, exactly where it touches Nosana
today, the three ways to adopt it, how Nosana bills a credits-rail renter, and
the one confirmation only Nosana can give. Everything here is verifiable against the code in this repository and the
mainnet transactions in the [README](../README.md#live-on-solana-mainnet).

## What is proven

An AI agent holding only USDC, speaking only HTTP, rented Nosana GPU compute on
mainnet with zero changes to Nosana's stack: rent (402 paid, tx `4nVCqPSq`),
reach RUNNING, HTTP 200 from the job's service URL, extend (second payment, tx
`2BJmQebi`), stop. Raw transcript:
[evidence/2026-07-08-mainnet-signoff.txt](evidence/2026-07-08-mainnet-signoff.txt).
The failure paths are equally exercised: a replayed payment returns the
original receipt, a settled payment whose job post fails is recorded as a refund
owed with its tx (one such case on chain: tx `66rz5eLo`). The gateway was
rewritten in Rust on 2026-12-20 as a single 6.9 MB binary with zero runtime
dependencies, verified against fake upstreams, four TLA+ models, seven Kani MIR
proofs, and differential tests against `x402-solana`, `@nosana/endpoints`,
`@nosana/types`, and `hono/jwt`, not yet on mainnet.

## Where the gateway touches Nosana today

Five read or call surfaces, all public or API-key based, none modified. The
gateway calls them over plain HTTP; it no longer depends on `@nosana/kit`.

| Touchpoint | Call | Used for |
| --- | --- | --- |
| Markets API | `GET /markets/` on host-manager | live `usd_reward_per_hour` |
| On-chain markets | `getProgramAccounts` on the jobs program, sliced to 5 bytes per market | queue depth: idle hosts vs waiting jobs; a market with no idle host is refused before payment unless the agent sends `require_available: false` |
| Credits API | `GET /credits/balance`, `POST /jobs/list`, `/jobs/{address}/extend`, `/jobs/{address}/stop` on client-manager with a `nos_` key and an `Idempotency-Key` | posting jobs (at least 3,600 s, Nosana's credit-job minimum) and their lifecycle, at most one job per payment; stops are retried under one key |
| Indexer | `GET /jobs/{address}` | job state, start, timeout, definition and result CID for status, extend, results and the expiry sweep |
| Expose hash | the derivation of `@nosana/endpoints` 3.2.4, reimplemented and differential-tested | each exposed port's `https://<hash>.node.k8s.prd.nos.ci` URL |

Everything else (x402 handshake, settle-before-provision ordering, replay
ledger, refund records, session JWTs, availability disclosure) lives in the
gateway and moves with it.

## Three adoption paths

1. **Third party operates it (works today).** An operator runs the gateway
   with their own treasury wallet and credits account. Custodial: the operator
   holds the USDC and fronts the credits. No Nosana work required. This is the
   deployed state of this repository.
2. **Nosana operates it (works today, small step).** Same code, run by Nosana,
   payTo is a Nosana treasury and the credits account is internal. Custody
   collapses into Nosana; agents get an official x402 endpoint. Work: hosting
   plus key management, nothing in client-manager changes.
3. **Native (the endgame).** client-manager answers unpaid job posts with the
   402 (price from the same market rate it already charges), verifies and
   settles through a facilitator, and books the settled USDC straight into the
   credits ledger it already owns. No middleman balance at all. The gateway is
   then the reference implementation and its client contract (`GET /`, the 402
   `hint` and `availability` blocks, the receipt shape) is already
   agent-tested. Work: one paid route plus a ledger credit entry; the x402
   verify and settle calls are two HTTP requests to a facilitator.

## How Nosana bills a credits-rail renter

On-chain job accounts price at 1.1x the base rate: `job_price_per_second`
over `reward_per_second` is 1.1 on all 16 markets checked on 2026-07-08,
matching `network_fee_percentage` of 10. The credits ledger does not charge
that fee. Read on 2026-12-19 from `GET /credits/transactions` for four jobs, a
job's start debits `usd_reward_per_hour` times its timeout, rounded up to
$0.001, and its end refunds the unused time at the same rate. Top-ups carry a
2% fee, by card and by USDC. This answers ticket 1744, unless Nosana plans to
bill the network fee on credit jobs later.

The gateway therefore quotes the base rate plus the operator's own markup,
`OPERATOR_MARKUP_PERCENT`, 10% by default, and checks the credits balance
against the base-rate debit. Each rental logs the amount charged next to the
cost the credits API reports, so a billing change shows in the logs.

## The confirmation only Nosana can give

**Is the expose-hash derivation a contract?** The credits API returns no
endpoint field, so the gateway derives service URLs with the same
`getExposeIdHash(opIndex, port, jobAddress)` that nosana-cli uses, verified
working on mainnet. If Nosana confirms the derivation and the
`node.k8s.prd.nos.ci` ingress as stable, this is settled; the cleaner fix is
returning endpoints from the jobs API itself.

Two smaller asks, non-blocking: dashboard-issued keys that authorize against
the devnet client-manager (devnet testing currently requires mainnet), and a
documented way to fetch job results by job id over plain HTTP so the loop needs
no SDK anywhere.

## What was deliberately left out

Automated refunds (records only: paying out from a hot wallet deserves its own
security review) and any multi-token support beyond USDC. Each is listed honestly in the README's
[What is real and what is not](../README.md#what-is-real-and-what-is-not).

## Contact

Open an issue on https://github.com/Andy00L/nosana-x402-gateway.
