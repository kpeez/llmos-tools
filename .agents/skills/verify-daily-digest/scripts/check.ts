#!/usr/bin/env bun
/**
 * Model-check the daily digest's note write directly against real production
 * code (`cli/src/digest.ts`, `cli/src/write.ts`, `cli/src/daily.ts`,
 * `cli/src/lock.ts`, `cli/src/template.ts`) using `@anomaly/tear`.
 *
 * Exits 0 only when:
 * 1. `NoThoughtLost` and all companion invariants hold across every generated
 *    interleaving on real `processDay` + `appendThought` + raw Obsidian writes,
 *    and every reach probe in `cover` executes;
 * 2. Real `withNoteLock` enforces mutual exclusion on a real SQLite lock file;
 * 3. Real-code stale-write mutants of `cli/src/digest.ts` fail specifically on
 *    `assert:NoThoughtLost` (proving the check catches stale overwrites on both
 *    absent-note and existing-note branches).
 *
 * Exits 1 on a rule/coverage/mutant failure, and 2 when `@anomaly/tear` is not
 * installed in `cli/node_modules`.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tryLock, vaultLockPath } from "../../../../cli/src/lock.ts";
import { WriteRefused } from "../../../../cli/src/vault-file.ts";
import { withNoteLock } from "../../../../cli/src/write.ts";

const RUNS = 60;
const SEED = 42;

const SKILL = fileURLToPath(new URL("..", import.meta.url));
const REPO = fileURLToPath(new URL("../../../..", import.meta.url));
const CLI_DIR = join(REPO, "cli");
const CLI_SRC = join(CLI_DIR, "src");
const DIGEST_TS = join(CLI_SRC, "digest.ts");
const TEAR_TEST = fileURLToPath(new URL("./daily-digest.tear.ts", import.meta.url));
const TEAR_ENTRY = join(CLI_DIR, "node_modules", "@anomaly", "tear", "index.mjs");

const RECHECK_IF = "if (existsSync(notePath)) {";
const REREAD_WRITE =
  "atomicWrite(notePath, replaceBlock(readText(resolveInVault(root, noteFile)), block));";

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
  status: string;
}

interface TearFailure {
  origin?: { property?: string; operator?: string; verdict?: string };
  kind?: { kind?: string; step?: number; phase?: string; name?: string; message?: string };
  steps?: unknown[];
  step?: number;
  replayToken?: string;
}

interface TearReport {
  testId?: string;
  runs: number;
  passed: number;
  failedRuns: number;
  totalSteps: number;
  status: string;
  verdict?: string;
  failure?: TearFailure | null;
  failures?: TearFailure[];
  lastReplayToken?: string | null;
  labels?: TearLabel[];
  coverage?: TearCoverage[];
}

function fail(code: number, message: string): never {
  console.error(message);
  process.exit(code);
}

async function resolveTearBin(): Promise<string> {
  if (!existsSync(TEAR_ENTRY)) {
    fail(2, `@anomaly/tear is not installed at ${TEAR_ENTRY}; run \`bun install\` in cli/`);
  }
  const mod = (await import(pathToFileURL(TEAR_ENTRY).href)) as {
    resolveTearBinaryPath: () => string;
  };
  return mod.resolveTearBinaryPath();
}

function runTearSuite(
  tearBin: string,
  extraEnv?: Record<string, string>,
): { status: number; report: TearReport | null; stdout: string; stderr: string } {
  const result = spawnSync(
    tearBin,
    ["test", TEAR_TEST, "--runs", String(RUNS), "--seed", String(SEED), "--json"],
    {
      cwd: REPO,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_PATH: join(CLI_DIR, "node_modules"),
        PBT_FAILURE_DIR: "none",
        ...extraEnv,
      },
    },
  );
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  let report: TearReport | null = null;
  if (stdout.trim() !== "") {
    try {
      report = JSON.parse(stdout) as TearReport;
    } catch {
      report = null;
    }
  }
  return { status: result.status ?? 3, report, stdout, stderr };
}

function failureIdentities(report: TearReport | null): string[] {
  if (!report) return [];
  const ids: string[] = [];
  const collect = (f: TearFailure | null | undefined): void => {
    if (!f) return;
    if (typeof f.origin?.operator === "string") ids.push(f.origin.operator);
    else if (typeof f.kind?.name === "string") ids.push(`assert:${f.kind.name}`);
  };
  collect(report.failure);
  for (const f of report.failures ?? []) collect(f);
  return ids;
}

function checkWithNoteLock(): void {
  const work = mkdtempSync(join(tmpdir(), "verify-daily-digest-lock-"));
  const prevState = process.env.XDG_STATE_HOME;
  const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
  try {
    const vault = join(work, "vault");
    const state = join(work, "state");
    mkdirSync(vault, { recursive: true });
    mkdirSync(state, { recursive: true, mode: 0o700 });
    process.env.XDG_STATE_HOME = state;
    process.env.GIT_CEILING_DIRECTORIES = realpathSync(work);

    const lockPath = vaultLockPath(vault, "notes", realpathSync(vault), process.env);
    const held = tryLock(lockPath);
    if (held === null) {
      fail(1, "withNoteLock check failed: could not acquire initial scratch lock");
    }
    try {
      let ranWhileLocked = false;
      let refused = false;
      try {
        withNoteLock(
          vault,
          () => {
            ranWhileLocked = true;
          },
          30,
        );
      } catch (error) {
        if (error instanceof WriteRefused) refused = true;
        else throw error;
      }
      if (ranWhileLocked || !refused) {
        fail(1, "withNoteLock check failed: entered critical section while lock was held");
      }
    } finally {
      held.release();
    }

    const acquired = withNoteLock(vault, () => "acquired", 250);
    if (acquired !== "acquired") {
      fail(1, "withNoteLock check failed: did not run after lock release");
    }
    console.log("withNoteLock mutual exclusion: holds");
  } finally {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
    rmSync(work, { recursive: true, force: true });
  }
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function rewriteRelativeImports(source: string): string {
  return source.replaceAll(/from "\.\/([^"]+)"/g, (_match, rel: string) => {
    return `from "${pathToFileURL(join(CLI_SRC, rel)).href}"`;
  });
}

interface MutantSpec {
  name: string;
  description: string;
  mutate: (source: string) => string;
}

const MUTANTS: readonly MutantSpec[] = [
  {
    name: "stale-snapshot",
    description:
      'Write = "stale" (uses pre-model `text` snapshot for both absent and present note)',
    mutate: (source) =>
      source
        .replace(RECHECK_IF, 'if (text !== "") {')
        .replace(REREAD_WRITE, "atomicWrite(notePath, replaceBlock(text, block));"),
  },
  {
    name: "stale-existing-only",
    description: "writes pre-model `text` only when the note already existed before summarize()",
    mutate: (source) =>
      source.replace(
        REREAD_WRITE,
        'atomicWrite(notePath, replaceBlock(text !== "" ? text : readText(resolveInVault(root, noteFile)), block));',
      ),
  },
  {
    name: "stale-absent-only",
    description:
      'checks pre-model `text !== ""` instead of re-checking `existsSync(notePath)` after summarize()',
    mutate: (source) => source.replace(RECHECK_IF, 'if (text !== "") {'),
  },
];

function runMutantProof(tearBin: string): boolean {
  const original = readFileSync(DIGEST_TS, "utf8");
  for (const anchor of [RECHECK_IF, REREAD_WRITE]) {
    const count = countOccurrences(original, anchor);
    if (count !== 1) {
      console.error(
        `mutant setup error: expected 1 occurrence of ${JSON.stringify(anchor)} in cli/src/digest.ts, found ${count}`,
      );
      return false;
    }
  }

  let allCaught = true;
  for (const spec of MUTANTS) {
    const work = mkdtempSync(join(tmpdir(), `verify-daily-digest-mutant-${spec.name}-`));
    try {
      const mutated = spec.mutate(original);
      if (mutated === original) {
        console.error(`mutant ${spec.name}: mutation produced no change`);
        allCaught = false;
        continue;
      }
      const mutantFile = join(work, "digest.ts");
      writeFileSync(mutantFile, rewriteRelativeImports(mutated));

      const res = runTearSuite(tearBin, { VERIFY_DIGEST_MODULE: mutantFile });
      const ids = failureIdentities(res.report);
      const caughtNoThoughtLost =
        res.status === 1 &&
        res.report?.status === "fail" &&
        ids.some((id) => id === "assert:NoThoughtLost");

      if (!caughtNoThoughtLost) {
        console.error(
          `mutant ${spec.name} (${spec.description}): EXPECTED assert:NoThoughtLost failure, got exit=${res.status} status=${res.report?.status ?? "none"} ids=${JSON.stringify(ids)}`,
        );
        if (res.stderr.trim() !== "") console.error(res.stderr.trim());
        allCaught = false;
      } else {
        const token = res.report?.failure?.replayToken ?? res.report?.lastReplayToken ?? "";
        const shrunkSteps = res.report?.failure?.steps?.length ?? "?";
        const message = res.report?.failure?.kind?.message ?? "";
        console.log(
          `mutant ${spec.name}: breaks on assert:NoThoughtLost (shrunk to ${shrunkSteps} step(s), ${message}, token ${token})`,
        );
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return allCaught;
}

function cleanupStrayFailureDirs(): void {
  for (const dir of [
    join(REPO, ".tear-failures"),
    join(CLI_DIR, ".tear-failures"),
    join(SKILL, ".tear-failures"),
  ]) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const started = Date.now();
  const tearBin = await resolveTearBin();

  try {
    // 1. Run Tear MBT suite against real cli/src/digest.ts
    const realRun = runTearSuite(tearBin);
    if (realRun.status !== 0 || realRun.report?.status !== "pass") {
      console.error("NoThoughtLost / daily-digest suite on real cli/src/digest.ts: FAILED");
      if (realRun.report?.failure) {
        console.error(JSON.stringify(realRun.report.failure, null, 2));
      } else if (realRun.stdout.trim() !== "") {
        console.error(realRun.stdout.trim());
      }
      if (realRun.stderr.trim() !== "") console.error(realRun.stderr.trim());
      process.exit(realRun.status === 0 ? 1 : realRun.status);
    }

    const r = realRun.report;
    console.log(
      `NoThoughtLost on real cli/src/digest.ts: holds (${r.passed}/${r.runs} trials, ${r.totalSteps} steps, seed=${SEED})`,
    );
    console.log("Reach probes:");
    for (const cov of r.coverage ?? []) {
      const label = (r.labels ?? []).find((l) => l.tag === cov.label);
      const steps = label?.steps ?? 0;
      console.log(
        `  ${cov.label.padEnd(28)} ${String(cov.trials).padStart(2)}/${r.runs} trials (${cov.percent.toFixed(1).padStart(5)}% >= ${cov.minPercent}%), ${steps} steps [${cov.status}]`,
      );
    }

    // 2. Verify real withNoteLock mutual exclusion
    checkWithNoteLock();

    // 3. Prove the Tear suite catches real-code stale-write mutants
    const mutantsCaught = runMutantProof(tearBin);
    if (!mutantsCaught) process.exit(1);

    const elapsedSec = ((Date.now() - started) / 1000).toFixed(2);
    console.log(`verify-daily-digest: PASS (${elapsedSec}s)`);
  } finally {
    cleanupStrayFailureDirs();
  }
}

await main();
