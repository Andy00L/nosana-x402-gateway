import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PROJECT_ROOT = join(import.meta.dir, "..");
const MODEL_FOLDER = join(import.meta.dir, "payment");
const MODEL_FILE = "PaymentLifecycle.tla";
const COVERAGE_FILE = join(MODEL_FOLDER, "coverage.tsv");
const TLC_HEAP = "-Xmx512m";
const PARALLEL_TLC_RUNS = 3;

const RULES = [
  "TypeOK",
  "AtMostOneJob",
  "NoJobWithoutPayment",
  "PaidMoneyStaysOwedOrDelivered",
  "NeverJobAndRefund",
  "AtMostOneRefund",
] as const;
type Rule = (typeof RULES)[number];

const RULES_BROKEN_BEFORE_REWRITE: readonly Rule[] = ["PaidMoneyStaysOwedOrDelivered", "NeverJobAndRefund"];

interface Mutant {
  name: string;
  breaks: Rule;
  codeChange: string;
  modelText: string;
  mutatedText: string;
}

const MUTANTS: readonly Mutant[] = [
  {
    name: "drop_idempotency_key",
    breaks: "AtMostOneJob",
    codeChange: "nosana/api.ts postJob sends no Idempotency-Key",
    modelText: "newJob == landed /\\ ~(Fixed /\\ keyHasJob)",
    mutatedText: "newJob == landed",
  },
  {
    name: "swallow_settle_errors",
    breaks: "PaidMoneyStaysOwedOrDelivered",
    codeChange: "facilitator.ts settle reports a 5xx or a dropped connection as rejected",
    modelText: 'row\' = IF Fixed THEN "settle_unknown" ELSE "settle_rejected"',
    mutatedText: 'row\' = "settle_rejected"',
  },
  {
    name: "refund_without_nosana_check",
    breaks: "NeverJobAndRefund",
    codeChange: "admin.ts lets the operator refund a settled row without checking Nosana for its job",
    modelText: "~resumeWindowOpen /\\ NoneInFlight(\"fulfilling\") /\\ ~keyHasJob",
    mutatedText: "~resumeWindowOpen /\\ NoneInFlight(\"fulfilling\")",
  },
  {
    name: "reserve_without_check",
    breaks: "PaidMoneyStaysOwedOrDelivered",
    codeChange: "ledger.ts reserve overwrites a row that is already reserved",
    modelText: 'IF row = "none"\n       THEN row\' = "reserved" /\\ SetPc(request, "settling")\n       ELSE UNCHANGED row /\\ SetPc(request, "done")',
    mutatedText: 'row \\in {"none", "reserved"} /\\ row\' = "reserved" /\\ SetPc(request, "settling")',
  },
  {
    name: "post_before_settle",
    breaks: "NoJobWithoutPayment",
    codeChange: "checkout.ts posts the job while the settle is still running",
    modelText: 'pc[request] = "fulfilling" /\\ row = "settled"\n  /\\ \\E answer',
    mutatedText: 'pc[request] \\in {"fulfilling", "settling"} /\\ row \\in {"settled", "reserved"}\n  /\\ \\E answer',
  },
  {
    name: "refund_twice",
    breaks: "AtMostOneRefund",
    codeChange: "ledger.ts markRefunded accepts a row that is already refunded",
    modelText: '\\/ row \\in {"provision_failed", "settle_unknown"}',
    mutatedText: '\\/ row \\in {"provision_failed", "settle_unknown", "refunded"}',
  },
];

type TlcOutcome =
  | { kind: "passed"; firedSteps: Map<string, number> }
  | { kind: "violated"; rule: string }
  | { kind: "error"; output: string };

interface TlcRun {
  label: string;
  moduleFolder: string;
  configText: string;
}

const readTlaToolsJar = (): string | null => {
  const jarPath = process.env.TLA2TOOLS ?? "";
  return jarPath !== "" && existsSync(jarPath) ? jarPath : null;
};

const buildConfig = (configFile: string, rules: readonly string[]): string =>
  readFileSync(join(MODEL_FOLDER, configFile), "utf8").replace(/^INVARIANTS .*$/m, `INVARIANTS ${rules.join(" ")}`);

const readFiredSteps = (output: string): Map<string, number> => {
  const firedSteps = new Map<string, number>();
  for (const match of output.matchAll(/^<(\w+) line \d+, col \d+ to line \d+, col \d+ of module \w+>: \d+:(\d+)$/gm)) {
    const [, stepName, firings] = match;
    if (stepName !== undefined && firings !== undefined && stepName !== "Init") firedSteps.set(stepName, Number(firings));
  }
  return firedSteps;
};

const runTlc = async (jarPath: string, scratchFolder: string, run: TlcRun): Promise<TlcOutcome> => {
  const runFolder = mkdtempSync(join(scratchFolder, "run-"));
  const configPath = join(runFolder, "check.cfg");
  writeFileSync(configPath, run.configText);
  const tlc = Bun.spawn(
    ["java", "-XX:+UseParallelGC", TLC_HEAP, "-cp", jarPath, "tlc2.TLC", "-config", configPath, "-metadir", join(runFolder, "states"), "-workers", "1", "-coverage", "1", MODEL_FILE],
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
  const modelSource = readFileSync(join(MODEL_FOLDER, MODEL_FILE), "utf8");
  if (modelSource.split(mutant.modelText).length !== 2) return null;
  const mutantFolder = join(scratchFolder, mutant.name);
  mkdirSync(mutantFolder);
  writeFileSync(join(mutantFolder, MODEL_FILE), modelSource.replace(mutant.modelText, mutant.mutatedText));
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
  const scratchFolder = mkdtempSync(join(scratchRoot, "check-payment-"));
  const fixedRun: TlcRun = { label: "fixed", moduleFolder: MODEL_FOLDER, configText: buildConfig("fixed.cfg", RULES) };
  const beforeRuns: TlcRun[] = RULES.map((rule) => ({ label: `before.${rule}`, moduleFolder: MODEL_FOLDER, configText: buildConfig("before-rewrite.cfg", [rule]) }));
  const mutantFolders = MUTANTS.map((mutant) => writeMutantModule(scratchFolder, mutant));
  const mutantRuns: TlcRun[] = MUTANTS.flatMap((mutant, mutantIndex) => {
    const mutantFolder = mutantFolders[mutantIndex];
    return mutantFolder === null || mutantFolder === undefined
      ? []
      : [{ label: `mutant.${mutant.name}`, moduleFolder: mutantFolder, configText: buildConfig("fixed.cfg", [mutant.breaks]) }];
  });
  const allRuns = [fixedRun, ...beforeRuns, ...mutantRuns];
  const outcomes = await runAllTlc(jarPath, scratchFolder, allRuns);
  const outcomeByLabel = new Map(allRuns.map((run, runIndex) => [run.label, outcomes[runIndex]]));
  rmSync(scratchFolder, { recursive: true, force: true });

  const results: boolean[] = [];
  const fixedOutcome = outcomeByLabel.get("fixed");
  results.push(reportLine("runModelChecks", fixedOutcome?.kind === "passed", "PaymentLifecycle.rules", `every rule on fixed.cfg: ${describeOutcome(fixedOutcome)}`));
  if (fixedOutcome?.kind === "passed") {
    const silentSteps = [...fixedOutcome.firedSteps].filter(([, firings]) => firings === 0).map(([stepName]) => stepName);
    results.push(reportLine("runModelChecks", silentSteps.length === 0 && fixedOutcome.firedSteps.size > 0, "PaymentLifecycle.steps", silentSteps.length === 0 ? `all ${fixedOutcome.firedSteps.size} steps fire` : `never fire: ${silentSteps.join(", ")}`));
  }
  for (const rule of RULES) {
    const outcome = outcomeByLabel.get(`before.${rule}`);
    const isExpectedBroken = RULES_BROKEN_BEFORE_REWRITE.includes(rule);
    const isPass = isExpectedBroken ? outcome?.kind === "violated" && outcome.rule === rule : outcome?.kind === "passed";
    results.push(reportLine("runModelChecks", isPass, `before-rewrite.${rule}`, `${isExpectedBroken ? "expected broken" : "expected to hold"}, ${describeOutcome(outcome)}`));
  }
  for (const [mutantIndex, mutant] of MUTANTS.entries()) {
    if (mutantFolders[mutantIndex] === null) {
      results.push(reportLine("runModelChecks", false, `mutant.${mutant.name}`, "its model text is gone or appears twice: update the mutant with the model"));
      continue;
    }
    const outcome = outcomeByLabel.get(`mutant.${mutant.name}`);
    results.push(reportLine("runModelChecks", outcome?.kind === "violated" && outcome.rule === mutant.breaks, `mutant.${mutant.name}`, `${mutant.codeChange}; expected ${mutant.breaks} to break, ${describeOutcome(outcome)}`));
  }
  return results.every(Boolean);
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
    if (missingFunctions.length > 0) return reportLine("checkCoverage", false, `coverage.${row.path}`, `MISSING_FUNCTION ${missingFunctions.join(", ")}`);
    return reportLine("checkCoverage", currentHash === row.sha256, `coverage.${row.path}`, currentHash === row.sha256 ? `matches ${row.confirmedOn} (${row.commit})` : `DRIFT since ${row.confirmedOn} (${row.commit})`);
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
  if (currentHash === null || !rows.some((row) => row.path === relativePath)) return reportLine("confirmCoverage", false, `confirm.${relativePath}`, "not a covered file");
  const today = new Date().toISOString().slice(0, 10);
  const lines = rows.map((row) =>
    [row.path, row.functions.join(","), row.path === relativePath ? currentHash : row.sha256, row.path === relativePath ? today : row.confirmedOn, row.path === relativePath ? readCommitHolding(relativePath) : row.commit].join("\t"),
  );
  writeFileSync(COVERAGE_FILE, ["path\tfunctions\tsha256\tconfirmed\tcommit", ...lines].join("\n") + "\n");
  return reportLine("confirmCoverage", true, `confirm.${relativePath}`, `recorded ${currentHash.slice(0, 12)} on ${today}`);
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
  const [modelsPass, testsPass] = await Promise.all([runModelChecks(jarPath), runCodeTests()]);
  const coveragePasses = checkCoverage();
  return modelsPass && testsPass && coveragePasses ? 0 : 1;
};

process.exit(await main());
