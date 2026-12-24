/**
 * The OpenCode adapter (`opencode/llmos.ts`) driven the way OpenCode 2 drives a
 * plugin: `setup(ctx)` registers hooks, and each hook gets the event shapes
 * recorded from a real `opencode run` (v2.4.1). The adapter runs the committed
 * bundles against a temporary vault, never the machine's.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isolatedEnv, makeVault, read, scratch } from "./helpers.ts";

type Hook = (event: Record<string, unknown>) => Promise<void>;

const TOOLS = join(import.meta.dir, "..", "..");
const SESSION = "ses_test";
const ROOT_SESSION = "ses_vault_root";
const OUTSIDE_SESSION = "ses_outside";
const NOTE = "---\ncreated: 2026-07-01\n---\n# A note\n\nBody.\n";

let vault: string;
let folder: string;
const hooks = new Map<string, Hook>();
const saved = { ...process.env };

beforeAll(async () => {
  vault = makeVault({ "notes/n.md": NOTE, "notes/alpha.md": NOTE });
  folder = join(vault, "notes");
  Object.assign(process.env, isolatedEnv({ LLMOS_ROOT: vault, LLMOS_PLUGIN_ROOT: TOOLS }), {
    HOME: dirname(vault),
  });
  const adapter = (await import("../../opencode/llmos.ts")).default;
  const ctx = {
    location: { directory: folder },
    session: {
      hook: (name: string, fn: Hook) => hooks.set(`session.${name}`, fn),
      get: async ({ sessionID }: { sessionID: string }) => ({
        directory:
          sessionID === ROOT_SESSION
            ? vault
            : sessionID === OUTSIDE_SESSION
              ? process.cwd()
              : folder,
      }),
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

const before = (tool: string, input: Record<string, unknown>) =>
  hooks.get("tool.execute.before")?.({ tool, id: `call_${tool}`, sessionID: SESSION, input });

describe("the vault guard in OpenCode", () => {
  test.each([
    ["rm of a note by relative path", "rm n.md"],
    ["rm of a note after another command", "ls && rm n.md"],
    ["mv of a note", "mv n.md moved.md"],
  ])("denies %s on the shell tool", async (_name, command) => {
    await expect(before("shell", { command })).rejects.toThrow(/orphans any wikilinks/);
  });

  test("denies a relative rm run in another folder through workdir", async () => {
    await expect(before("shell", { command: "rm notes/n.md", workdir: vault })).rejects.toThrow(
      /orphans any wikilinks/,
    );
  });

  test("denies rm through a relative workdir, with the bundle running outside the vault", async () => {
    expect(process.cwd().startsWith(vault)).toBe(false);
    await expect(
      hooks.get("tool.execute.before")?.({
        tool: "shell",
        id: "call_relative",
        sessionID: ROOT_SESSION,
        input: { command: "rm alpha.md", workdir: "notes" },
      }),
    ).rejects.toThrow(/orphans any wikilinks/);
  });

  test("denies rm through a workdir that starts with ~", async () => {
    await expect(
      hooks.get("tool.execute.before")?.({
        tool: "shell",
        id: "call_home",
        sessionID: OUTSIDE_SESSION,
        input: { command: "rm alpha.md", workdir: `~/${basename(vault)}/notes` },
      }),
    ).rejects.toThrow(/orphans any wikilinks/);
  });

  test.each([
    ["a command that touches no note", "ls"],
    ["rm of a file that is not a note", "rm scratch.txt"],
  ])("allows %s", async (_name, command) => {
    await expect(before("shell", { command })).resolves.toBeUndefined();
  });
});

describe("the vault hooks in OpenCode", () => {
  test("the session context carries the vault guidance, once per session", async () => {
    const system: unknown[] = [];
    await hooks.get("session.context")?.({ sessionID: SESSION, system });
    expect(JSON.stringify(system)).toContain("llmOS");
    const again: unknown[] = [];
    await hooks.get("session.context")?.({ sessionID: SESSION, system: again });
    expect(again).toEqual(system);
  });

  test("a write to a vault note is stamped and its result carries the authoring contract", async () => {
    const path = join(folder, "n.md");
    const input = { path, content: NOTE };
    await before("write", input);
    const event = {
      tool: "write",
      id: "call_write",
      sessionID: SESSION,
      input,
      status: "completed",
      result: { content: [{ type: "text", text: "Created file" }] },
    };
    await hooks.get("tool.execute.after")?.(event);
    expect(read(vault, "notes/n.md")).toMatch(/updated:/);
    const content = (event.result as { content: { text: string }[] }).content;
    expect(content.at(-1)?.text).toStartWith("[llmOS vault]");
  });
});

describe("native-first hook dispatch in OpenCode", () => {
  test("LLMOS_HOOK_BIN bypasses Bun completely on pre-tool-use, post-tool-use, and session-start", async () => {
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
      // Strip bun from PATH and point HOME at an empty temp dir so Bun cannot be resolved.
      process.env.PATH = "/usr/bin:/bin";
      process.env.HOME = dir;
      process.env.LLMOS_HOOK_BIN = stub;
      delete process.env.LLMOS_BIN;

      const system: unknown[] = [];
      await hooks.get("session.context")?.({ sessionID: "ses_native_only", system });
      expect(system).toEqual([{ type: "text", text: "NATIVE-SESSION-CONTEXT" }]);

      await expect(
        hooks.get("tool.execute.before")?.({
          tool: "shell",
          id: "call_native_deny",
          sessionID: "ses_native_only",
          input: { command: "echo DENY_ME" },
        }),
      ).rejects.toThrow("native-guard-denied");

      const input = { path: join(folder, "n.md"), content: NOTE };
      await hooks.get("tool.execute.before")?.({
        tool: "write",
        id: "call_native_write",
        sessionID: "ses_native_only",
        input,
      });
      const afterEvent = {
        tool: "write",
        id: "call_native_write",
        sessionID: "ses_native_only",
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

  test("ignores ~/.local/bin/llmos symlinked to a .ts script and non-native shell scripts, accepts real native binary", async () => {
    const dir = scratch("opencode-ts-symlink");
    const localBin = join(dir, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    symlinkSync(join(TOOLS, "cli", "bin", "llmos.ts"), join(localBin, "llmos"));

    const fakePlugin = join(dir, "plugin");
    mkdirSync(join(fakePlugin, "dist", "bin"), { recursive: true });
    symlinkSync(
      join(TOOLS, "dist", "pre-tool-use.js"),
      join(fakePlugin, "dist", "pre-tool-use.js"),
    );
    symlinkSync(
      join(TOOLS, "dist", "shell-grammar.js"),
      join(fakePlugin, "dist", "shell-grammar.js"),
    );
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
      // Both ~/.local/bin/llmos (-> .ts) and <plugin>/dist/bin/llmos (#!/bin/sh) are rejected;
      // falls back to dist/pre-tool-use.js and enforces the real vault guard.
      await expect(before("shell", { command: "rm n.md" })).rejects.toThrow(
        /orphans any wikilinks/,
      );

      // A real Mach-O/ELF native executable at ~/.local/bin/llmos IS auto-discovered without Bun.
      const nativeHome = scratch("opencode-real-native");
      const nativeLocalBin = join(nativeHome, ".local", "bin");
      mkdirSync(nativeLocalBin, { recursive: true });
      const echoBin = Bun.which("echo") ?? "/bin/echo";
      symlinkSync(echoBin, join(nativeLocalBin, "llmos"));
      process.env.HOME = nativeHome;
      process.env.PATH = "/usr/bin:/bin";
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
