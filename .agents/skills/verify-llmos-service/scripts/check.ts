#!/usr/bin/env bun
/**
 * Model-check how llmOS service processes start, stop, and crash, with Tear.
 *
 * Exits 0 only when every invariant and reach probe holds for the code
 * (`lock: "kernel"`, `closeRemoves: false`, backed by real `tryLock()` in
 * `cli/src/lock.ts`), each mutant breaks an invariant (the code before the
 * fix, and each half of the fix alone), and `cli/src/service.ts` and
 * `cli/src/lock.ts` still match every code guard. Exits 1 otherwise, and 2
 * when the Tear runner cannot start.
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const SKILL = dirname(import.meta.dirname);
const REPO = join(SKILL, "..", "..", "..");
const CLI_DIR = join(REPO, "cli");
const CLI_NODE_MODULES = join(CLI_DIR, "node_modules");
const SERVICE = join(CLI_DIR, "src", "service.ts");
const LOCK = join(CLI_DIR, "src", "lock.ts");
const MODEL = join(SKILL, "scripts", "llmos-service.tear.ts");

const SEED = "42";
const RUNS = "300";

/** Each line the model assumes, as it appears in service.ts. */
const GUARDS = [
  "let held = tryLock(paths.lock);",
  "held.release();",
  "if (await socketLive(paths.socket)) {",
  "rmSync(paths.socket, { force: true });",
  "server.close();",
];
/** The lock the start lock takes: an exclusive SQLite transaction (cli/src/lock.ts). */
const LOCK_GUARDS = [
  'db.exec("BEGIN EXCLUSIVE");',
  'if ((error as { code?: unknown }).code === "SQLITE_BUSY") return null;',
];
/** Code the model rules out: removing the lock file, or a second socket removal (in close()). */
const ABSENT = ["rmSync(paths.lock"];
const ONCE = "rmSync(paths.socket";

interface Variant {
  readonly name: string;
  readonly bugName: string | null;
  readonly expectedInvariants?: readonly string[];
}

/** The code, then the mutants; each mutant must break an expected invariant. */
const VARIANTS: readonly Variant[] = [
  { name: "the code", bugName: null },
  {
    name: "the code before the fix (pid lock file, rmSync in close)",
    bugName: "file-close-removes",
    expectedInvariants: [
      "assert:NoLiveLockBroken",
      "assert:MutualExclusion",
      "assert:NoOrphan",
      "assert:NoLiveSocketDeleted",
    ],
  },
  {
    name: "the pid lock file alone",
    bugName: "file-lock",
    expectedInvariants: ["assert:NoLiveLockBroken", "assert:MutualExclusion"],
  },
  {
    name: "rmSync in close alone",
    bugName: "close-removes",
    expectedInvariants: ["assert:NoOrphan", "assert:NoLiveSocketDeleted"],
  },
];

interface TearLabel {
  readonly tag: string;
  readonly trials: number;
  readonly steps: number;
  readonly percent: number;
}

interface TearCoverage {
  readonly label: string;
  readonly minPercent: number;
  readonly trials: number;
  readonly percent: number;
  readonly status: "met" | "insufficient";
}

interface TearFailure {
  readonly kind?: {
    readonly kind?: string;
    readonly name?: string;
    readonly message?: string;
  };
  readonly origin?: {
    readonly operator?: string;
    readonly verdict?: string;
  };
  readonly steps?: readonly unknown[];
  readonly replayToken?: string;
}

interface TearReport {
  readonly status?: "pass" | "fail";
  readonly runs?: number;
  readonly passed?: number;
  readonly totalSteps?: number;
  readonly failure?: TearFailure | null;
  readonly lastReplayToken?: string | null;
  readonly labels?: readonly TearLabel[];
  readonly coverage?: readonly TearCoverage[];
}

function fail(code: number, message: string): never {
  console.error(message);
  process.exit(code);
}

async function resolveTearBin(): Promise<string> {
  const pkgEntry = join(CLI_NODE_MODULES, "@anomaly", "tear", "index.mjs");
  if (!existsSync(pkgEntry)) {
    fail(2, `@anomaly/tear is not installed in ${CLI_DIR}; run \`bun install\` in cli/`);
  }
  const mod = (await import(pathToFileURL(pkgEntry).href)) as {
    resolveTearBinaryPath: () => string;
  };
  try {
    return mod.resolveTearBinaryPath();
  } catch (error) {
    fail(2, error instanceof Error ? error.message : String(error));
  }
}

function tearEnv(): NodeJS.ProcessEnv {
  const existing = process.env.NODE_PATH;
  return {
    ...process.env,
    NODE_PATH: existing ? `${CLI_NODE_MODULES}${delimiter}${existing}` : CLI_NODE_MODULES,
    PBT_FAILURE_DIR: "none",
  };
}

interface RunResult {
  readonly variant: Variant;
  readonly exitCode: number;
  readonly report: TearReport;
  readonly rawOut: string;
}

function runVariant(tearBin: string, env: NodeJS.ProcessEnv, variant: Variant): Promise<RunResult> {
  const args = [
    "test",
    MODEL,
    ...(variant.bugName === null ? ["--fixed"] : ["--bug-name", variant.bugName]),
    "--runs",
    RUNS,
    "--seed",
    SEED,
    "--json",
  ];
  return new Promise((resolve) => {
    const child = spawn(tearBin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      fail(2, `tear failed to start: ${error.message}`);
    });
    child.once("close", (code) => {
      const status = code ?? 3;
      if (status !== 0 && status !== 1) {
        fail(2, `tear failed to run (exit ${status}) for ${variant.name}:\n${stdout}${stderr}`);
      }
      let report: TearReport;
      try {
        report = JSON.parse(stdout) as TearReport;
      } catch {
        fail(
          2,
          `tear emitted non-JSON output (exit ${status}) for ${variant.name}:\n${stdout}${stderr}`,
        );
      }
      resolve({ variant, exitCode: status, report, rawOut: `${stdout}${stderr}`.trim() });
    });
  });
}

function checkGuards(): string[] {
  const source = readFileSync(SERVICE, "utf8");
  const lockSource = readFileSync(LOCK, "utf8");
  const problems = [
    ...LOCK_GUARDS.filter((line) => !lockSource.includes(line)).map(
      (line) => `guard missing from cli/src/lock.ts: ${line}`,
    ),
    ...GUARDS.filter((line) => !source.includes(line)).map(
      (line) => `guard missing from cli/src/service.ts: ${line}`,
    ),
    ...ABSENT.filter((line) => source.includes(line)).map(
      (line) => `cli/src/service.ts has code the model rules out: ${line}`,
    ),
  ];
  const removals = source.split(ONCE).length - 1;
  if (removals !== 1) {
    problems.push(
      `cli/src/service.ts has ${removals} \`${ONCE}\` calls; the model has one, before the bind`,
    );
  }
  return problems;
}

const problems = checkGuards();
const tearBin = await resolveTearBin();
const env = tearEnv();
const results = await Promise.all(VARIANTS.map((variant) => runVariant(tearBin, env, variant)));
const [code, ...mutants] = results;
if (!code) fail(2, "missing code variant result");

const codeOk =
  code.exitCode === 0 &&
  code.report.status === "pass" &&
  (code.report.coverage ?? []).every((entry) => entry.status === "met");

if (!codeOk) {
  console.log(`Tear output for ${code.variant.name}:\n${code.rawOut}\n`);
}
console.log(
  `Invariants on ${code.variant.name}: ${codeOk ? `hold (${code.report.passed ?? 0}/${code.report.runs ?? 0} runs, ${code.report.totalSteps ?? 0} steps)` : "BREAK"}`,
);

if (code.report.labels && code.report.labels.length > 0) {
  const summary = code.report.labels
    .map((label) => `${label.tag}=${label.trials}/${code.report.runs ?? 0} (${label.steps} steps)`)
    .join(", ");
  console.log(`Reach probes: ${summary}`);
}

let allMutantsBroke = true;
for (const mutant of mutants) {
  const operator = mutant.report.failure?.origin?.operator;
  const expected = mutant.variant.expectedInvariants ?? [];
  const brokeInvariant =
    mutant.exitCode === 1 &&
    mutant.report.status === "fail" &&
    typeof operator === "string" &&
    expected.includes(operator);
  if (!brokeInvariant) allMutantsBroke = false;
  if (brokeInvariant) {
    const invariant = operator.replace(/^assert:/, "");
    const steps = mutant.report.failure?.steps?.length;
    const stepText = typeof steps === "number" ? `, shrunk to ${steps} steps` : "";
    const token = mutant.report.failure?.replayToken ?? mutant.report.lastReplayToken;
    const tokenText = token ? ` [${token}]` : "";
    console.log(
      `Invariants on ${mutant.variant.name}: ${invariant} breaks, as expected${stepText}${tokenText}`,
    );
  } else {
    const detail = operator ? `unexpected failure ${operator}` : "HOLD (the check cannot fail)";
    console.log(`Invariants on ${mutant.variant.name}: ${detail}`);
  }
}

for (const problem of problems) console.log(problem);
process.exit(codeOk && allMutantsBroke && problems.length === 0 ? 0 : 1);
