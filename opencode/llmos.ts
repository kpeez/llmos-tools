/**
 * The llmOS hooks for OpenCode 2, as a server plugin. It runs the same bundles
 * as Claude Code (`dist/pre-tool-use.js`, `dist/hooks.js` of the installed
 * plugin) and sends them the payload they read for Claude Code. Install it as
 * a real file: OpenCode skips a plugin whose file is a symbolic link.
 *
 *   cp ~/.local/share/llmos/current/opencode/llmos.ts ~/.config/opencode/plugins/llmos.ts
 *
 * Every adapter failure lets the tool call run; only a guard denial fails it.
 */

import { spawn } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";

const SCRIPT_EXTS = new Set([".ts", ".js", ".mjs"]);
const PRE_TOOL_USE_MS = 10_000;
const STOP_MS = 30_000;

function homeDir(): string {
  return process.env.HOME || homedir();
}

function pluginRoot(): string {
  return process.env.LLMOS_PLUGIN_ROOT || join(homeDir(), ".local", "share", "llmos", "current");
}

// The heartbeat names the agent from this path (`hookAgent` in `cli/src/hooks/heartbeat.ts`).
function markerPath(): string {
  return join(
    process.env.XDG_CONFIG_HOME || join(homeDir(), ".config"),
    "opencode",
    "plugins",
    "llmos",
  );
}

/** OpenCode tool names as the Claude Code tools the hooks know. */
const CLAUDE_TOOLS: Record<string, string> = {
  shell: "Bash",
  read: "Read",
  grep: "Grep",
  glob: "Glob",
  write: "Write",
  edit: "Edit",
};

interface ToolEvent {
  tool: string;
  id: string;
  sessionID: string;
  input?: Record<string, unknown>;
  status?: string;
  result?: { content?: unknown[] };
}
interface Context {
  location: { directory: string };
  session: {
    hook(
      name: "context",
      fn: (e: { sessionID: string; system: unknown[] }) => Promise<void>,
    ): unknown;
    get(input: { sessionID: string }): Promise<{ directory?: string }>;
  };
  tool: { hook(name: string, fn: (e: ToolEvent) => Promise<void>): unknown };
  event: {
    subscribe(options: { types: string[]; signal: AbortSignal }): AsyncIterable<{
      data: { sessionID: string };
    }>;
  };
}
interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** OpenCode expands `~` and `~/…` in a shell `workdir`; `~user` stays a plain relative name. */
function withHome(path: string): string {
  const home = homeDir();
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isScriptPath(path: string): boolean {
  if (SCRIPT_EXTS.has(extname(path).toLowerCase())) return true;
  try {
    return SCRIPT_EXTS.has(extname(realpathSync(path)).toLowerCase());
  } catch {
    return false;
  }
}

function isNativeMagic(buf: Uint8Array): boolean {
  if (buf.length < 4) return false;
  const b0 = buf[0];
  const b1 = buf[1];
  const b2 = buf[2];
  const b3 = buf[3];
  // ELF: 7f 45 4c 46
  if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) return true;
  // Mach-O 32/64 (big and little endian)
  if (b0 === 0xfe && b1 === 0xed && b2 === 0xfa && (b3 === 0xce || b3 === 0xcf)) return true;
  if ((b0 === 0xce || b0 === 0xcf) && b1 === 0xfa && b2 === 0xed && b3 === 0xfe) return true;
  // Mach-O Universal / Fat (32/64, big and little endian)
  if (b0 === 0xca && b1 === 0xfe && b2 === 0xba && (b3 === 0xbe || b3 === 0xbf)) return true;
  if ((b0 === 0xbe || b0 === 0xbf) && b1 === 0xba && b2 === 0xfe && b3 === 0xca) return true;
  return false;
}

function isNativeBinary(path: string): boolean {
  if (!isExecutableFile(path) || isScriptPath(path)) return false;
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = new Uint8Array(4);
    const bytes = readSync(fd, buf, 0, 4, 0);
    return bytes === 4 && isNativeMagic(buf);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function nativeBin(): string | null {
  for (const raw of [process.env.LLMOS_HOOK_BIN, process.env.LLMOS_BIN]) {
    if (!raw) continue;
    const candidate = withHome(raw);
    if (isExecutableFile(candidate) && !isScriptPath(candidate)) return candidate;
  }
  for (const candidate of [
    join(pluginRoot(), "dist", "bin", "llmos"),
    join(homeDir(), ".local", "bin", "llmos"),
  ]) {
    if (isNativeBinary(candidate)) return candidate;
  }
  return null;
}

function bun(): string {
  const home = homeDir();
  const found = (process.env.PATH ?? "")
    .split(":")
    .filter(Boolean)
    .map((dir) => join(dir, "bun"));
  const fallbacks = [
    join(home, ".local", "share", "mise", "shims", "bun"),
    join(home, ".bun", "bin", "bun"),
  ];
  return [...found, ...fallbacks].find((path) => existsSync(path)) ?? "bun";
}

function start(bundle: string, event: string, timeout: number, detached = false) {
  const native = nativeBin();
  const cmd = native ?? bun();
  const args = native
    ? ["hook", event]
    : ["--no-env-file", "--config=/dev/null", join(pluginRoot(), "dist", bundle), event];
  return spawn(cmd, args, {
    env: { ...process.env, PLUGIN_ROOT: markerPath() },
    stdio: ["pipe", detached ? "ignore" : "pipe", detached ? "ignore" : "pipe"],
    detached,
    timeout,
  });
}

/** Run one hook event; null when the hook cannot run (no bundle, no `bun`, a timeout). */
function run(bundle: string, event: string, payload: object, timeout: number): Promise<Ran | null> {
  return new Promise((resolve) => {
    try {
      const child = start(bundle, event, timeout);
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code === null ? null : { code, stdout, stderr }));
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify(payload));
    } catch {
      resolve(null);
    }
  });
}

/** The context a hook wrote: plain stdout (`session-start`) or `additionalContext` JSON. */
function contextOf(ran: Ran | null): string | null {
  const text = ran?.code === 0 ? ran.stdout.trim() : "";
  if (!text) return null;
  try {
    const context = JSON.parse(text)?.hookSpecificOutput?.additionalContext;
    return typeof context === "string" && context ? context : null;
  } catch {
    return text;
  }
}

function setup(ctx: Context) {
  const folders = new Map<string, Promise<string>>();
  const sessionContexts = new Map<string, Promise<string | null>>();
  const toolContexts = new Map<string, string>();

  const folderOf = (sessionID: string): Promise<string> => {
    let folder = folders.get(sessionID);
    if (!folder) {
      folder = ctx.session
        .get({ sessionID })
        .then((session) => session.directory || ctx.location.directory)
        .catch(() => ctx.location.directory);
      folders.set(sessionID, folder);
    }
    return folder;
  };

  const payload = async (e: {
    sessionID: string;
    input?: Record<string, unknown>;
    tool?: string;
  }) => {
    const input = e.input ?? {};
    const folder = await folderOf(e.sessionID);
    const workdir = typeof input.workdir === "string" && input.workdir ? input.workdir : null;
    return {
      session_id: e.sessionID,
      cwd: workdir ? resolve(folder, withHome(workdir)) : folder,
      tool_name: e.tool ? CLAUDE_TOOLS[e.tool] : undefined,
      tool_input: input,
    };
  };

  ctx.session.hook("context", async (e) => {
    let started = sessionContexts.get(e.sessionID);
    if (!started) {
      started = payload(e)
        .then((body) => run("hooks.js", "session-start", body, 10_000))
        .then(contextOf);
      sessionContexts.set(e.sessionID, started);
    }
    const text = await started;
    if (text) e.system.push({ type: "text", text });
  });

  ctx.tool.hook("execute.before", async (e) => {
    if (!CLAUDE_TOOLS[e.tool]) return;
    const ran = await run("pre-tool-use.js", "pre-tool-use", await payload(e), PRE_TOOL_USE_MS);
    if (ran?.code === 2) throw new Error(ran.stderr.trim() || "Blocked by the llmOS vault guard.");
    const context = contextOf(ran);
    if (context) toolContexts.set(e.id, context);
  });

  ctx.tool.hook("execute.after", async (e) => {
    const notes = [toolContexts.get(e.id)];
    toolContexts.delete(e.id);
    if (e.status !== "completed" || !CLAUDE_TOOLS[e.tool]) return;
    if (e.tool === "write" || e.tool === "edit") {
      const ran = await run("hooks.js", "post-tool-use", await payload(e), PRE_TOOL_USE_MS);
      notes.push(contextOf(ran) ?? undefined);
    }
    const text = notes.filter(Boolean).join("\n\n");
    if (text) {
      e.result = {
        ...e.result,
        content: [...(e.result?.content ?? []), { type: "text", text: `[llmOS vault]\n${text}` }],
      };
    }
  });

  const controller = new AbortController();
  void (async () => {
    const turns = ctx.event.subscribe({
      types: ["session.execution.succeeded"],
      signal: controller.signal,
    });
    for await (const event of turns) {
      const body = await payload({ sessionID: event.data.sessionID });
      try {
        const child = start("hooks.js", "stop", STOP_MS, true);
        child.on("error", () => {});
        child.stdin?.on("error", () => {});
        child.stdin?.end(JSON.stringify(body));
        child.unref();
      } catch {}
    }
  })().catch(() => {});
  return () => controller.abort();
}

export default { id: "llmos", setup };
