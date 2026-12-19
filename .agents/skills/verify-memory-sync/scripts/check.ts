#!/usr/bin/env bun
/**
 * Model-check the shared-memory Git sync (`cli/src/hooks/sync.ts` and the
 * digest push in `cli/src/digest.ts`, both through `cli/src/git.ts`) and its
 * lock (`cli/src/lock.ts`) with `@anomaly/tear`.
 *
 * Runs every case in CASES and compares each result with what it expects:
 * the rules hold on the code (with every reach probe hit), break on each
 * mutant with the expected invariant (so the check can still fail), and hold
 * on the 2-run token-file control. Every line in GUARDS must still be in its
 * source file, so the models stay tied to the code. Exits 0 only when all of
 * that is true, 1 otherwise, and 2 when `tear` cannot run.
 */

import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const SKILL = dirname(SCRIPTS);
const REPO = join(SKILL, "..", "..", "..");
const CLI_NODE_MODULES = join(REPO, "cli", "node_modules");
const SEED = process.env.TEAR_SEED ?? "42";

/** Each line the models assume, as it appears in the source file. */
const GUARDS: Record<string, string[]> = {
  "cli/src/git.ts": [
    'const origin = revParse(repo, "origin/main");',
    'const tip = revParse(repo, "HEAD");',
    '["merge", "--ff-only", "--quiet", target]',
    '["commit-tree", lines[0] ?? "", "-p", head, "-p", origin, "-m", message],',
    "const refused = fastForward(repo, id, timeout);",
    "const changed = changedBetween(checkout, origin, tip);",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: verbatim source guard from cli/src/git.ts
    '["push", "--quiet", "origin", `${tip}:refs/heads/main`],',
  ],
  "cli/src/hooks/sync.ts": [
    "const commitError = commit(gate, paths, COMMIT_MESSAGE);",
    "const published = publish(gate, {",
    "allowed: (path) => SHARED_MEMORY_PATH.test(path),",
    'held = tryLock(joinPath(commonDir, "llmos-sync.lock.db"));',
    "held.release();",
  ],
  "cli/src/lock.ts": [
    'db.exec("BEGIN EXCLUSIVE");',
    'if ((error as { code?: unknown }).code === "SQLITE_BUSY") return null;',
    "return { release: () => db.close() };",
  ],
  "cli/src/digest.ts": [
    "const commitError = staged ? commit(checkout, inRepo, message) : null;",
    "const published = publish(checkout, {",
    "return DAILY_NOTE.test(path) || path === DIGEST_NOTE || SHARED_MEMORY_PATH.test(path);",
  ],
};

interface Case {
  label: string;
  file: "memory-sync.tear.ts" | "sync-lock.tear.ts";
  testId: string;
  runs: number;
  /** Expected invariant name when `expect === "breaks"`; display label otherwise. */
  invariant?: string;
  expect: "holds" | "breaks";
  /** Why a break on the code is expected: a known finding, not a mutant. */
  finding?: string;
}

const CASES: Case[] = [
  {
    label: "sync, code",
    file: "memory-sync.tear.ts",
    testId: "sync-code",
    runs: 500,
    expect: "holds",
  },
  {
    label: "sync, code, no lock at all",
    file: "memory-sync.tear.ts",
    testId: "sync-code-no-lock",
    runs: 500,
    expect: "holds",
  },
  {
    label: "sync, names mutant",
    file: "memory-sync.tear.ts",
    testId: "sync-names-no-remote-revert",
    runs: 1000,
    invariant: "NoRemoteRevert",
    expect: "breaks",
  },
  {
    label: "sync, names mutant",
    file: "memory-sync.tear.ts",
    testId: "sync-names-no-local-loss",
    runs: 1000,
    invariant: "NoLocalLoss",
    expect: "breaks",
  },
  {
    label: "sync, names mutant",
    file: "memory-sync.tear.ts",
    testId: "sync-names-only-checked-push",
    runs: 1000,
    invariant: "OnlyCheckedPush",
    expect: "breaks",
  },
  {
    label: "sync + digest push, code",
    file: "memory-sync.tear.ts",
    testId: "sync-digest-code",
    runs: 500,
    expect: "holds",
  },
  {
    label: "sync + digest push, code, no lock at all",
    file: "memory-sync.tear.ts",
    testId: "sync-digest-code-no-lock",
    runs: 500,
    expect: "holds",
  },
  {
    label: "sync + digest push, rebase mutant, no private notes",
    file: "memory-sync.tear.ts",
    testId: "sync-digest-rebase-no-local-loss",
    runs: 1000,
    invariant: "NoLocalLoss",
    expect: "breaks",
  },
  {
    label: "sync + digest push, rebase mutant",
    file: "memory-sync.tear.ts",
    testId: "sync-digest-rebase-only-checked-push",
    runs: 1000,
    invariant: "OnlyCheckedPush",
    expect: "breaks",
  },
  {
    label: "lock, code, 2 runs",
    file: "sync-lock.tear.ts",
    testId: "lock-code-2-runs",
    runs: 500,
    expect: "holds",
  },
  {
    label: "lock, code, 3 runs",
    file: "sync-lock.tear.ts",
    testId: "lock-code-3-runs",
    runs: 500,
    expect: "holds",
  },
  {
    label: "lock, rm mutant, 2 runs",
    file: "sync-lock.tear.ts",
    testId: "lock-rm-2-runs",
    runs: 1000,
    invariant: "MutualExclusion",
    expect: "breaks",
  },
  {
    label: "lock, token-file mutant, 2 runs",
    file: "sync-lock.tear.ts",
    testId: "lock-token-2-runs",
    runs: 500,
    expect: "holds",
  },
  {
    label: "lock, token-file mutant, 3 runs",
    file: "sync-lock.tear.ts",
    testId: "lock-token-3-runs",
    runs: 1000,
    invariant: "MutualExclusion",
    expect: "breaks",
  },
];

interface TearStep {
  step?: { op?: string; run?: string; edit?: string };
  reply?: unknown;
}

interface TearLabel {
  tag: string;
  trials: number;
  steps: number;
  percent: number;
}

interface TearCoverage {
  label: string;
  minPercent: number;
  trials: number;
  percent: number;
  status: "met" | "insufficient";
}

interface TearReport {
  status: "pass" | "fail";
  verdict?: string;
  runs: number;
  passed: number;
  failedRuns: number;
  totalSteps: number;
  failure: {
    kind?: { kind?: string; name?: string; message?: string };
    origin?: { operator?: string };
    steps?: TearStep[];
    replayToken?: string;
  } | null;
  labels?: TearLabel[];
  coverage?: TearCoverage[];
}

function fail(code: number, message: string): never {
  console.error(message);
  process.exit(code);
}

async function resolveTearBin(): Promise<string> {
  const tearEntry = join(CLI_NODE_MODULES, "@anomaly", "tear", "index.mjs");
  if (!existsSync(tearEntry)) {
    fail(
      2,
      `cannot find ${tearEntry}; install dependencies in cli/ with \`cd cli && bun install\``,
    );
  }
  const mod = (await import(pathToFileURL(tearEntry).href)) as {
    resolveTearBinaryPath: () => string;
  };
  try {
    return mod.resolveTearBinaryPath();
  } catch (error) {
    fail(
      2,
      `cannot resolve tear binary: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function formatTrace(steps: TearStep[] | undefined): string[] {
  if (!steps) return [];
  return steps.map((entry) => {
    if (typeof entry.reply === "string") return entry.reply;
    const op = entry.step?.op ?? "?";
    if (entry.step?.run) return `${op}(${entry.step.run})`;
    if (entry.step?.edit) return `${op}(${entry.step.edit})`;
    return op;
  });
}

async function runCase(tearBin: string, c: Case) {
  const target = join(SCRIPTS, c.file);
  const started = performance.now();
  const proc = Bun.spawn(
    [
      tearBin,
      "test",
      target,
      "--test",
      c.testId,
      "--runs",
      String(c.runs),
      "--seed",
      SEED,
      "--json",
    ],
    {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        NODE_PATH: CLI_NODE_MODULES,
        PBT_FAILURE_DIR: "none",
      },
    },
  );
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const seconds = ((performance.now() - started) / 1000).toFixed(2);

  if (status !== 0 && status !== 1) {
    fail(2, `tear failed to run ${c.label} (${c.testId}, exit ${status}):\n${stdout}${stderr}`);
  }
  let report: TearReport;
  try {
    report = JSON.parse(stdout) as TearReport;
  } catch (error) {
    fail(
      2,
      `tear returned invalid JSON for ${c.label} (${c.testId}): ${
        error instanceof Error ? error.message : String(error)
      }\n${stdout}${stderr}`,
    );
  }

  const coverage = report.coverage ?? [];
  const unmet = coverage.filter((entry) => entry.status !== "met");
  const broken =
    report.failure?.kind?.name ?? report.failure?.origin?.operator?.replace(/^assert:/, "");
  const holds = status === 0 && report.status === "pass" && unmet.length === 0;

  return {
    holds,
    status,
    report,
    broken,
    unmet,
    trace: formatTrace(report.failure?.steps),
    replayToken: report.failure?.replayToken,
    seconds,
  };
}

const missing = Object.entries(GUARDS).flatMap(([file, lines]) => {
  const source = readFileSync(join(REPO, file), "utf8");
  return lines.filter((line) => !source.includes(line)).map((line) => ({ file, line }));
});

const tearBin = await resolveTearBin();
const results: Awaited<ReturnType<typeof runCase>>[] = [];
const queue = CASES.map((c, i) => [c, i] as const);
const lanes = Math.max(1, Math.min(4, availableParallelism()));
await Promise.all(
  Array.from({ length: lanes }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      results[next[1]] = await runCase(tearBin, next[0]);
    }
  }),
);

let ok = true;
for (const [i, c] of CASES.entries()) {
  const r = results[i];
  if (!r) fail(2, `no result for ${c.label}`);
  const expectedRuleMet =
    c.expect === "holds"
      ? r.holds
      : !r.holds &&
        r.report.failedRuns > 0 &&
        (c.invariant === undefined || r.broken === c.invariant);
  ok &&= expectedRuleMet;

  const what = c.invariant ?? (c.file === "sync-lock.tear.ts" ? "MutualExclusion" : "all rules");
  const result = r.holds
    ? "holds"
    : r.unmet.length > 0 && r.report.failedRuns === 0
      ? `coverage UNMET (${r.unmet.map((u) => u.label).join(", ")})`
      : `${r.broken ?? "a rule"} BREAKS`;

  console.log(
    `${expectedRuleMet ? "ok  " : "FAIL"} ${c.label}, ${what}: ${result} (expected ${c.expect}; ${r.report.runs} runs, ${r.report.totalSteps} steps, ${r.seconds} s)`,
  );

  if (r.holds && expectedRuleMet && (r.report.labels?.length ?? 0) > 0) {
    const probes = (r.report.labels ?? [])
      .map((l) => `${l.tag}=${l.trials}/${r.report.passed} (${l.percent.toFixed(1)}%)`)
      .join(", ");
    console.log(`     probes: ${probes}`);
  }
  if (!r.holds && expectedRuleMet) {
    console.log(`     trace (${r.trace.length} steps): ${r.trace.join(" -> ")}`);
    if (r.replayToken) {
      console.log(
        `     replay: tear test .agents/skills/verify-memory-sync/scripts/${c.file} --test ${c.testId} --replay ${r.replayToken}`,
      );
    }
    if (c.finding) console.log(`     ${c.finding}`);
  }
  if (!expectedRuleMet) {
    if (r.holds) {
      console.log(
        c.finding
          ? "     The finding no longer reproduces: confirm the code fixed it, then expect holds here and update SKILL.md."
          : "     The mutant no longer breaks the rule: the check can no longer fail. Fix the model or the mutant.",
      );
    } else if (r.unmet.length > 0 && r.report.failedRuns === 0) {
      console.log(
        `     Reach probes unmet: ${r.unmet.map((u) => `${u.label} (${u.trials} trials)`).join(", ")}`,
      );
    } else {
      console.log(
        `     Unexpected failure (${r.broken ?? "unknown"}): ${r.report.failure?.kind?.message ?? JSON.stringify(r.report.failure)}`,
      );
      if (r.trace.length > 0) console.log(`     trace: ${r.trace.join(" -> ")}`);
    }
  }
}

for (const { file, line } of missing) {
  console.log(`guard missing from ${file}: ${line}`);
  console.log("     The code the model describes changed: update the model first, then GUARDS.");
}
process.exit(ok && missing.length === 0 ? 0 : 1);
