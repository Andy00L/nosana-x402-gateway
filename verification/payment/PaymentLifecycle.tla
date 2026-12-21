---------------------------- MODULE PaymentLifecycle ----------------------------
(* One x402 payment header, sent by several concurrent requests, through the
   Rust gateway's checkout (src/checkout.rs), ledger (src/ledger.rs), chain
   reconciliation (src/chain.rs), and admin refunds (src/http.rs), with process
   crashes, restarts, non-atomic sweep fulfillment (SweepStarts + SweepFinishes),
   persisted idempotency_epoch, and settlement_pending on-chain reconciliation.
   Fixed = FALSE models the pre-rewrite bugs (atomic-only sweep assumption,
   unpersisted keyEpoch, swallowed settle errors). *)
EXTENDS Naturals

CONSTANTS Requests, MaxCrashes, Fixed

Statuses == {"none", "reserved", "settlement_pending", "settled", "provisioned",
             "provision_failed", "settle_unknown", "settle_rejected", "refunded"}
InFlight == {"start", "verified", "settling", "polling_pending", "fulfilling"}

VARIABLES
  row, pc, moneyMoved, chainFailed, jobs, keyHasJob,
  keyEpoch, persistedEpoch, activeFulfill,
  alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen

vars == <<row, pc, moneyMoved, chainFailed, jobs, keyHasJob,
          keyEpoch, persistedEpoch, activeFulfill,
          alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

Init ==
  /\ row = "none"
  /\ pc = [request \in Requests |-> "idle"]
  /\ moneyMoved = FALSE
  /\ chainFailed = FALSE
  /\ jobs = 0
  /\ keyHasJob = FALSE
  /\ keyEpoch = 0
  /\ persistedEpoch = 0
  /\ activeFulfill = FALSE
  /\ alive = TRUE
  /\ crashes = 0
  /\ refunds = 0
  /\ resumeCutoffOpen = TRUE
  /\ resumeWindowOpen = TRUE

SetPc(request, step) == pc' = [pc EXCEPT ![request] = step]
NoneInFlight(step) == \A request \in Requests : pc[request] # step

AgentSends(request) ==
  /\ alive /\ pc[request] \in {"idle", "done", "lost"}
  /\ SetPc(request, "start")
  /\ UNCHANGED <<row, moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

GatewayChecksLedger(request) ==
  /\ alive /\ pc[request] = "start"
  /\ SetPc(request, IF row = "none" THEN "verified" ELSE "done")
  /\ UNCHANGED <<row, moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

GatewayReserves(request) ==
  /\ alive /\ pc[request] = "verified"
  /\ IF row = "none"
       THEN row' = "reserved" /\ SetPc(request, "settling")
       ELSE UNCHANGED row /\ SetPc(request, "done")
  /\ UNCHANGED <<moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

SettleStep(request) == alive /\ pc[request] = "settling" /\ row = "reserved"

FacilitatorSettles(request) ==
  /\ SettleStep(request)
  /\ moneyMoved' = TRUE /\ row' = "settled" /\ SetPc(request, "fulfilling")
  /\ UNCHANGED <<chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

FacilitatorRejects(request) ==
  /\ SettleStep(request)
  /\ row' = "settle_rejected" /\ SetPc(request, "done")
  /\ UNCHANGED <<moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

\* x402 v2 settlement_pending with a broadcast Solana tx signature.
FacilitatorPending(request) ==
  /\ Fixed /\ SettleStep(request)
  /\ row' = "settlement_pending"
  /\ SetPc(request, "polling_pending")
  /\ UNCHANGED <<moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

ChainConfirmsPending ==
  /\ Fixed /\ alive /\ row = "settlement_pending"
  /\ moneyMoved' = TRUE
  /\ row' = "settled"
  /\ pc' = [request \in Requests |-> IF pc[request] = "polling_pending" THEN "fulfilling" ELSE pc[request]]
  /\ UNCHANGED <<chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

ChainFailsPending ==
  /\ Fixed /\ alive /\ row = "settlement_pending" /\ ~moneyMoved
  /\ chainFailed' = TRUE
  /\ row' = "settle_rejected"
  /\ pc' = [request \in Requests |-> IF pc[request] = "polling_pending" THEN "done" ELSE pc[request]]
  /\ UNCHANGED <<moneyMoved, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

PendingExpiresToUnknown ==
  /\ Fixed /\ alive /\ row = "settlement_pending"
  /\ \E broadcast \in BOOLEAN : moneyMoved' = (moneyMoved \/ broadcast)
  /\ row' = "settle_unknown"
  /\ pc' = [request \in Requests |-> IF pc[request] = "polling_pending" THEN "done" ELSE pc[request]]
  /\ UNCHANGED <<chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

FacilitatorFailsAfterBroadcast(request) ==
  /\ SettleStep(request)
  /\ \E broadcast \in BOOLEAN :
       /\ moneyMoved' = (moneyMoved \/ broadcast)
       /\ row' = IF Fixed THEN "settle_unknown" ELSE "settle_rejected"
  /\ SetPc(request, "done")
  /\ UNCHANGED <<chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

\* One job post under idempotency_epoch. If Nosana returns IDEMPOTENCY_KEY_EXPIRED,
\* epoch bumps from 0 to 1. With Fixed, persistedEpoch stores it in SQLite so retries
\* never revert to 0 and post a second job.
BumpEpochOnExpired(request) ==
  /\ alive /\ pc[request] = "fulfilling" /\ row = "settled" /\ ~keyHasJob /\ keyEpoch = 0
  /\ keyEpoch' = 1
  /\ persistedEpoch' = IF Fixed THEN 1 ELSE persistedEpoch
  /\ UNCHANGED <<row, pc, moneyMoved, chainFailed, jobs, keyHasJob,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

PostOutcome(answer, usedEpoch) ==
  LET landed == answer \in {"ok", "lost"}
      sameKeyAsLanded == Fixed /\ keyHasJob /\ (usedEpoch = keyEpoch)
      newJob == landed /\ ~sameKeyAsLanded
  IN /\ jobs' = jobs + (IF newJob THEN 1 ELSE 0)
     /\ keyHasJob' = (keyHasJob \/ landed)

Answers == IF Fixed /\ keyHasJob THEN {"ok", "lost"} ELSE {"ok", "lost", "fatal"}

GatewayPostsJob(request) ==
  /\ alive /\ pc[request] = "fulfilling" /\ row = "settled" /\ ~activeFulfill
  /\ \E answer \in Answers :
       /\ PostOutcome(answer, keyEpoch)
       /\ CASE answer = "ok" -> row' = "provisioned" /\ SetPc(request, "done")
            [] answer = "fatal" -> row' = "provision_failed" /\ SetPc(request, "done")
            [] answer = "lost" /\ Fixed -> UNCHANGED <<row, pc>>
            [] answer = "lost" /\ ~Fixed -> row' = "provision_failed" /\ SetPc(request, "done")
  /\ UNCHANGED <<moneyMoved, chainFailed, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

GatewayGivesUpForNow(request) ==
  /\ Fixed /\ alive /\ pc[request] = "fulfilling"
  /\ SetPc(request, "done")
  /\ UNCHANGED <<row, moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

GatewayCrashes ==
  /\ alive /\ crashes < MaxCrashes
  /\ alive' = FALSE /\ crashes' = crashes + 1
  /\ activeFulfill' = FALSE
  /\ pc' = [request \in Requests |-> IF pc[request] \in InFlight THEN "lost" ELSE pc[request]]
  /\ \E broadcast \in BOOLEAN :
       moneyMoved' = (moneyMoved \/ (broadcast /\ \E request \in Requests : pc[request] \in {"settling", "polling_pending"}))
  /\ UNCHANGED <<row, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 refunds, resumeCutoffOpen, resumeWindowOpen>>

GatewayRestarts ==
  /\ ~alive /\ alive' = TRUE
  /\ UNCHANGED <<row, pc, moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

\* Non-atomic sweep: SweepStarts acquires the activeFulfill guard while resumeCutoffOpen is TRUE.
\* SweepFinishes runs after Nosana answers (which may occur after resumeCutoffOpen turns FALSE).
SweepStarts ==
  /\ Fixed /\ alive /\ row = "settled" /\ ~activeFulfill /\ NoneInFlight("fulfilling")
  /\ (IF Fixed THEN resumeCutoffOpen ELSE resumeWindowOpen)
  /\ activeFulfill' = TRUE
  /\ UNCHANGED <<row, pc, moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

SweepFinishes ==
  /\ Fixed /\ alive /\ activeFulfill
  /\ activeFulfill' = FALSE
  /\ \E answer \in Answers :
       /\ PostOutcome(answer, persistedEpoch)
       /\ row' = IF row = "settled"
                 THEN CASE answer = "ok" -> "provisioned"
                      [] answer = "fatal" -> "provision_failed"
                      [] OTHER -> row
                 ELSE row
  /\ UNCHANGED <<pc, moneyMoved, chainFailed, keyEpoch, persistedEpoch,
                 alive, crashes, refunds, resumeCutoffOpen, resumeWindowOpen>>

\* 23h 55m passes: sweep stops picking up new rows 5 minutes before mark_refunded opens at 24h.
ResumeCutoffCloses ==
  /\ resumeCutoffOpen /\ resumeCutoffOpen' = FALSE
  /\ UNCHANGED <<row, pc, moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeWindowOpen>>

ResumeWindowCloses ==
  /\ ~resumeCutoffOpen /\ resumeWindowOpen /\ resumeWindowOpen' = FALSE
  /\ UNCHANGED <<row, pc, moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, refunds, resumeCutoffOpen>>

Refundable ==
  \/ row \in {"provision_failed", "settle_unknown"}
  \/ row = "settled" /\ (IF Fixed THEN ~resumeWindowOpen /\ ~activeFulfill /\ NoneInFlight("fulfilling") /\ ~keyHasJob ELSE TRUE)
  \/ row = "reserved" /\ NoneInFlight("settling")
  \/ row = "settlement_pending" /\ ~resumeWindowOpen /\ NoneInFlight("polling_pending")

OperatorRefunds ==
  /\ alive /\ moneyMoved /\ Refundable
  /\ row' = "refunded" /\ refunds' = refunds + 1
  /\ UNCHANGED <<pc, moneyMoved, chainFailed, jobs, keyHasJob, keyEpoch, persistedEpoch,
                 activeFulfill, alive, crashes, resumeCutoffOpen, resumeWindowOpen>>

Next ==
  \/ \E request \in Requests :
       \/ AgentSends(request) \/ GatewayChecksLedger(request) \/ GatewayReserves(request)
       \/ FacilitatorSettles(request) \/ FacilitatorRejects(request)
       \/ FacilitatorPending(request) \/ FacilitatorFailsAfterBroadcast(request)
       \/ BumpEpochOnExpired(request) \/ GatewayPostsJob(request) \/ GatewayGivesUpForNow(request)
  \/ ChainConfirmsPending \/ ChainFailsPending \/ PendingExpiresToUnknown
  \/ GatewayCrashes \/ GatewayRestarts
  \/ SweepStarts \/ SweepFinishes \/ ResumeCutoffCloses \/ ResumeWindowCloses
  \/ OperatorRefunds

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ row \in Statuses /\ jobs \in 0..3 /\ refunds \in 0..2
  /\ keyEpoch \in 0..1 /\ persistedEpoch \in 0..1
  /\ activeFulfill \in BOOLEAN
  /\ pc \in [Requests -> {"idle", "done", "lost"} \union InFlight]

AtMostOneJob == jobs <= 1
NoJobWithoutPayment == jobs > 0 => moneyMoved
PaidMoneyStaysOwedOrDelivered == moneyMoved => row \notin {"none", "settle_rejected"}
NeverJobAndRefund == ~(jobs > 0 /\ refunds > 0)
AtMostOneRefund == refunds <= 1
==================================================================================
