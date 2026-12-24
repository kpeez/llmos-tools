/**
 * The OpenCode adapter (`opencode/llmos.ts`) driven the way OpenCode 2 drives a
 * plugin: `setup(ctx)` registers hooks, and each hook gets the event shapes
 * recorded from a real `opencode run` (v2.4.1). Native-only dispatch: invokes
 * `<native llmos> hook <event>` with zero Bun/JS bundle fallback.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isolatedEnv, makeVault, scratch } from "./helpers.ts";

type Hook = (event: Record<string, unknown>) => Promise<void>;

const SESSION = "ses_native_only";
const NOTE = "---\ncreated: 2026-07-01\n---\n# A note\n\nBody.\n";

let vault: string;
let folder: string;
const hooks = new Map<string, Hook>();
const saved = { ...process.env };

beforeAll(async () => {
  vault = makeVault({ "notes/n.md": NOTE, "notes/alpha.md": NOTE });
  folder = join(vault, "notes");
  Object.assign(process.env, isolatedEnv({ LLMOS_ROOT: vault }), {
    HOME: dirname(vault),
  });
  const adapter = (await import("../../opencode/llmos.ts")).default;
  const ctx = {
    location: { directory: folder },
    session: {
      hook: (name: string, fn: Hook) => hooks.set(`session.${name}`, fn),
      get: async () => ({ directory: folder }),
    },
    tool: { hook: (name: string, fn: Hook) => hooks.set(`tool.${name}`, fn) },
    event: { subscribe: () => (async function* () {})() },
  };
  adapter.setup(ctx as never);
});

afterAll(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});

describe("native-only hook dispatch in OpenCode", () => {
  test("LLMOS_HOOK_BIN invokes native hook subcommand without Bun on PATH", async () => {
    const dir = scratch("opencode-native");
    const stub = join(dir, "fake-llmos");
    writeFileSync(
      stub,
      [
        "#!/bin/sh",
        "stdin=$(cat)",
        'if [ "$1" != "hook" ]; then exit 99; fi',
        'case "$2" in',
        "session-start)",
        '  printf "NATIVE-SESSION-CONTEXT\\n"',
        "  ;;",
        "pre-tool-use)",
        '  case "$stdin" in',
        '  *DENY_ME*) printf "native-guard-denied\\n" >&2; exit 2 ;;',
        '  *) printf \'{"hookSpecificOutput":{"additionalContext":"NATIVE-PRE"}}\\n\' ;;',
        "  esac",
        "  ;;",
        "post-tool-use)",
        '  printf \'{"hookSpecificOutput":{"additionalContext":"NATIVE-POST"}}\\n\'',
        "  ;;",
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(stub, 0o755);

    const prevPath = process.env.PATH;
    const prevHome = process.env.HOME;
    const prevHookBin = process.env.LLMOS_HOOK_BIN;
    const prevBin = process.env.LLMOS_BIN;
    try {
      process.env.PATH = "/usr/bin:/bin";
      process.env.HOME = dir;
      process.env.LLMOS_HOOK_BIN = stub;
      delete process.env.LLMOS_BIN;

      const system: unknown[] = [];
      await hooks.get("session.context")?.({ sessionID: SESSION, system });
      expect(system).toEqual([{ type: "text", text: "NATIVE-SESSION-CONTEXT" }]);

      await expect(
        hooks.get("tool.execute.before")?.({
          tool: "shell",
          id: "call_native_deny",
          sessionID: SESSION,
          input: { command: "echo DENY_ME" },
        }),
      ).rejects.toThrow("native-guard-denied");

      const input = { path: join(folder, "n.md"), content: NOTE };
      await hooks.get("tool.execute.before")?.({
        tool: "write",
        id: "call_native_write",
        sessionID: SESSION,
        input,
      });
      const afterEvent = {
        tool: "write",
        id: "call_native_write",
        sessionID: SESSION,
        input,
        status: "completed",
        result: { content: [{ type: "text", text: "ok" }] },
      };
      await hooks.get("tool.execute.after")?.(afterEvent);
      expect(afterEvent.result.content.at(-1)?.text).toBe(
        "[llmOS vault]\nNATIVE-PRE\n\nNATIVE-POST",
      );
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevHookBin === undefined) delete process.env.LLMOS_HOOK_BIN;
      else process.env.LLMOS_HOOK_BIN = prevHookBin;
      if (prevBin === undefined) delete process.env.LLMOS_BIN;
      else process.env.LLMOS_BIN = prevBin;
    }
  });

  test("rejects .ts symlinks and non-native shell scripts, fails open without Bun fallback, and accepts real native binary", async () => {
    const dir = scratch("opencode-ts-symlink");
    const localBin = join(dir, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const fakeTs = join(dir, "llmos.ts");
    writeFileSync(fakeTs, "console.log('nope');\n");
    symlinkSync(fakeTs, join(localBin, "llmos"));

    const fakePlugin = join(dir, "plugin");
    mkdirSync(join(fakePlugin, "dist", "bin"), { recursive: true });
    const fakeScript = join(fakePlugin, "dist", "bin", "llmos");
    writeFileSync(fakeScript, "#!/bin/sh\necho SHOULD-NOT-RUN >&2\nexit 99\n");
    chmodSync(fakeScript, 0o755);

    const prevHome = process.env.HOME;
    const prevPlugin = process.env.LLMOS_PLUGIN_ROOT;
    const prevHookBin = process.env.LLMOS_HOOK_BIN;
    const prevBin = process.env.LLMOS_BIN;
    const prevPath = process.env.PATH;
    try {
      process.env.HOME = dir;
      process.env.LLMOS_PLUGIN_ROOT = fakePlugin;
      delete process.env.LLMOS_HOOK_BIN;
      delete process.env.LLMOS_BIN;
      process.env.PATH = "/usr/bin:/bin";

      // Fails open cleanly when no native binary exists (never runs Bun or shell script).
      await expect(
        hooks.get("tool.execute.before")?.({
          tool: "shell",
          id: "call_fail_open",
          sessionID: "ses_no_native",
          input: { command: "rm n.md" },
        }),
      ).resolves.toBeUndefined();

      // A real Mach-O/ELF native executable at ~/.local/bin/llmos IS auto-discovered.
      const nativeHome = scratch("opencode-real-native");
      const nativeLocalBin = join(nativeHome, ".local", "bin");
      mkdirSync(nativeLocalBin, { recursive: true });
      const echoBin = Bun.which("echo") ?? "/bin/echo";
      symlinkSync(echoBin, join(nativeLocalBin, "llmos"));
      process.env.HOME = nativeHome;
      const system: unknown[] = [];
      await hooks.get("session.context")?.({ sessionID: "ses_autodiscover_native", system });
      expect(system).toEqual([{ type: "text", text: "hook session-start" }]);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevPlugin === undefined) delete process.env.LLMOS_PLUGIN_ROOT;
      else process.env.LLMOS_PLUGIN_ROOT = prevPlugin;
      if (prevHookBin === undefined) delete process.env.LLMOS_HOOK_BIN;
      else process.env.LLMOS_HOOK_BIN = prevHookBin;
      if (prevBin === undefined) delete process.env.LLMOS_BIN;
      else process.env.LLMOS_BIN = prevBin;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });
});
