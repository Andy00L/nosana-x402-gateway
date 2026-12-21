import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROJECT_ROOT = join(import.meta.dir, "..");
const PAYMENT_DIR = join(import.meta.dir, "payment");
const CREDITS_DIR = join(import.meta.dir, "credits");
const SESSION_DIR = join(import.meta.dir, "session");
const SHUTDOWN_DIR = join(import.meta.dir, "shutdown");
const COVERAGE_FILE = join(PAYMENT_DIR, "coverage.tsv");
const TLC_HEAP = "-Xmx512m";
const PARALLEL_TLC_RUNS = 2;

const PAYMENT_RULES = [
  "TypeOK",
  "AtMostOneJob",
  "NoJobWithoutPayment",
  "PaidMoneyStaysOwedOrDelivered",
  "NeverJobAndRefund",
  "AtMostOneRefund",
] as const;
type PaymentRule = (typeof PAYMENT_RULES)[number];

const PAYMENT_BROKEN_BEFORE: readonly PaymentRule[] = [
  "PaidMoneyStaysOwedOrDelivered",
  "NeverJobAndRefund",
];

interface Mutant {
  readonly name: string;
  readonly moduleFolder: string;
  readonly moduleFile: string;
  readonly configFile: string;
  readonly breaks: string;
  readonly codeChange: string;
  readonly modelText: string;
  readonly mutatedText: string;
}

const MUTANTS: readonly Mutant[] = [
  {
    name: "payment.drop_idempotency_key",
    moduleFolder: PAYMENT_DIR,
    moduleFile: "PaymentLifecycle.tla",
    configFile: "fixed.cfg",
    breaks: "AtMostOneJob",
    codeChange: "upstreams.rs post_job sends no Idempotency-Key",
    modelText: "sameKeyAsLanded == Fixed /\\ keyHasJob /\\ (usedEpoch = keyEpoch)",
    mutatedText: "sameKeyAsLanded == FALSE",
  },
  {
    name: "payment.unpersisted_key_epoch",
    moduleFolder: PAYMENT_DIR,
    moduleFile: "PaymentLifecycle.tla",
    configFile: "fixed.cfg",
    breaks: "AtMostOneJob",
    codeChange: "upstreams.rs holds keyEpoch only in memory instead of SQLite",
    modelText: "persistedEpoch' = IF Fixed THEN 1 ELSE persistedEpoch",
    mutatedText: "persistedEpoch' = persistedEpoch",
  },
  {
    name: "payment.swallow_settle_errors",
    moduleFolder: PAYMENT_DIR,
    moduleFile: "PaymentLifecycle.tla",
    configFile: "fixed.cfg",
    breaks: "PaidMoneyStaysOwedOrDelivered",
    codeChange: "upstreams.rs settle reports 5xx or dropped connection as rejected",
    modelText: 'row\' = IF Fixed THEN "settle_unknown" ELSE "settle_rejected"',
    mutatedText: 'row\' = "settle_rejected"',
  },
  {
    name: "payment.sweep_without_refund_guard",
    moduleFolder: PAYMENT_DIR,
    moduleFile: "PaymentLifecycle.tla",
    configFile: "fixed.cfg",
    breaks: "NeverJobAndRefund",
    codeChange: "ledger.rs mark_refunded ignores activeFulfill while sweep posts job (CE-1)",
    modelText: '~resumeWindowOpen /\\ ~activeFulfill /\\ NoneInFlight("fulfilling") /\\ ~keyHasJob',
    mutatedText: '~resumeWindowOpen /\\ NoneInFlight("fulfilling") /\\ ~keyHasJob',
  },
  {
    name: "payment.refund_without_nosana_check",
    moduleFolder: PAYMENT_DIR,
    moduleFile: "PaymentLifecycle.tla",
    configFile: "fixed.cfg",
    breaks: "NeverJobAndRefund",
    codeChange: "http.rs admin refunds a settled row without confirming no job exists on Nosana",
    modelText: '~resumeWindowOpen /\\ ~activeFulfill /\\ NoneInFlight("fulfilling") /\\ ~keyHasJob',
    mutatedText: '~resumeWindowOpen /\\ ~activeFulfill /\\ NoneInFlight("fulfilling")',
  },
  {
    name: "payment.reserve_without_check",
    moduleFolder: PAYMENT_DIR,
    moduleFile: "PaymentLifecycle.tla",
    configFile: "fixed.cfg",
    breaks: "PaidMoneyStaysOwedOrDelivered",
    codeChange: "ledger.rs reserve overwrites an existing reserved row",
    modelText: 'IF row = "none"\n       THEN row\' = "reserved" /\\ SetPc(request, "settling")\n       ELSE UNCHANGED row /\\ SetPc(request, "done")',
    mutatedText: 'row \\in {"none", "reserved"} /\\ row\' = "reserved" /\\ SetPc(request, "settling")',
  },
  {
    name: "payment.post_before_settle",
    moduleFolder: PAYMENT_DIR,
    moduleFile: "PaymentLifecycle.tla",
    configFile: "fixed.cfg",
    breaks: "NoJobWithoutPayment",
    codeChange: "checkout.rs posts job while settle is still running",
    modelText: 'pc[request] = "fulfilling" /\\ row = "settled" /\\ ~activeFulfill',
    mutatedText: 'pc[request] \\in {"fulfilling", "settling"} /\\ row \\in {"settled", "reserved"} /\\ ~activeFulfill',
  },
  {
    name: "payment.refund_twice",
    moduleFolder: PAYMENT_DIR,
    moduleFile: "PaymentLifecycle.tla",
    configFile: "fixed.cfg",
    breaks: "AtMostOneRefund",
    codeChange: "ledger.rs mark_refunded accepts an already-refunded row",
    modelText: '\\/ row \\in {"provision_failed", "settle_unknown"}',
    mutatedText: '\\/ row \\in {"provision_failed", "settle_unknown", "refunded"}',
  },
  {
    name: "credits.drop_post_read_epoch",
    moduleFolder: CREDITS_DIR,
    moduleFile: "CreditsFloat.tla",
    configFile: "fixed.cfg",
    breaks: "CreditsNeverOvercommitted",
    codeChange: "ledger.rs subtracts pending rows but forgets jobs provisioned after credits read started",
    modelText: "deduction == IF Fixed THEN pendingCost + unobserved ELSE 0",
    mutatedText: "deduction == IF Fixed THEN pendingCost ELSE 0",
  },
];

type TlcOutcome =
  | { kind: "passed"; firedSteps: Map<string, number> }
  | { kind: "violated"; rule: string }
  | { kind: "error"; output: string };

interface TlcRun {
  label: string;
  moduleFolder: string;
  moduleFile: string;
  configText: string;
}

const readTlaToolsJar = (): string | null => {
  const envPath = process.env.TLA2TOOLS ?? "";
  if (envPath !== "" && existsSync(envPath)) return envPath;
  const defaultPath = join(homedir(), ".cache/statechart/tla2tools.jar");
  return existsSync(defaultPath) ? defaultPath : null;
};

const buildConfig = (folder: string, configFile: string, rules?: readonly string[]): string => {
  const text = readFileSync(join(folder, configFile), "utf8");
  return rules ? text.replace(/^INVARIANTS .*$/m, `INVARIANTS ${rules.join(" ")}`) : text;
};

const readFiredSteps = (output: string): Map<string, number> => {
  const firedSteps = new Map<string, number>();
  for (const match of output.matchAll(/^<(\w+) line \d+, col \d+ to line \d+, col \d+ of module \w+>: \d+:(\d+)$/gm)) {
    const [, stepName, firings] = match;
    if (stepName !== undefined && firings !== undefined && stepName !== "Init") {
      firedSteps.set(stepName, Number(firings));
    }
  }
  return firedSteps;
};

const runTlc = async (jarPath: string, scratchFolder: string, run: TlcRun): Promise<TlcOutcome> => {
  const runFolder = mkdtempSync(join(scratchFolder, "run-"));
  const configPath = join(runFolder, "check.cfg");
  writeFileSync(configPath, run.configText);
  const tlc = Bun.spawn(
    ["java", "-XX:+UseParallelGC", TLC_HEAP, "-cp", jarPath, "tlc2.TLC", "-config", configPath, "-metadir", join(runFolder, "states"), "-workers", "1", "-coverage", "1", run.moduleFile],
    { cwd: run.moduleFolder, stdout: "pipe", stderr: "pipe" },
  );
  const output = (await new Response(tlc.stdout).text()) + (await new Response(tlc.stderr).text());
  await tlc.exited;
  if (output.includes("No error has been found")) return { kind: "passed", firedSteps: readFiredSteps(output) };
  const violation = /Invariant (\w+) is violated/.exec(output);
  return violation?.[1] !== undefined ? { kind: "violated", rule: violation[1] } : { kind: "error", output };
};

const runAllTlc = async (jarPath: string, scratchFolder: string, runs: readonly TlcRun[]): Promise<TlcOutcome[]> => {
  const outcomes: TlcOutcome[] = new Array(runs.length);
  let nextRunIndex = 0;
  const drainRuns = async () => {
    while (nextRunIndex < runs.length) {
      const runIndex = nextRunIndex++;
      const run = runs[runIndex];
      if (run !== undefined) outcomes[runIndex] = await runTlc(jarPath, scratchFolder, run);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_TLC_RUNS }, drainRuns));
  return outcomes;
};

const writeMutantModule = (scratchFolder: string, mutant: Mutant): string | null => {
  const modelSource = readFileSync(join(mutant.moduleFolder, mutant.moduleFile), "utf8");
  if (modelSource.split(mutant.modelText).length !== 2) return null;
  const mutantFolder = join(scratchFolder, mutant.name.replaceAll(".", "_"));
  mkdirSync(mutantFolder);
  writeFileSync(join(mutantFolder, mutant.moduleFile), modelSource.replace(mutant.modelText, mutant.mutatedText));
  return mutantFolder;
};

const describeOutcome = (outcome: TlcOutcome | undefined): string =>
  outcome === undefined
    ? "did not run"
    : outcome.kind === "passed"
      ? "passed"
      : outcome.kind === "violated"
        ? `${outcome.rule} is violated`
        : `TLC error:\n${outcome.output.slice(-1500)}`;

const reportLine = (functionName: string, isPass: boolean, name: string, detail: string): boolean => {
  console.log(`[${functionName}] ${isPass ? "PASS" : "FAIL"} ${name}: ${detail}`);
  return isPass;
};

const runModelChecks = async (jarPath: string): Promise<boolean> => {
  const scratchRoot = join(PROJECT_ROOT, ".scratch");
  mkdirSync(scratchRoot, { recursive: true });
  const scratchFolder = mkdtempSync(join(scratchRoot, "check-formal-"));

  const runs: TlcRun[] = [
    { label: "payment.fixed", moduleFolder: PAYMENT_DIR, moduleFile: "PaymentLifecycle.tla", configText: buildConfig(PAYMENT_DIR, "fixed.cfg", PAYMENT_RULES) },
    ...PAYMENT_RULES.map((rule) => ({
      label: `payment.before.${rule}`,
      moduleFolder: PAYMENT_DIR,
      moduleFile: "PaymentLifecycle.tla",
      configText: buildConfig(PAYMENT_DIR, "before-rewrite.cfg", [rule]),
    })),
    { label: "credits.fixed", moduleFolder: CREDITS_DIR, moduleFile: "CreditsFloat.tla", configText: buildConfig(CREDITS_DIR, "fixed.cfg") },
    { label: "credits.broken", moduleFolder: CREDITS_DIR, moduleFile: "CreditsFloat.tla", configText: buildConfig(CREDITS_DIR, "broken.cfg") },
    { label: "session.fixed", moduleFolder: SESSION_DIR, moduleFile: "JobSessionExpiry.tla", configText: buildConfig(SESSION_DIR, "fixed.cfg") },
    { label: "session.broken.replay", moduleFolder: SESSION_DIR, moduleFile: "JobSessionExpiry.tla", configText: buildConfig(SESSION_DIR, "broken.cfg", ["ReplayNeverInflatesSession"]) },
    { label: "session.broken.stop", moduleFolder: SESSION_DIR, moduleFile: "JobSessionExpiry.tla", configText: buildConfig(SESSION_DIR, "broken.cfg", ["StoppedJobNotPolled"]) },
    { label: "shutdown.fixed", moduleFolder: SHUTDOWN_DIR, moduleFile: "ShutdownAndSweeps.tla", configText: buildConfig(SHUTDOWN_DIR, "fixed.cfg") },
    { label: "shutdown.broken", moduleFolder: SHUTDOWN_DIR, moduleFile: "ShutdownAndSweeps.tla", configText: buildConfig(SHUTDOWN_DIR, "broken.cfg") },
  ];

  const mutantFolders = MUTANTS.map((mutant) => writeMutantModule(scratchFolder, mutant));
  for (const [mutantIndex, mutant] of MUTANTS.entries()) {
    const mutantFolder = mutantFolders[mutantIndex];
    if (mutantFolder !== null && mutantFolder !== undefined) {
      runs.push({
        label: `mutant.${mutant.name}`,
        moduleFolder: mutantFolder,
        moduleFile: mutant.moduleFile,
        configText: buildConfig(mutant.moduleFolder, mutant.configFile, [mutant.breaks]),
      });
    }
  }

  const outcomes = await runAllTlc(jarPath, scratchFolder, runs);
  const outcomeByLabel = new Map(runs.map((run, runIndex) => [run.label, outcomes[runIndex]]));
  rmSync(scratchFolder, { recursive: true, force: true });

  const results: boolean[] = [];
  const paymentFixed = outcomeByLabel.get("payment.fixed");
  results.push(reportLine("runModelChecks", paymentFixed?.kind === "passed", "PaymentLifecycle.rules", describeOutcome(paymentFixed)));
  if (paymentFixed?.kind === "passed") {
    const silentSteps = [...paymentFixed.firedSteps].filter(([, firings]) => firings === 0).map(([stepName]) => stepName);
    results.push(
      reportLine(
        "runModelChecks",
        silentSteps.length === 0 && paymentFixed.firedSteps.size > 0,
        "PaymentLifecycle.steps",
        silentSteps.length === 0 ? `all ${paymentFixed.firedSteps.size} steps fire` : `never fire: ${silentSteps.join(", ")}`,
      ),
    );
  }
  for (const rule of PAYMENT_RULES) {
    const outcome = outcomeByLabel.get(`payment.before.${rule}`);
    const isExpectedBroken = PAYMENT_BROKEN_BEFORE.includes(rule);
    const isPass = isExpectedBroken ? outcome?.kind === "violated" && outcome.rule === rule : outcome?.kind === "passed";
    results.push(reportLine("runModelChecks", isPass, `payment.before-rewrite.${rule}`, `${isExpectedBroken ? "expected broken" : "expected to hold"}, ${describeOutcome(outcome)}`));
  }

  const subsystemExpectations: Array<[string, "passed" | "violated", string?]> = [
    ["credits.fixed", "passed"],
    ["credits.broken", "violated", "CreditsNeverOvercommitted"],
    ["session.fixed", "passed"],
    ["session.broken.replay", "violated", "ReplayNeverInflatesSession"],
    ["session.broken.stop", "violated", "StoppedJobNotPolled"],
    ["shutdown.fixed", "passed"],
    ["shutdown.broken", "violated", "NoWriteAfterClose"],
  ];
  for (const [label, expectedKind, expectedRule] of subsystemExpectations) {
    const outcome = outcomeByLabel.get(label);
    const isPass =
      expectedKind === "passed"
        ? outcome?.kind === "passed"
        : outcome?.kind === "violated" && outcome.rule === expectedRule;
    results.push(reportLine("runModelChecks", isPass, label, describeOutcome(outcome)));
  }

  for (const [mutantIndex, mutant] of MUTANTS.entries()) {
    if (mutantFolders[mutantIndex] === null) {
      results.push(reportLine("runModelChecks", false, `mutant.${mutant.name}`, "model text missing or duplicated"));
      continue;
    }
    const outcome = outcomeByLabel.get(`mutant.${mutant.name}`);
    results.push(
      reportLine(
        "runModelChecks",
        outcome?.kind === "violated" && outcome.rule === mutant.breaks,
        `mutant.${mutant.name}`,
        `${mutant.codeChange}; expected ${mutant.breaks} to break, ${describeOutcome(outcome)}`,
      ),
    );
  }
  return results.every(Boolean);
};

interface CoverageRow {
  path: string;
  functions: string[];
  sha256: string;
  confirmedOn: string;
  commit: string;
}

const readCoverageRows = (): CoverageRow[] =>
  readFileSync(COVERAGE_FILE, "utf8")
    .split("\n")
    .slice(1)
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [path = "", functions = "", sha256 = "", confirmedOn = "", commit = ""] = line.split("\t");
      return { path, functions: functions.split(",").filter((name) => name !== ""), sha256, confirmedOn, commit };
    });

const hashFile = (relativePath: string): string | null => {
  const absolutePath = join(PROJECT_ROOT, relativePath);
  return existsSync(absolutePath) ? createHash("sha256").update(readFileSync(absolutePath)).digest("hex") : null;
};

const checkCoverage = (): boolean => {
  const results = readCoverageRows().map((row) => {
    const currentHash = hashFile(row.path);
    if (currentHash === null) return reportLine("checkCoverage", false, `coverage.${row.path}`, "MISSING_FILE");
    const source = readFileSync(join(PROJECT_ROOT, row.path), "utf8");
    const missingFunctions = row.functions.filter((name) => !new RegExp(`\\b${name}\\b`).test(source));
    if (missingFunctions.length > 0) {
      return reportLine("checkCoverage", false, `coverage.${row.path}`, `MISSING_FUNCTION ${missingFunctions.join(", ")}`);
    }
    return reportLine(
      "checkCoverage",
      currentHash === row.sha256,
      `coverage.${row.path}`,
      currentHash === row.sha256 ? `matches ${row.confirmedOn} (${row.commit})` : `DRIFT since ${row.confirmedOn} (${row.commit})`,
    );
  });
  return results.every(Boolean);
};

const readCommitHolding = (relativePath: string): string => {
  const isCommitted = Bun.spawnSync(["git", "diff", "--quiet", "HEAD", "--", relativePath], { cwd: PROJECT_ROOT }).exitCode === 0;
  const isTracked = Bun.spawnSync(["git", "ls-files", "--error-unmatch", relativePath], { cwd: PROJECT_ROOT, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  return isCommitted && isTracked ? Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: PROJECT_ROOT }).stdout.toString().trim() : "-";
};

const confirmCoverage = (relativePath: string): boolean => {
  const rows = readCoverageRows();
  const currentHash = hashFile(relativePath);
  if (currentHash === null || !rows.some((row) => row.path === relativePath)) {
    return reportLine("confirmCoverage", false, `confirm.${relativePath}`, "not a covered file");
  }
  const today = new Date().toISOString().slice(0, 10);
  const lines = rows.map((row) =>
    [
      row.path,
      row.functions.join(","),
      row.path === relativePath ? currentHash : row.sha256,
      row.path === relativePath ? today : row.confirmedOn,
      row.path === relativePath ? readCommitHolding(relativePath) : row.commit,
    ].join("\t"),
  );
  writeFileSync(COVERAGE_FILE, ["path\tfunctions\tsha256\tconfirmed\tcommit", ...lines].join("\n") + "\n");
  return reportLine("confirmCoverage", true, `confirm.${relativePath}`, `recorded ${currentHash.slice(0, 12)} on ${today}`);
};

const runCodeTests = async (): Promise<boolean> => {
  const tests = Bun.spawn(["bun", "test"], { cwd: PROJECT_ROOT, stdout: "pipe", stderr: "pipe" });
  const output = (await new Response(tests.stdout).text()) + (await new Response(tests.stderr).text());
  const exitCode = await tests.exited;
  const summary = output.split("\n").filter((line) => /^\s*\d+ (pass|fail)$/.test(line)).map((line) => line.trim()).join(", ");
  for (const failedLine of output.split("\n").filter((line) => line.includes("(fail)"))) {
    console.log(`[runCodeTests] ${failedLine}`);
  }
  return reportLine("runCodeTests", exitCode === 0, "code.tests", summary === "" ? `bun test exited ${exitCode}` : summary);
};

const main = async (): Promise<number> => {
  const [mode, argument] = process.argv.slice(2);
  if (mode === "--coverage") return checkCoverage() ? 0 : 1;
  if (mode === "--confirm") return argument !== undefined && confirmCoverage(argument) ? 0 : 1;
  const jarPath = readTlaToolsJar();
  if (jarPath === null) {
    console.log("[main] FAIL setup: set TLA2TOOLS to the path of tla2tools.jar (Java 11+ on PATH)");
    return 1;
  }
  if (mode === "--models") return (await runModelChecks(jarPath)) ? 0 : 1;
  const [modelsPass, testsPass] = await Promise.all([runModelChecks(jarPath), runCodeTests()]);
  const coveragePasses = checkCoverage();
  return modelsPass && testsPass && coveragePasses ? 0 : 1;
};

process.exit(await main());
