---------------------------- MODULE PaymentLifecycle ----------------------------
(* One x402 payment header, sent by several concurrent requests, through the
   gateway's checkout (src/payment/checkout.ts) and ledger
   (src/payment/ledger.ts), with process crashes, restarts, the ledger sweep
   (resumeSettledPayments) and an operator who refunds owed rows through
   /admin/refunds. Fixed = FALSE models the code before the 2026-12-19 rewrite. *)
EXTENDS Naturals

CONSTANTS Requests, MaxCrashes, Fixed

Statuses == {"none", "reserved", "settled", "provisioned", "provision_failed",
             "settle_unknown", "settle_rejected", "refunded"}
InFlight == {"start", "verified", "settling", "fulfilling"}

VARIABLES row, pc, moneyMoved, jobs, keyHasJob, alive, crashes, refunds, resumeWindowOpen
vars == <<row, pc, moneyMoved, jobs, keyHasJob, alive, crashes, refunds, resumeWindowOpen>>

Init ==
  /\ row = "none"
  /\ pc = [request \in Requests |-> "idle"]
  /\ moneyMoved = FALSE
  /\ jobs = 0
  /\ keyHasJob = FALSE
  /\ alive = TRUE
  /\ crashes = 0
  /\ refunds = 0
  /\ resumeWindowOpen = TRUE

SetPc(request, step) == pc' = [pc EXCEPT ![request] = step]
NoneInFlight(step) == \A request \in Requests : pc[request] # step

\* An agent sends (or re-sends) the paid request with the same payment header.
AgentSends(request) ==
  /\ alive /\ pc[request] \in {"idle", "done", "lost"}
  /\ SetPc(request, "start")
  /\ UNCHANGED <<row, moneyMoved, jobs, keyHasJob, alive, crashes, refunds, resumeWindowOpen>>

\* checkout: a header the ledger already holds is answered from the ledger.
\* verify, credits and pin happen here too; none of them moves money.
GatewayChecksLedger(request) ==
  /\ alive /\ pc[request] = "start"
  /\ SetPc(request, IF row = "none" THEN "verified" ELSE "done")
  /\ UNCHANGED <<row, moneyMoved, jobs, keyHasJob, alive, crashes, refunds, resumeWindowOpen>>

\* ledger.reserve: INSERT OR IGNORE is the atomic check-and-set.
GatewayReserves(request) ==
  /\ alive /\ pc[request] = "verified"
  /\ IF row = "none"
       THEN row' = "reserved" /\ SetPc(request, "settling")
       ELSE UNCHANGED row /\ SetPc(request, "done")
  /\ UNCHANGED <<moneyMoved, jobs, keyHasJob, alive, crashes, refunds, resumeWindowOpen>>

SettleStep(request) == alive /\ pc[request] = "settling" /\ row = "reserved"

FacilitatorSettles(request) ==
  /\ SettleStep(request)
  /\ moneyMoved' = TRUE /\ row' = "settled" /\ SetPc(request, "fulfilling")
  /\ UNCHANGED <<jobs, keyHasJob, alive, crashes, refunds, resumeWindowOpen>>

FacilitatorRejects(request) ==
  /\ SettleStep(request)
  /\ row' = "settle_rejected" /\ SetPc(request, "done")
  /\ UNCHANGED <<moneyMoved, jobs, keyHasJob, alive, crashes, refunds, resumeWindowOpen>>

\* The facilitator answers 5xx or the connection drops; the transfer may or may
\* not have been broadcast. x402-solana 2.0.4 reported both as success:false.
FacilitatorFailsAfterBroadcast(request) ==
  /\ SettleStep(request)
  /\ \E broadcast \in BOOLEAN :
       /\ moneyMoved' = (moneyMoved \/ broadcast)
       /\ row' = IF Fixed THEN "settle_unknown" ELSE "settle_rejected"
  /\ SetPc(request, "done")
  /\ UNCHANGED <<jobs, keyHasJob, alive, crashes, refunds, resumeWindowOpen>>

\* One job post (fulfillSettledPayment). "lost" means the post landed and the
\* answer never arrived. With Fixed the post carries an Idempotency-Key, so a
\* post under a key that already has a job returns that job.
PostOutcome(answer) ==
  LET landed == answer \in {"ok", "lost"}
      newJob == landed /\ ~(Fixed /\ keyHasJob)
  IN /\ jobs' = jobs + (IF newJob THEN 1 ELSE 0)
     /\ keyHasJob' = (keyHasJob \/ landed)

Answers == IF Fixed /\ keyHasJob THEN {"ok", "lost"} ELSE {"ok", "lost", "fatal"}

GatewayPostsJob(request) ==
  /\ alive /\ pc[request] = "fulfilling" /\ row = "settled"
  /\ \E answer \in Answers :
       /\ PostOutcome(answer)
       /\ CASE answer = "ok" -> row' = "provisioned" /\ SetPc(request, "done")
            [] answer = "fatal" -> row' = "provision_failed" /\ SetPc(request, "done")
            [] answer = "lost" /\ Fixed -> UNCHANGED <<row, pc>>
            [] answer = "lost" /\ ~Fixed -> row' = "provision_failed" /\ SetPc(request, "done")
  /\ UNCHANGED <<moneyMoved, alive, crashes, refunds, resumeWindowOpen>>

\* The retry deadline passes with no final answer: the row stays settled for
\* the sweep (Fixed only; the old code made one attempt).
GatewayGivesUpForNow(request) ==
  /\ Fixed /\ alive /\ pc[request] = "fulfilling"
  /\ SetPc(request, "done")
  /\ UNCHANGED <<row, moneyMoved, jobs, keyHasJob, alive, crashes, refunds, resumeWindowOpen>>

\* A crash kills every in-flight request; a settle already sent may still land.
GatewayCrashes ==
  /\ alive /\ crashes < MaxCrashes
  /\ alive' = FALSE /\ crashes' = crashes + 1
  /\ pc' = [request \in Requests |-> IF pc[request] \in InFlight THEN "lost" ELSE pc[request]]
  /\ \E broadcast \in BOOLEAN :
       moneyMoved' = (moneyMoved \/ (broadcast /\ \E request \in Requests : pc[request] = "settling"))
  /\ UNCHANGED <<row, jobs, keyHasJob, refunds, resumeWindowOpen>>

GatewayRestarts ==
  /\ ~alive /\ alive' = TRUE
  /\ UNCHANGED <<row, pc, moneyMoved, jobs, keyHasJob, crashes, refunds, resumeWindowOpen>>

\* resumeSettledPayments: rows settled more than RESUME_AFTER_SECONDS ago (so no
\* request is still fulfilling them) and less than SETTLED_RESUME_WINDOW_SECONDS ago.
SweepResumes ==
  /\ Fixed /\ alive /\ resumeWindowOpen /\ row = "settled" /\ NoneInFlight("fulfilling")
  /\ \E answer \in Answers :
       /\ PostOutcome(answer)
       /\ row' = CASE answer = "ok" -> "provisioned" [] answer = "fatal" -> "provision_failed" [] OTHER -> row
  /\ UNCHANGED <<pc, moneyMoved, alive, crashes, refunds, resumeWindowOpen>>

ResumeWindowCloses ==
  /\ resumeWindowOpen /\ resumeWindowOpen' = FALSE
  /\ UNCHANGED <<row, pc, moneyMoved, jobs, keyHasJob, alive, crashes, refunds>>

\* The operator checks the chain, sends USDC back and marks the row refunded.
\* With Fixed, ledger.markRefunded accepts a settled row only once the resume
\* window has closed, and /admin/refunds tells the operator to confirm on Nosana
\* that no job landed for it first (the ~keyHasJob conjunct). A stale
\* reservation qualifies once no settle is in flight.
Refundable ==
  \/ row \in {"provision_failed", "settle_unknown"}
  \/ row = "settled" /\ (IF Fixed THEN ~resumeWindowOpen /\ NoneInFlight("fulfilling") /\ ~keyHasJob ELSE TRUE)
  \/ row = "reserved" /\ NoneInFlight("settling")

OperatorRefunds ==
  /\ alive /\ moneyMoved /\ Refundable
  /\ row' = "refunded" /\ refunds' = refunds + 1
  /\ UNCHANGED <<pc, moneyMoved, jobs, keyHasJob, alive, crashes, resumeWindowOpen>>

Next ==
  \/ \E request \in Requests :
       \/ AgentSends(request) \/ GatewayChecksLedger(request) \/ GatewayReserves(request)
       \/ FacilitatorSettles(request) \/ FacilitatorRejects(request) \/ FacilitatorFailsAfterBroadcast(request)
       \/ GatewayPostsJob(request) \/ GatewayGivesUpForNow(request)
  \/ GatewayCrashes \/ GatewayRestarts \/ SweepResumes \/ ResumeWindowCloses \/ OperatorRefunds

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ row \in Statuses /\ jobs \in 0..3 /\ refunds \in 0..2
  /\ pc \in [Requests -> {"idle", "done", "lost"} \union InFlight]

\* Rules the gateway promises.
AtMostOneJob == jobs <= 1
NoJobWithoutPayment == jobs > 0 => moneyMoved
PaidMoneyStaysOwedOrDelivered == moneyMoved => row \notin {"none", "settle_rejected"}
NeverJobAndRefund == ~(jobs > 0 /\ refunds > 0)
AtMostOneRefund == refunds <= 1
==================================================================================
