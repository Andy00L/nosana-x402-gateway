type ShutdownVars = { stopping: boolean; ledgerOpen: boolean; ledgerSweep: string; expirySweep: string; wroteAfterClose: boolean };

export const title = "Graceful shutdown of HTTP server, sweeps, and SQLite ledger";

export const state = (vars: ShutdownVars): string => {
  if (vars.wroteAfterClose) return "Corrupted: wrote after SQLite closed";
  if (!vars.ledgerOpen) return "Stopped cleanly, SQLite closed";
  if (vars.stopping) return `Draining (ledger ${vars.ledgerSweep}, expiry ${vars.expirySweep})`;
  return "Running";
};

export const group = (vars: ShutdownVars): string =>
  vars.wroteAfterClose ? "broken" : !vars.ledgerOpen ? "closed" : vars.stopping ? "draining" : "running";

export const colors = { broken: "pink", closed: "teal", draining: "orange", running: "blue" };

export const step = (action: string): string | null => {
  if (action === "ReceiveSigterm") return "process receives SIGTERM";
  if (action === "HttpFinishes") return "in-flight HTTP requests finish";
  if (action === "LedgerSweepWrites") return "ledger sweep writes to SQLite";
  if (action === "ExpirySweepRuns") return "expiry sweep checks open jobs";
  if (action === "CloseLedger") return "SQLite ledger closes";
  return null;
};
