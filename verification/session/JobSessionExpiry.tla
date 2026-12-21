---------------------------- MODULE JobSessionExpiry ----------------------------
(* Job lifecycle, session minutes on rent/extend/replay, and expiry sweep
   (src/http.rs + src/checkout.rs + src/ledger.rs).
   Fixed = TRUE reads authoritative paid minutes from the ledger and marks
   stopped jobs closed; Fixed = FALSE adds minutes to the caller's JWT on
   replay and leaves stopped jobs open for the expiry sweep. *)
EXTENDS Naturals

CONSTANTS RentMinutes, ExtendMinutes, MaxReplays, Fixed

VARIABLES
  jobState, ledgerPaidMinutes, sessionMinutes,
  extendPaid, replaysDone, jobClosed, elapsedMinutes, sweepPolledClosed

vars == <<jobState, ledgerPaidMinutes, sessionMinutes,
          extendPaid, replaysDone, jobClosed, elapsedMinutes, sweepPolledClosed>>

Init ==
  /\ jobState = "RUNNING"
  /\ ledgerPaidMinutes = RentMinutes
  /\ sessionMinutes = RentMinutes
  /\ extendPaid = FALSE
  /\ replaysDone = 0
  /\ jobClosed = FALSE
  /\ elapsedMinutes = 0
  /\ sweepPolledClosed = FALSE

ExtendFresh ==
  /\ jobState = "RUNNING" /\ ~extendPaid
  /\ extendPaid' = TRUE
  /\ ledgerPaidMinutes' = ledgerPaidMinutes + ExtendMinutes
  /\ sessionMinutes' = IF Fixed THEN ledgerPaidMinutes + ExtendMinutes ELSE sessionMinutes + ExtendMinutes
  /\ UNCHANGED <<jobState, replaysDone, jobClosed, elapsedMinutes, sweepPolledClosed>>

ExtendReplay ==
  /\ extendPaid /\ replaysDone < MaxReplays
  /\ replaysDone' = replaysDone + 1
  /\ sessionMinutes' = IF Fixed THEN ledgerPaidMinutes ELSE sessionMinutes + ExtendMinutes
  /\ UNCHANGED <<jobState, ledgerPaidMinutes, extendPaid, jobClosed, elapsedMinutes, sweepPolledClosed>>

AgentStops ==
  /\ jobState = "RUNNING"
  /\ jobState' = "STOPPED"
  /\ jobClosed' = IF Fixed THEN TRUE ELSE jobClosed
  /\ UNCHANGED <<ledgerPaidMinutes, sessionMinutes, extendPaid, replaysDone, elapsedMinutes, sweepPolledClosed>>

TimePasses ==
  /\ elapsedMinutes < RentMinutes + ExtendMinutes + 120
  /\ elapsedMinutes' = elapsedMinutes + 60
  /\ UNCHANGED <<jobState, ledgerPaidMinutes, sessionMinutes, extendPaid, replaysDone, jobClosed, sweepPolledClosed>>

ExpirySweep ==
  /\ ~jobClosed
  /\ IF jobState = "STOPPED"
       THEN sweepPolledClosed' = TRUE /\ jobClosed' = TRUE /\ UNCHANGED jobState
       ELSE IF elapsedMinutes >= ledgerPaidMinutes + 60
              THEN jobState' = "STOPPED" /\ jobClosed' = TRUE /\ UNCHANGED sweepPolledClosed
              ELSE UNCHANGED <<jobState, jobClosed, sweepPolledClosed>>
  /\ UNCHANGED <<ledgerPaidMinutes, sessionMinutes, extendPaid, replaysDone, elapsedMinutes>>

Done ==
  /\ jobState = "STOPPED" /\ jobClosed
  /\ UNCHANGED vars

Next ==
  \/ ExtendFresh \/ ExtendReplay \/ AgentStops \/ TimePasses \/ ExpirySweep \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ jobState \in {"RUNNING", "STOPPED"}
  /\ jobClosed \in BOOLEAN
  /\ sweepPolledClosed \in BOOLEAN

ReplayNeverInflatesSession == sessionMinutes <= ledgerPaidMinutes
StoppedJobNotPolled == ~sweepPolledClosed
NoPrematureExpiryStop == jobState = "STOPPED" => (jobClosed \/ elapsedMinutes >= ledgerPaidMinutes + 60)
=================================================================================
