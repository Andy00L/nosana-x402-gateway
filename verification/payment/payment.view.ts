const STATUS_LABELS: Record<string, string> = {
  none: "No payment yet",
  reserved: "Payment reserved, settling",
  settled: "Paid, job not confirmed yet",
  provisioned: "Paid, GPU job posted",
  provision_failed: "Paid, job post failed: refund owed",
  settle_unknown: "Settle outcome unknown: reconcile on-chain",
  settle_rejected: "Payment refused, no money moved",
  refunded: "Refunded",
};

type ModelVars = { row: string; moneyMoved: boolean; jobs: number };

const describeJobPost = ({ from, to }: { from: ModelVars; to: ModelVars }): string =>
  to.row === "provisioned"
    ? "Nosana confirms the job"
    : to.jobs > from.jobs
      ? "the job post lands but its answer is lost"
      : "Nosana refuses the job post";

const STEP_LABELS: Record<string, (stepEnds: { from: ModelVars; to: ModelVars }) => string> = {
  AgentSends: () => "an agent sends the paid request",
  GatewayChecksLedger: () => "the gateway checks the ledger and verifies the payment",
  GatewayReserves: () => "the gateway reserves the payment header",
  GatewayGivesUpForNow: () => "the retry deadline passes with no answer",
  GatewayCrashes: () => "the gateway process crashes",
  GatewayRestarts: () => "the gateway restarts",
  ResumeWindowCloses: () => "24 hours pass",
  FacilitatorSettles: () => "the facilitator settles the USDC transfer",
  FacilitatorRejects: () => "the facilitator refuses the transfer",
  FacilitatorFailsAfterBroadcast: () => "the facilitator answers 5xx or the connection drops",
  GatewayPostsJob: describeJobPost,
  SweepResumes: describeJobPost,
  OperatorRefunds: ({ from }) =>
    from.row === "reserved"
      ? "the operator refunds a stale reservation after checking the chain"
      : from.row === "settled"
        ? "the operator refunds after 24 h with no job on Nosana"
        : "the operator sends the USDC back",
};

export const title = "One x402 payment through the gateway";

export const state = (vars: { row: string }): string => STATUS_LABELS[vars.row] ?? vars.row;

export const group = (vars: { row: string; moneyMoved: boolean }): string =>
  vars.row === "provisioned" || vars.row === "refunded" ? "closed" : vars.moneyMoved ? "money held" : "no money";

export const colors = { closed: "teal", "money held": "orange", "no money": "blue" };

export const step = (action: string, from: ModelVars, to: ModelVars): string | null => STEP_LABELS[action]?.({ from, to }) ?? null;
