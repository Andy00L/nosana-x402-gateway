import { loadGatewayConfig } from "./config.ts";
import { startGateway } from "./gateway.ts";

const LEDGER_SWEEP_INTERVAL_MS = 60_000;
const EXPIRY_SWEEP_INTERVAL_MS = 600_000;

const config = loadGatewayConfig(process.env);
if (!config.ok) {
  console.error(`[main] configuration error: ${config.reason}`);
  process.exit(1);
}
const gateway = startGateway(config.value);
console.log(
  `[main] nosana-x402-gateway on port ${gateway.server.port}: network=${config.value.network.name} facilitator=${config.value.facilitatorUrl} payTo=${config.value.treasuryAddress}`,
);
if (!config.value.nosanaApiKey) {
  console.warn("[main] NOSANA_API_KEY is not set: quotes are served but every payment is refused before settlement");
}
const sweepTimers = new Map<string, ReturnType<typeof setTimeout>>();
const repeatWithoutOverlap = async (taskName: string, intervalMs: number, task: () => Promise<unknown>): Promise<void> => {
  await task();
  sweepTimers.set(taskName, setTimeout(() => repeatWithoutOverlap(taskName, intervalMs, task), intervalMs));
};

const stopOnSignal = async (signal: string): Promise<void> => {
  console.log(`[stopOnSignal] ${signal}: finishing in-flight requests, then closing the ledger`);
  for (const sweepTimer of sweepTimers.values()) {
    clearTimeout(sweepTimer);
  }
  await gateway.stop();
  process.exit(0);
};
process.once("SIGTERM", () => stopOnSignal("SIGTERM"));
process.once("SIGINT", () => stopOnSignal("SIGINT"));

await gateway.warmCaches();
await repeatWithoutOverlap("ledger", LEDGER_SWEEP_INTERVAL_MS, gateway.sweepLedger);
await repeatWithoutOverlap("expiry", EXPIRY_SWEEP_INTERVAL_MS, gateway.stopExpiredJobs);
