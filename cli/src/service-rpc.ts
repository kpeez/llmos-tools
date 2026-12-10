/**
 * Lightweight client helpers for the llmOS service (`service.ts`): Unix-socket
 * RPC, daemon launch, and background embed requests. Imports no qmd SDK code,
 * so bundled hooks (`dist/hooks.js`) can call it without pulling in `@tobilu/qmd`.
 */

import { existsSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { stateDir } from "./heartbeat.ts";
import { MEMORY_COLLECTION, qmdLocation } from "./qmd-location.ts";
import { startDetached } from "./run.ts";
import type { ServiceStatus } from "./service.ts";

export type Env = Record<string, string | undefined>;

export const SERVICE_COLLECTIONS = ["llmos", MEMORY_COLLECTION] as const;
/** A Unix socket path must fit `sockaddr_un` (104 bytes on macOS). */
export const MAX_SOCKET_PATH = 100;

export interface ServicePaths {
  dir: string;
  socket: string;
  lock: string;
}

export function servicePaths(env: Env): ServicePaths {
  const dir = stateDir(env);
  return { dir, socket: join(dir, "service.sock"), lock: join(dir, "service.lock.db") };
}

/** `LLMOS_SERVICE=off` turns the service off: clients never connect to it or start it. */
export function serviceDisabled(env: Env): boolean {
  return env.LLMOS_SERVICE === "off";
}

export type Reply =
  | { kind: "ok"; result: unknown }
  | { kind: "error"; code: string; message: string }
  | { kind: "down" }
  /** The service did not answer in time, or answered something unreadable. */
  | { kind: "failed"; message: string };

function exchange(socketPath: string, line: string, timeoutMs: number): Promise<Reply> {
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const socket = net.connect(socketPath);
    const finish = (reply: Reply): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reply);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => finish({ kind: "failed", message: "no answer in time" }));
    socket.once("connect", () => socket.write(line));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const answer = JSON.parse(buffer.slice(0, newline)) as {
          ok?: unknown;
          result?: unknown;
          error?: { code?: unknown; message?: unknown };
        };
        if (answer.ok === true) finish({ kind: "ok", result: answer.result });
        else {
          finish({
            kind: "error",
            code: String(answer.error?.code ?? "internal"),
            message: String(answer.error?.message ?? "the service failed"),
          });
        }
      } catch {
        finish({ kind: "failed", message: "the answer is not JSON" });
      }
    });
    socket.once("close", () =>
      finish({ kind: "failed", message: "the service closed the socket" }),
    );
    // A socket that cannot connect (no file, or a file nobody listens on) is a service that is down.
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish(
        socket.connecting || error.syscall === "connect"
          ? { kind: "down" }
          : { kind: "failed", message: error.message },
      ),
    );
  });
}

let nextId = 1;

/** Call `method` on the service of this host. Never throws. */
export function callService(
  env: Env,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 120_000,
): Promise<Reply> {
  if (serviceDisabled(env)) return Promise.resolve({ kind: "down" });
  const line = `${JSON.stringify({ id: nextId++, method, params })}\n`;
  return exchange(servicePaths(env).socket, line, timeoutMs);
}

/** The service's status, or null when none runs. Starts nothing. */
export async function serviceStatus(env: Env): Promise<ServiceStatus | null> {
  const reply = await callService(env, "status", {}, 5000);
  return reply.kind === "ok" ? (reply.result as ServiceStatus) : null;
}

const CLI = resolve(import.meta.dir, "..");

export interface StartServiceOptions {
  /** Queue this collection for background embedding as soon as the service binds. */
  embed?: string;
  /** Explicit `llmos` executable path (used by bundled hooks outside `cli/`). */
  cliPath?: string;
}

/**
 * Start `llmos service serve` detached, and return at once: the caller does
 * its work itself while the service starts. When launched from `cli/`, it runs
 * in the install folder with Bun's `.env` and `bunfig.toml` loading off, as
 * the MCP launcher's server does, because the caller's folder is the session's
 * project. Two starts at the same moment end as one service (`service.ts`).
 */
export function startService(env: Env, options: StartServiceOptions = {}): void {
  if (serviceDisabled(env)) return;
  if (Buffer.byteLength(servicePaths(env).socket) > MAX_SOCKET_PATH) return;
  const embedArgs = options.embed ? ["--embed", options.embed] : [];
  const argv = options.cliPath
    ? [options.cliPath, "service", "serve", ...embedArgs]
    : [
        process.execPath,
        "--no-install",
        "--no-env-file",
        "--config=/dev/null",
        join(CLI, "bin", "llmos.ts"),
        "service",
        "serve",
        ...embedArgs,
      ];
  try {
    startDetached(argv, {
      ...(options.cliPath ? {} : { cwd: CLI }),
      // libggml-metal aborts at exit with a loaded model unless this is set (bin/llmos.ts).
      env: { ...env, GGML_METAL_NO_RESIDENCY: "1" },
    });
  } catch {}
}

export type EmbedTriggerOutcome = "disabled" | "no-index" | "queued" | "started" | "skipped";

/**
 * Ask the warm llmOS service to embed `collection` in the background after a
 * vault write. With `start: true`, starts the warm service detached with
 * `--embed <collection>` when no service is running yet. Never creates a
 * missing qmd index and never throws.
 */
export async function requestVaultEmbed(
  env: Env,
  collection = "llmos",
  options: { start?: boolean; update?: boolean; cliPath?: string } = {},
): Promise<EmbedTriggerOutcome> {
  if (serviceDisabled(env)) return "disabled";
  const location = qmdLocation(env);
  if (!existsSync(location.dbPath)) return "no-index";
  const reply = await callService(
    env,
    "embed",
    {
      collection,
      index: location.dbPath,
      ...(options.update ? { update: true } : {}),
    },
    2000,
  );
  if (reply.kind === "ok") return "queued";
  if (reply.kind === "down" && options.start) {
    startService(env, { embed: collection, cliPath: options.cliPath });
    return "started";
  }
  return "skipped";
}
