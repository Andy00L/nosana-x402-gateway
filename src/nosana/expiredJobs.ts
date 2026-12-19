import type { Ledger } from "../payment/ledger.ts";
import type { NosanaApi } from "./api.ts";

export const EXPIRY_MARGIN_SECONDS = 3600;

export const stopExpiredJobs = async (
  dependencies: { readonly ledger: Ledger; readonly nosana: NosanaApi },
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<number> => {
  const { ledger, nosana } = dependencies;
  let stoppedCount = 0;
  for (const deploymentId of ledger.listOpenJobs(nowSeconds - EXPIRY_MARGIN_SECONDS)) {
    const job = await nosana.getJob(deploymentId);
    if (!job.ok) {
      continue;
    }
    if (job.value.state === "COMPLETED" || job.value.state === "STOPPED") {
      ledger.markJobClosed(deploymentId);
      continue;
    }
    const { startedAtSeconds, timeoutMinutes } = job.value;
    const overrunSeconds = startedAtSeconds === null ? 0 : nowSeconds - (startedAtSeconds + timeoutMinutes * 60);
    if (job.value.state !== "RUNNING" || overrunSeconds < EXPIRY_MARGIN_SECONDS) {
      continue;
    }
    const stopped = await nosana.stopJob(deploymentId);
    if (stopped.ok) {
      ledger.markJobClosed(deploymentId);
      stoppedCount += 1;
      console.error(
        `[stopExpiredJobs] stopped ${deploymentId}, ${(overrunSeconds / 3600).toFixed(1)} h past its ${timeoutMinutes} min timeout: ${stopped.value}`,
      );
    }
  }
  return stoppedCount;
};
