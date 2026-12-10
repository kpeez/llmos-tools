/**
 * Stop: update the qmd keyword index of the `llmos` collection, and of the
 * `memory` collection when it exists, only if a write to the configured vault
 * left its dirty flag (`../dirty.ts`), in this session or in any other process.
 *
 * After the keyword scan succeeds and clears the dirty flag, it triggers
 * background embedding for `llmos` so vectors stay fresh without blocking the
 * turn: it asks the warm llmOS service (`service.ts`) to embed `llmos`, starts
 * `llmos service serve --embed llmos` detached when the service is down, or
 * runs `qmd embed -c llmos` detached when only `qmd` is on `PATH`. Nothing runs
 * when `LLMOS_SERVICE=off` or no qmd index exists yet.
 *
 * It runs `llmos reindex --no-embed` when `llmos` is on `PATH`; a reindex of
 * `llmos` also scans `memory`. If that install lacks the flag or the verb, or
 * fails, it runs `qmd update -c llmos`, which scans every collection (qmd's
 * `update` ignores `-c`). The flag clears only after one of them succeeds, and
 * only when no write set it again during the reindex, so a failure stays
 * retryable. A failure prints a short diagnostic on stderr and never
 * blocks the turn. A turn that did not touch the vault spawns nothing. This
 * hook never imports qmd itself.
 *
 * The commands' stdout goes to the hook's stderr: a harness may read a Stop
 * hook's stdout as JSON, and `llmos reindex` prints a JSON report.
 */

import { existsSync } from "node:fs";
import { clearDirty, dirtyToken } from "../dirty.ts";
import { qmdLocation } from "../qmd-location.ts";
import { run as runProcess, startDetached } from "../run.ts";
import { callService, serviceDisabled, startService } from "../service-rpc.ts";
import { COLLECTION, resolvedRoot } from "./common.ts";

export function warn(message: string): void {
  process.stderr.write(`llmos qmd hook: ${message}\n`);
}

/**
 * One run gets 10 s; the hook deadline (`../run.ts`) cuts both runs and the
 * memory sync (`sync.ts`) short together. A timed-out reindex keeps the
 * dirty flag, and the next Stop retries it.
 */
const REINDEX_TIMEOUT_MS = 10_000;
const TIMED_OUT = "timed out";

/** Run `command`, all its output on stderr; a description of the failure, or `null` on success. */
function run(label: string, command: string[]): string | null {
  try {
    const result = runProcess(command, {
      stdin: "ignore",
      stdout: 2,
      stderr: "inherit",
      timeoutMs: REINDEX_TIMEOUT_MS,
    });
    if (result.exitCode === 0) return null;
    if (result.skipped) return `${label} skipped: no time left before the hook deadline`;
    if (result.timedOut) return `${label} ${TIMED_OUT}`;
    return `${label} exited ${result.exitCode ?? result.signalCode}`;
  } catch (error) {
    return `${label} failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Ask the warm llmOS service to embed `llmos` in the background, or start it
 * detached with `--embed llmos` when down (falling back to detached `qmd embed`
 * when `llmos` is absent). Never blocks on embedding and never creates an index.
 */
async function triggerEmbed(cli: string | null): Promise<void> {
  if (serviceDisabled(process.env)) return;
  const dbPath = qmdLocation(process.env).dbPath;
  if (!existsSync(dbPath)) return;
  const reply = await callService(
    process.env,
    "embed",
    { collection: COLLECTION, index: dbPath },
    2000,
  );
  if (reply.kind === "ok") return;
  if (reply.kind === "down") {
    if (cli !== null) {
      startService(process.env, { embed: COLLECTION, cliPath: cli });
      return;
    }
    const qmd = Bun.which("qmd");
    if (qmd !== null) {
      try {
        startDetached([qmd, "embed", "-c", COLLECTION], {
          env: { ...process.env, GGML_METAL_NO_RESIDENCY: "1" },
        });
      } catch {}
    }
  }
}

export async function stop(): Promise<void> {
  const root = resolvedRoot();
  if (root === null) return;
  const token = dirtyToken(root);
  if (token === null) return;
  const failures: string[] = [];
  const cli = Bun.which("llmos");
  if (cli !== null) {
    const failure = run("llmos reindex --no-embed", [cli, "reindex", "--no-embed"]);
    if (failure === null) {
      clearDirty(root, token);
      await triggerEmbed(cli);
      return;
    }
    failures.push(failure);
    // A timeout is not a missing verb: qmd update would only spend the budget again.
    if (failure.endsWith(TIMED_OUT)) {
      warn(`${failure}; dirty flag retained for retry`);
      return;
    }
  }
  const failure = run("qmd update", ["qmd", "update", "-c", COLLECTION]);
  if (failure === null) {
    if (failures.length > 0) warn(`${failures[0]}; ran qmd update instead`);
    clearDirty(root, token);
    await triggerEmbed(null);
    return;
  }
  failures.push(failure);
  warn(`${failures.join("; ")}; dirty flag retained for retry`);
}
