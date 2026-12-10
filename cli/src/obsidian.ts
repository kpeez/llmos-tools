/**
 * The obsidian-cli subprocess, for the vault move that only the running app
 * can do while rewriting every backlink (`move` and `file-inbox`). Every other
 * write is a headless file write (`write.ts`).
 *
 * The argv is `obsidian-cli vault=<root folder name> <verb> ...`, passed as a
 * list, so no value needs shell quoting. Because obsidian-cli exits 0 on some
 * errors, every call checks output for `Error:` lines and `moveNote` verifies
 * the source and destination on disk after the CLI returns.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, posix } from "node:path";
import { markDirty } from "./dirty.ts";
import { run as runProcess } from "./run.ts";
import { resolveInVault } from "./vault-file.ts";
import { newTarget } from "./write.ts";

/** A move in a running app takes seconds; a hung app must not hold the CLI. */
const OBSIDIAN_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT = 124;

export const EXIT_OBSIDIAN_NOT_RUNNING = 3;

const LINK_SETTING_GET = "app.vault.getConfig('alwaysUpdateLinks')";
const LINK_SETTING_SET = "app.vault.setConfig('alwaysUpdateLinks', true)";

// The closed-app message seen in a live test (2026-07-17) was "The CLI is
// unable to find Obsidian. Please make sure Obsidian is running and try
// again." The other signals are best-effort.
const NOT_RUNNING_SIGNALS = [
  "unable to find obsidian",
  "not running",
  "connection refused",
  "econnrefused",
  "could not connect",
  "unable to connect",
  "no vault is open",
];

export class ObsidianNotRunning extends Error {
  override name = "ObsidianNotRunning";
}

export class ObsidianCliError extends Error {
  override name = "ObsidianCliError";
}

/** Runs obsidian-cli with an argv and returns its result; replaceable in tests. */
export type ObsidianRunner = (argv: string[]) => {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export interface MoveResult {
  from: string;
  to: string;
  status: "moved" | "timed-out-moved";
  output: string;
}

export const spawnObsidian: ObsidianRunner = (argv) => {
  const result = runProcess(["obsidian-cli", ...argv], {
    stdout: "pipe",
    stderr: "pipe",
    timeoutMs: OBSIDIAN_TIMEOUT_MS,
  });
  if (result.timedOut) {
    return {
      exitCode: EXIT_TIMEOUT,
      stdout: "",
      stderr: `obsidian-cli timed out after ${OBSIDIAN_TIMEOUT_MS / 1000} s`,
    };
  }
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

function invokeObsidian(argv: string[], run: ObsidianRunner): ReturnType<ObsidianRunner> {
  try {
    return run(argv);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") {
      throw new ObsidianNotRunning(
        "obsidian-cli is not on PATH -- is Obsidian installed and running?",
      );
    }
    throw error;
  }
}

function combinedOutput(result: { stdout: string; stderr: string }): string {
  return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
}

function isNotRunning(output: string): boolean {
  const lower = output.toLowerCase();
  return NOT_RUNNING_SIGNALS.some((signal) => lower.includes(signal));
}

function hasCliErrorLine(output: string): boolean {
  return /^Error:/m.test(output);
}

function isTrueResult(output: string): boolean {
  return /^(?:=>\s*)?true$/.test(output.trim());
}

/** Exact filename existence check, safe for case-only renames on case-insensitive filesystems. */
function exactFileExists(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return readdirSync(dirname(path)).includes(basename(path));
  } catch {
    return false;
  }
}

/**
 * Evaluate one JavaScript expression in the running Obsidian app for the vault
 * at `root`. Never marks the vault dirty.
 */
export function evalObsidian(
  root: string,
  code: string,
  run: ObsidianRunner = spawnObsidian,
): string {
  const result = invokeObsidian([`vault=${basename(root)}`, "eval", `code=${code}`], run);
  const output = combinedOutput(result);
  if (isNotRunning(output)) {
    throw new ObsidianNotRunning(`obsidian-cli could not reach a running Obsidian app: ${output}`);
  }
  if (result.exitCode !== 0 || hasCliErrorLine(output)) {
    throw new ObsidianCliError(`obsidian-cli eval failed: ${output || `exit ${result.exitCode}`}`);
  }
  return result.stdout.trim();
}

/**
 * Confirm Obsidian's "Automatically update internal links" setting is enabled
 * in the running app before a move, enabling and reading it back when needed.
 */
export function ensureAutoUpdateLinks(root: string, run: ObsidianRunner = spawnObsidian): void {
  const current = evalObsidian(root, LINK_SETTING_GET, run);
  if (isTrueResult(current)) return;
  evalObsidian(root, LINK_SETTING_SET, run);
  const verified = evalObsidian(root, LINK_SETTING_GET, run);
  if (!isTrueResult(verified)) {
    throw new ObsidianCliError(
      `obsidian-cli could not confirm alwaysUpdateLinks is enabled (got ${JSON.stringify(verified)}); note was not moved`,
    );
  }
}

interface CandidateDestination {
  relative: string;
  real: string;
}

function moveCandidates(root: string, fromPath: string, to: string): CandidateDestination[] {
  const rawDest = newTarget(root, to);
  if (to.endsWith("/") || (existsSync(rawDest) && statSync(rawDest).isDirectory())) {
    const folder = to.replace(/\/+$/, "");
    const relative = posix.normalize(`${folder}/${basename(fromPath)}`);
    return [{ relative, real: newTarget(root, relative) }];
  }
  if (to.endsWith(".md")) {
    const relative = posix.normalize(to);
    return [{ relative, real: newTarget(root, relative) }];
  }
  const asFile = posix.normalize(`${to}.md`);
  const asFolder = posix.normalize(`${to}/${basename(fromPath)}`);
  return [
    { relative: asFile, real: newTarget(root, asFile) },
    { relative: asFolder, real: newTarget(root, asFolder) },
  ];
}

/**
 * Move or rename the note at vault-relative `fromPath` to `to` through the
 * running Obsidian app so backlinks are rewritten. Verifies `alwaysUpdateLinks`
 * first and verifies the actual filesystem state after `obsidian-cli` returns,
 * because the CLI exits 0 on some errors and Obsidian finishes a move even if
 * the client times out.
 */
export function moveNote(
  root: string,
  fromPath: string,
  to: string,
  run: ObsidianRunner = spawnObsidian,
): MoveResult {
  const sourceReal = resolveInVault(root, fromPath);
  const candidates = moveCandidates(root, fromPath, to);
  const expectedLabel = candidates[0]?.relative ?? to;
  for (const candidate of candidates) {
    if (candidate.real === sourceReal) {
      throw new ObsidianCliError(`source and destination are the same note: ${fromPath}`);
    }
    if (exactFileExists(candidate.real)) {
      throw new ObsidianCliError(`destination already exists: ${candidate.relative}`);
    }
  }

  ensureAutoUpdateLinks(root, run);

  const argv = [`vault=${basename(root)}`, "move", `path=${fromPath}`, `to=${to}`];
  const result = invokeObsidian(argv, run);
  const output = combinedOutput(result);
  const sourcePresent = exactFileExists(sourceReal);
  const landed = candidates.find((candidate) => exactFileExists(candidate.real)) ?? null;

  if (result.exitCode === EXIT_TIMEOUT) {
    if (!sourcePresent && landed !== null) {
      markDirty(root);
      return {
        from: fromPath,
        to: landed.relative,
        status: "timed-out-moved",
        output: result.stdout,
      };
    }
    if (sourcePresent) {
      throw new ObsidianCliError(
        `obsidian-cli move timed out; '${fromPath}' is still in place (Obsidian may still run it): ${output}`,
      );
    }
    throw new ObsidianCliError(
      `obsidian-cli move timed out; '${fromPath}' is gone and '${expectedLabel}' was not found: ${output}`,
    );
  }

  if (sourcePresent && isNotRunning(output)) {
    throw new ObsidianNotRunning(`obsidian-cli could not reach a running Obsidian app: ${output}`);
  }

  if (result.exitCode !== 0 || hasCliErrorLine(output)) {
    if (sourcePresent) {
      throw new ObsidianCliError(
        `obsidian-cli move failed ('${fromPath}' is still in place): ${output || `exit ${result.exitCode}`}`,
      );
    }
    if (landed !== null) {
      markDirty(root);
      throw new ObsidianCliError(
        `obsidian-cli move reported an error even though '${fromPath}' moved to '${landed.relative}': ${output}`,
      );
    }
    throw new ObsidianCliError(
      `obsidian-cli move failed and '${fromPath}' is no longer at its original path: ${output || `exit ${result.exitCode}`}`,
    );
  }

  if (!sourcePresent && landed !== null) {
    markDirty(root);
    return { from: fromPath, to: landed.relative, status: "moved", output: result.stdout };
  }
  if (sourcePresent && landed === null) {
    throw new ObsidianCliError(
      `obsidian-cli move exited 0 but '${fromPath}' is still in place and '${expectedLabel}' was not created${output ? `: ${output}` : ""}`,
    );
  }
  if (sourcePresent && landed !== null) {
    throw new ObsidianCliError(
      `obsidian-cli move left both '${fromPath}' and '${landed.relative}' on disk`,
    );
  }
  throw new ObsidianCliError(
    `obsidian-cli move exited 0 and removed '${fromPath}', but '${expectedLabel}' was not found`,
  );
}

/**
 * Run one obsidian-cli verb on the note at vault-relative `path` and return
 * its stdout. Throws `ObsidianNotRunning` when obsidian-cli is missing or
 * cannot reach the app, and `ObsidianCliError` for any other failure (including
 * exit-0 `Error:` output).
 */
export function runObsidian(
  root: string,
  verb: string,
  path: string,
  params: Record<string, string>,
  run: ObsidianRunner = spawnObsidian,
): string {
  const argv = [`vault=${basename(root)}`, verb, `path=${path}`];
  for (const [key, value] of Object.entries(params)) argv.push(`${key}=${value}`);
  const result = invokeObsidian(argv, run);
  const output = combinedOutput(result);
  if (isNotRunning(output)) {
    throw new ObsidianNotRunning(`obsidian-cli could not reach a running Obsidian app: ${output}`);
  }
  if (result.exitCode !== 0 || hasCliErrorLine(output)) {
    throw new ObsidianCliError(
      `obsidian-cli ${verb} failed: ${output || `exit ${result.exitCode}`}`,
    );
  }
  markDirty(root);
  return result.stdout;
}
