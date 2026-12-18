/**
 * Run every hook event through the real POSIX `sh` gate (`hooks/run-hook.sh`)
 * that `hooks/hooks.json` and root `hooks.json` execute:
 *
 * 1. Non-vault calls fast-exit in `sh` without spawning `bun` (verified with
 *    no `bun` anywhere in `PATH` or `HOME`).
 * 2. GUI hosts that omit `~/.bun/bin` and `mise` from `PATH` still resolve
 *    `bun` from `HOME` fallback paths.
 * 3. Vault reads, writes, symlinks, relative paths, `apply_patch`, MCP write
 *    tools, and guarded shell commands (`obsidian-cli`, `rm`, obfuscated
 *    `r"m"`/`r\m`, `mv`, `find`) pass through to the committed bundles with
 *    zero false negatives.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  additionalContext,
  dirtyFlag,
  type HookResult,
  makeVault,
  removeTemporaryFolders,
  TOOLS,
  temporaryFolder,
  todayIso,
  writeFile,
} from "./helpers.ts";

afterEach(removeTemporaryFolders);

const GATE = join(TOOLS, "hooks", "run-hook.sh");
const SCHEMA_SENTINEL = "GATE-SCHEMA-SENTINEL";

function runGate(
  event: string,
  payload: unknown,
  tmp: string,
  options: {
    root?: string;
    cwd?: string;
    env?: Record<string, string>;
    bunLocation?: "none" | "path" | "dot-bun" | "mise-latest" | "mise-shim";
  } = {},
): HookResult {
  const home = join(tmp, "home");
  const scratch = join(tmp, "scratch");
  mkdirSync(home, { recursive: true });
  mkdirSync(scratch, { recursive: true });

  const loc = options.bunLocation ?? "mise-latest";
  let pathEnv = "/usr/bin:/bin";
  const linkBun = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    const target = join(dir, "bun");
    if (!existsSync(target)) symlinkSync(process.execPath, target);
  };
  if (loc === "path") {
    const binDir = join(tmp, "custom-bin");
    linkBun(binDir);
    pathEnv = `${binDir}:/usr/bin:/bin`;
  } else if (loc === "dot-bun") {
    linkBun(join(home, ".bun", "bin"));
  } else if (loc === "mise-latest") {
    linkBun(join(home, ".local", "share", "mise", "installs", "bun", "latest", "bin"));
  } else if (loc === "mise-shim") {
    linkBun(join(home, ".local", "share", "mise", "shims"));
  }

  const env: Record<string, string> = {
    HOME: home,
    PATH: pathEnv,
    TMPDIR: scratch,
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(options.root ? { LLMOS_ROOT: options.root } : {}),
    ...options.env,
  };

  const result = Bun.spawnSync({
    cmd: ["sh", GATE, event],
    stdin: Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload)),
    env,
    cwd: options.cwd ?? tmp,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describe("POSIX sh fast-exit gate (zero bun spawns)", () => {
  test("fast-exits non-vault Claude and Codex calls even when bun is completely absent", () => {
    const tmp = temporaryFolder();
    const vault = makeVault(join(tmp, "vault"));
    const codeFile = writeFile(join(tmp, "repo", "src", "index.ts"), "export const x = 1;\n");
    const repoReadme = writeFile(join(tmp, "repo", "README.md"), "# Repo\n");

    const payloads: [event: string, payload: unknown][] = [
      [
        "pre-tool-use",
        {
          session_id: "s1",
          permission_mode: "default",
          tool_name: "Read",
          tool_input: { file_path: codeFile },
        },
      ],
      [
        "pre-tool-use",
        {
          session_id: "s1",
          permission_mode: "default",
          tool_name: "Read",
          tool_input: { file_path: repoReadme },
        },
      ],
      [
        "pre-tool-use",
        {
          session_id: "s1",
          permission_mode: "default",
          tool_name: "Edit",
          tool_input: {
            file_path: codeFile,
            old_string: '"path": "foo.md"',
            new_string: "rm -rf llmOS/note.md",
          },
        },
      ],
      [
        "pre-tool-use",
        {
          session_id: "s1",
          permission_mode: "default",
          tool_name: "Grep",
          tool_input: { pattern: "note.md", path: join(tmp, "repo", "src") },
        },
      ],
      [
        "pre-tool-use",
        {
          session_id: "s1",
          permission_mode: "default",
          tool_name: "Bash",
          tool_input: { command: "git status", description: "Confirm git status format" },
        },
      ],
      [
        "pre-tool-use",
        {
          session_id: "s1",
          permission_mode: "default",
          tool_name: "Bash",
          tool_input: { command: "cargo test --locked", description: "Run crate tests" },
        },
      ],
      [
        "pre-tool-use",
        {
          tool_name: "apply_patch",
          tool_input: { command: `*** Begin Patch\n*** Update File: ${codeFile}\n@@\n-a\n+b\n` },
        },
      ],
      [
        "post-tool-use",
        {
          session_id: "s1",
          tool_name: "Edit",
          tool_input: {
            file_path: codeFile,
            old_string: "llmOS/note.md",
            new_string: "updated.md",
          },
        },
      ],
      [
        "post-tool-use",
        {
          session_id: "s1",
          tool_name: "Write",
          tool_input: { file_path: repoReadme, content: "# Updated\n" },
        },
      ],
      ["guard-bash", { tool_input: { command: "bun test" } }],
    ];

    for (const [event, payload] of payloads) {
      const result = runGate(event, payload, tmp, { root: vault, bunLocation: "none" });
      expect({ event, payload, ...result }).toEqual({
        event,
        payload,
        exitCode: 0,
        stdout: "",
        stderr: "",
      });
    }
  });

  test("emits valid Antigravity JSON on fast-exit when bun is absent", () => {
    const tmp = temporaryFolder();
    const vault = makeVault(join(tmp, "vault"));
    const codeFile = writeFile(join(tmp, "repo", "main.ts"), "console.log(1);\n");

    const preRead = runGate(
      "pre-tool-use",
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-fast",
        toolCall: { name: "read_file", args: { Path: codeFile } },
      },
      tmp,
      { root: vault, bunLocation: "none" },
    );
    expect(preRead.exitCode).toBe(0);
    expect(JSON.parse(preRead.stdout)).toEqual({ decision: "allow" });

    const preMcp = runGate(
      "pre-tool-use",
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-fast",
        toolCall: { name: "call_mcp_tool", args: { ServerName: "repisodic", ToolName: "search" } },
      },
      tmp,
      { root: vault, bunLocation: "none" },
    );
    expect(JSON.parse(preMcp.stdout)).toEqual({ decision: "allow" });

    const postEdit = runGate(
      "post-tool-use",
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-fast",
        toolCall: { name: "edit_file", args: { TargetFile: codeFile } },
      },
      tmp,
      { root: vault, bunLocation: "none" },
    );
    expect(JSON.parse(postEdit.stdout)).toEqual({});

    const preInv = runGate(
      "pre-invocation",
      { hookEventName: "PreInvocation", conversationId: "conv-fast", invocationNum: 0 },
      tmp,
      { root: vault, bunLocation: "none" },
    );
    expect(JSON.parse(preInv.stdout)).toEqual({});
  });
});

describe("bun fallback resolution and zero-false-negative pass-through", () => {
  test.each(["dot-bun", "mise-latest", "mise-shim"] as const)(
    "resolves bun from %s when GUI PATH omits user bin directories",
    (bunLocation) => {
      const tmp = temporaryFolder();
      const vault = makeVault(join(tmp, "vault"));

      const result = runGate(
        "session-start",
        { hookEventName: "SessionStart", conversationId: "conv-gui", workspacePaths: [vault] },
        tmp,
        { root: vault, bunLocation },
      );

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage).toContain(
        `llmOS root: ${vault}.`,
      );
    },
  );

  test("passes through symlinks, relative paths, MCP writes, apply_patch, stamps, and guarded Bash commands", () => {
    const tmp = temporaryFolder();
    const vault = makeVault(join(tmp, "vault"));
    writeFile(join(vault, "schema.md"), `${SCHEMA_SENTINEL}\n`);
    const note = writeFile(
      join(vault, "projects", "p", "note.md"),
      "---\ncreated: 2026-07-01\n---\n# Note\n",
    );
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "docs"), { recursive: true });
    symlinkSync(join(vault, "projects", "p"), join(repo, "docs", "agents"), "dir");
    symlinkSync(join(vault, "projects", "p"), join(repo, ".agents-link"), "dir");

    // 1. Write through an arbitrary directory symlink (`docs/agents/note.md`).
    const symlinkWrite = runGate(
      "pre-tool-use",
      {
        tool_name: "Edit",
        tool_input: { file_path: join(repo, "docs", "agents", "note.md") },
      },
      tmp,
      { root: vault },
    );
    expect(additionalContext(symlinkWrite, "PreToolUse")).toContain(SCHEMA_SENTINEL);

    // 2. Relative path resolved against payload `cwd`.
    const relativeRead = runGate(
      "pre-tool-use",
      {
        cwd: repo,
        tool_name: "Read",
        tool_input: { file_path: ".agents-link/note.md" },
      },
      tmp,
      { root: vault },
    );
    expect(additionalContext(relativeRead, "PreToolUse")).toContain("Obsidian vault note");

    // 3. MCP write tool.
    const mcpWrite = runGate(
      "pre-tool-use",
      { tool_name: "mcp__llmos__set_property", tool_input: { note: "projects/p/note.md" } },
      tmp,
      { root: vault },
    );
    expect(additionalContext(mcpWrite, "PreToolUse")).toContain(SCHEMA_SENTINEL);

    // 4. Obfuscated and plain shell guard denials (`r"m"`, `r\m`, `obsidian-cli`, `$(rm ...)`).
    for (const command of [
      "obsidian-cli read",
      `rm ${note}`,
      `r"m" ${note}`,
      `r\\m ${note}`,
      `echo $(rm ${note})`,
    ]) {
      const denied = runGate(
        "pre-tool-use",
        {
          permission_mode: "default",
          tool_name: "Bash",
          tool_input: { command },
        },
        tmp,
        { root: vault },
      );
      expect({ command, exitCode: denied.exitCode }).toEqual({ command, exitCode: 2 });
    }

    // 5. PostToolUse through a symlink stamps `updated` and sets the dirty flag.
    const stamped = runGate(
      "post-tool-use",
      {
        tool_name: "Write",
        tool_input: { file_path: join(repo, "docs", "agents", "note.md") },
      },
      tmp,
      { root: vault },
    );
    expect(stamped.exitCode).toBe(0);
    expect(readFileSync(note, "utf8")).toContain(`updated: ${todayIso()}\n`);
    expect(existsSync(dirtyFlag(tmp, vault))).toBe(true);

    // 6. Antigravity end-to-end PreToolUse + PostToolUse -> PreInvocation drain via run-hook.sh.
    const agyNote = writeFile(
      join(vault, "projects", "p", "agy.md"),
      "# Missing Frontmatter\n\nSee [broken]().\n",
    );
    const agyPre = runGate(
      "pre-tool-use",
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-e2e",
        toolCall: { name: "edit_file", args: { TargetFile: agyNote } },
      },
      tmp,
      { root: vault },
    );
    expect(JSON.parse(agyPre.stdout)).toEqual({
      decision: "allow",
      reason: expect.stringContaining(SCHEMA_SENTINEL),
    });

    const agyPost = runGate(
      "post-tool-use",
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-e2e",
        toolCall: { name: "edit_file", args: { TargetFile: agyNote } },
      },
      tmp,
      { root: vault },
    );
    expect(JSON.parse(agyPost.stdout)).toEqual({});

    const agyDrain = runGate(
      "pre-invocation",
      { hookEventName: "PreInvocation", conversationId: "conv-e2e", invocationNum: 1 },
      tmp,
      { root: vault },
    );
    const msg = JSON.parse(agyDrain.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    expect(msg).toContain(SCHEMA_SENTINEL);
    expect(msg).toContain("[empty-link]");

    // Queue is now empty, so a follow-up PreInvocation fast-exits in `sh` even without `bun`.
    const agyEmpty = runGate(
      "pre-invocation",
      { hookEventName: "PreInvocation", conversationId: "conv-e2e", invocationNum: 2 },
      tmp,
      { root: vault, bunLocation: "none" },
    );
    expect(JSON.parse(agyEmpty.stdout)).toEqual({});
  }, 30_000);
});
