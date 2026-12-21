type SessionVars = { jobState: string; jobClosed: boolean; ledgerPaidMinutes: number; sessionMinutes: number };

export const title = "Rental session minutes and expiry sweep";

export const state = (vars: SessionVars): string =>
  `${vars.jobState}, paid ${vars.ledgerPaidMinutes}m, session ${vars.sessionMinutes}m${vars.jobClosed ? " (closed)" : ""}`;

export const group = (vars: SessionVars): string =>
  vars.sessionMinutes > vars.ledgerPaidMinutes ? "inflated" : vars.jobClosed ? "closed" : "active";

export const colors = { inflated: "pink", closed: "teal", active: "blue" };

export const step = (action: string): string | null => {
  if (action === "ExtendFresh") return "agent pays to extend rental";
  if (action === "ExtendReplay") return "agent replays extend payment";
  if (action === "AgentStops") return "agent stops rental";
  if (action === "ExpirySweep") return "expiry sweep checks open job";
  return null;
};
