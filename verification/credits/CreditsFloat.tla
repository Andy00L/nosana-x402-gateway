---------------------------- MODULE CreditsFloat ----------------------------
(* Concurrent distinct paid rentals sharing one operator Nosana credits float
   (src/checkout.rs + src/ledger.rs reserve_if_credits_cover).
   Fixed = TRUE records the monotonic ledger epoch before calling Nosana's
   credits API, then subtracts BOTH pending rows AND any job provisioned after
   that epoch under the ledger lock.
   Fixed = FALSE omits pending/post-read debit tracking (old check-then-act). *)
EXTENDS Naturals, FiniteSets

CONSTANTS Requests, InitialCredits, Floor, JobCost, Fixed

VARIABLES
  pc, observedCredits, readEpoch,
  provisionEpoch, provisionedAtEpoch,
  pendingCost, settledCost

vars == <<pc, observedCredits, readEpoch,
          provisionEpoch, provisionedAtEpoch,
          pendingCost, settledCost>>

Init ==
  /\ pc = [request \in Requests |-> "idle"]
  /\ observedCredits = [request \in Requests |-> 0]
  /\ readEpoch = [request \in Requests |-> 0]
  /\ provisionEpoch = 0
  /\ provisionedAtEpoch = [request \in Requests |-> 0]
  /\ pendingCost = 0
  /\ settledCost = 0

ReadCredits(request) ==
  /\ pc[request] = "idle"
  /\ readEpoch' = [readEpoch EXCEPT ![request] = provisionEpoch]
  /\ observedCredits' = [observedCredits EXCEPT ![request] = InitialCredits - settledCost]
  /\ pc' = [pc EXCEPT ![request] = "checked"]
  /\ UNCHANGED <<provisionEpoch, provisionedAtEpoch, pendingCost, settledCost>>

UnobservedProvisionedCount(epoch) ==
  Cardinality({req \in Requests : provisionedAtEpoch[req] > epoch})

Reserve(request) ==
  /\ pc[request] = "checked"
  /\ LET unobserved == UnobservedProvisionedCount(readEpoch[request]) * JobCost
         deduction == IF Fixed THEN pendingCost + unobserved ELSE 0
         effectiveAvail == IF observedCredits[request] >= deduction
                           THEN observedCredits[request] - deduction
                           ELSE 0
     IN IF effectiveAvail >= JobCost + Floor
          THEN /\ pc' = [pc EXCEPT ![request] = "reserved"]
               /\ pendingCost' = pendingCost + JobCost
          ELSE /\ pc' = [pc EXCEPT ![request] = "refused"]
               /\ UNCHANGED pendingCost
  /\ UNCHANGED <<observedCredits, readEpoch, provisionEpoch, provisionedAtEpoch, settledCost>>

SettleAndPost(request) ==
  /\ pc[request] = "reserved"
  /\ pc' = [pc EXCEPT ![request] = "provisioned"]
  /\ provisionEpoch' = provisionEpoch + 1
  /\ provisionedAtEpoch' = [provisionedAtEpoch EXCEPT ![request] = provisionEpoch + 1]
  /\ pendingCost' = pendingCost - JobCost
  /\ settledCost' = settledCost + JobCost
  /\ UNCHANGED <<observedCredits, readEpoch>>

Done ==
  /\ \A request \in Requests : pc[request] \in {"provisioned", "refused"}
  /\ UNCHANGED vars

Next ==
  \/ \E request \in Requests : ReadCredits(request) \/ Reserve(request) \/ SettleAndPost(request)
  \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ pc \in [Requests -> {"idle", "checked", "reserved", "provisioned", "refused"}]
  /\ pendingCost \in 0..(3 * JobCost)
  /\ settledCost \in 0..(3 * JobCost)
  /\ provisionEpoch \in 0..3

CreditsNeverOvercommitted == settledCost + pendingCost + Floor <= InitialCredits
=============================================================================
