type CreditsVars = { pendingCost: number; settledCost: number };

export const title = "Concurrent Nosana credits float reservation";

export const state = (vars: CreditsVars): string =>
  `Committed ${vars.settledCost + vars.pendingCost} (pending ${vars.pendingCost}, settled ${vars.settledCost})`;

export const group = (vars: CreditsVars): string =>
  vars.settledCost + vars.pendingCost > 50 ? "overcommitted" : vars.settledCost > 0 ? "settled" : "idle";

export const colors = { overcommitted: "pink", settled: "teal", idle: "blue" };

export const step = (action: string): string | null => {
  if (action === "ReadCredits") return "request reads Nosana credits";
  if (action === "Reserve") return "request checks float and reserves or refuses";
  if (action === "SettleAndPost") return "request settles USDC and posts job";
  return null;
};
