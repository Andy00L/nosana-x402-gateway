---------------------------- MODULE ShutdownAndSweeps ----------------------------
(* Gateway graceful shutdown across HTTP requests, independent ledger and
   expiry sweeps, and SQLite ledger lifetime (src/main.rs).
   Fixed = TRUE starts both sweeps independently and waits for both sweep tasks
   before closing SQLite; Fixed = FALSE blocks expiry behind ledger and closes
   SQLite as soon as HTTP stops. *)
EXTENDS Naturals

CONSTANTS Fixed

VARIABLES
  httpActive, ledgerSweep, expirySweep, stopping,
  ledgerOpen, wroteAfterClose, expiryEverRan

vars == <<httpActive, ledgerSweep, expirySweep, stopping,
          ledgerOpen, wroteAfterClose, expiryEverRan>>

Init ==
  /\ httpActive = TRUE
  /\ ledgerSweep = "running"
  /\ expirySweep = IF Fixed THEN "running" ELSE "waiting_for_ledger"
  /\ stopping = FALSE
  /\ ledgerOpen = TRUE
  /\ wroteAfterClose = FALSE
  /\ expiryEverRan = FALSE

HttpFinishes ==
  /\ httpActive /\ httpActive' = FALSE
  /\ UNCHANGED <<ledgerSweep, expirySweep, stopping, ledgerOpen, wroteAfterClose, expiryEverRan>>

LedgerSweepWrites ==
  /\ ledgerSweep = "running"
  /\ wroteAfterClose' = (wroteAfterClose \/ ~ledgerOpen)
  /\ ledgerSweep' = IF stopping THEN "stopped" ELSE "idle"
  /\ expirySweep' = IF ~Fixed /\ expirySweep = "waiting_for_ledger" THEN "running" ELSE expirySweep
  /\ UNCHANGED <<httpActive, stopping, ledgerOpen, expiryEverRan>>

LedgerSweepStarts ==
  /\ ledgerSweep = "idle" /\ ~stopping
  /\ ledgerSweep' = "running"
  /\ UNCHANGED <<httpActive, expirySweep, stopping, ledgerOpen, wroteAfterClose, expiryEverRan>>

ExpirySweepRuns ==
  /\ expirySweep = "running"
  /\ expiryEverRan' = TRUE
  /\ wroteAfterClose' = (wroteAfterClose \/ ~ledgerOpen)
  /\ expirySweep' = IF stopping THEN "stopped" ELSE "idle"
  /\ UNCHANGED <<httpActive, ledgerSweep, stopping, ledgerOpen>>

ExpirySweepStarts ==
  /\ expirySweep = "idle" /\ ~stopping
  /\ expirySweep' = "running"
  /\ UNCHANGED <<httpActive, ledgerSweep, stopping, ledgerOpen, wroteAfterClose, expiryEverRan>>

ReceiveSigterm ==
  /\ ~stopping /\ stopping' = TRUE
  /\ ledgerSweep' = IF ledgerSweep = "idle" THEN "stopped" ELSE ledgerSweep
  /\ expirySweep' = IF expirySweep \in {"idle", "waiting_for_ledger"} THEN "stopped" ELSE expirySweep
  /\ UNCHANGED <<httpActive, ledgerOpen, wroteAfterClose, expiryEverRan>>

CloseLedger ==
  /\ stopping /\ ledgerOpen /\ ~httpActive
  /\ (Fixed => (ledgerSweep = "stopped" /\ expirySweep = "stopped"))
  /\ ledgerOpen' = FALSE
  /\ UNCHANGED <<httpActive, ledgerSweep, expirySweep, stopping, wroteAfterClose, expiryEverRan>>

Done ==
  /\ ~ledgerOpen /\ ledgerSweep = "stopped" /\ expirySweep = "stopped"
  /\ UNCHANGED vars

Next ==
  \/ HttpFinishes \/ LedgerSweepWrites \/ LedgerSweepStarts
  \/ ExpirySweepRuns \/ ExpirySweepStarts
  \/ ReceiveSigterm \/ CloseLedger \/ Done

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ ledgerSweep \in {"running", "idle", "stopped"}
  /\ expirySweep \in {"waiting_for_ledger", "running", "idle", "stopped"}
  /\ httpActive \in BOOLEAN /\ stopping \in BOOLEAN /\ ledgerOpen \in BOOLEAN

NoWriteAfterClose == ~wroteAfterClose
==================================================================================
