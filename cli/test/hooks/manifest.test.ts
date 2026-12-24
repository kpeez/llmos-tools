/**
 * Manifest and native wrapper invariants for the zero-Bun llmOS plugin:
 * - `hooks/run-hook.sh` and `hooks/run-mcp.sh` are valid POSIX sh, invoke the
 *   native Blood binary (`llmos hook <event>` / `llmos mcp`), and never call
 *   `bun` or `dist/*.js`.
 * - `.mcp.json`, `.codex-mcp.json`, and `mcp_config.json` all route through
 *   `hooks/run-mcp.sh` (Codex approvals match Blood `llmos-mcp/mcp_names.blood`).
 * - `hooks/hooks.json`, `hooks.json`, and Hermes timeouts match Blood
 *   `llmos-hooks/src/hook_limits.blood`, with `HOOK_RESERVE_MS < 1000`.
 * - The plugin root holds no `package.json`.
 */

import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const TOOLS = resolve(import.meta.dir, "../../..");
const COMMAND = /^sh "\$CLAUDE_PLUGIN_ROOT"\/hooks\/run-hook\.sh ([a-z-]+)$/;
const AGY_COMMAND = /^sh \.\/hooks\/run-hook\.sh ([a-z-]+)$/;

const EVENTS = new Set([
  "session-start",
  "pre-tool-use",
  "guard-bash",
  "post-tool-use",
  "pre-invocation",
  "stop",
]);

function json(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(TOOLS, path), "utf8"));
}

function readBloodHookLimits(): { timeouts: Record<string, number>; reserveMs: number } {
  const src = readFileSync(join(TOOLS, "blood/crates/llmos-hooks/src/hook_limits.blood"), "utf8");
  const reserveMatch = /pub const HOOK_RESERVE_MS:\s*u64\s*=\s*(\d+)/.exec(src);
  if (!reserveMatch) throw new Error("HOOK_RESERVE_MS not found in hook_limits.blood");
  const reserveMs = Number(reserveMatch[1]);
  const timeouts: Record<string, number> = {};
  const pattern = /event == "([a-z-]+)"\s*\{\s*\.Some\((\d+)\)/g;
  for (const m of src.matchAll(pattern)) {
    timeouts[m[1] as string] = Number(m[2]);
  }
  return { timeouts, reserveMs };
}

function readBloodMcpNames(): { serverName: string; readTools: string[]; writeTools: string[] } {
  const src = readFileSync(join(TOOLS, "blood/crates/llmos-mcp/mcp_names.blood"), "utf8");
  const serverMatch = /pub const SERVER_NAME:\s*str\s*=\s*"([^"]+)"/.exec(src);
  if (!serverMatch) throw new Error("SERVER_NAME not found in mcp_names.blood");
  const listOf = (fn: string): string[] => {
    const block = new RegExp(`pub fn ${fn}\\(\\) -> Vec<str> \\{\\s*\\[([\\s\\S]*?)\\]`).exec(src);
    if (!block) throw new Error(`${fn} not found in mcp_names.blood`);
    return [...(block[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
  };
  return {
    serverName: serverMatch[1] as string,
    readTools: listOf("read_tools"),
    writeTools: listOf("write_tools"),
  };
}

type Groups = { matcher?: string; hooks: { command: string; timeout: number }[] }[];

test("hooks/run-hook.sh and hooks/run-mcp.sh are valid POSIX sh with zero Bun/JS runtime refs", () => {
  for (const rel of ["hooks/run-hook.sh", "hooks/run-mcp.sh"]) {
    const path = join(TOOLS, rel);
    expect(existsSync(path)).toBe(true);
    const syntax = Bun.spawnSync({ cmd: ["sh", "-n", path], stdout: "pipe", stderr: "pipe" });
    expect(syntax.exitCode).toBe(0);
    expect(syntax.stderr.toString()).toBe("");
    const script = readFileSync(path, "utf8");
    expect(script).not.toMatch(/\bbun\b/);
    expect(script).not.toContain("dist/hooks.js");
    expect(script).not.toContain("dist/pre-tool-use.js");
    expect(script).not.toContain("dist/mcp.js");
  }
  expect(readFileSync(join(TOOLS, "hooks/run-hook.sh"), "utf8")).toContain(
    'exec "$native_bin" hook "$event"',
  );
  expect(readFileSync(join(TOOLS, "hooks/run-mcp.sh"), "utf8")).toContain('exec "$native_bin" mcp');
});

test("each hook command runs run-hook.sh with a known event", () => {
  const hooks = json("hooks/hooks.json").hooks as Record<string, Groups>;
  const events: Record<string, string[]> = {};
  for (const [name, groups] of Object.entries(hooks)) {
    events[name] = groups.flatMap((group) =>
      group.hooks.map((hook) => {
        const event = COMMAND.exec(hook.command)?.[1];
        expect(event && EVENTS.has(event)).toBe(true);
        return event as string;
      }),
    );
  }
  expect(events).toEqual({
    SessionStart: ["session-start"],
    PreToolUse: ["pre-tool-use", "pre-tool-use"],
    PostToolUse: ["post-tool-use"],
    Stop: ["stop"],
  });
});

test("the tool matchers cover every file and shell tool of both harnesses", () => {
  const hooks = json("hooks/hooks.json").hooks as Record<string, Groups>;
  const matchers = (event: string) =>
    (hooks[event] ?? []).map((group) => new RegExp(`^(?:${group.matcher})$`));
  const matched = (event: string, tool: string) =>
    matchers(event).some((matcher) => matcher.test(tool));
  for (const tool of ["Read", "Write", "Edit", "MultiEdit", "Grep", "Glob", "LS", "apply_patch"]) {
    expect([tool, matched("PreToolUse", tool)]).toEqual([tool, true]);
  }
  expect(matched("PreToolUse", "Bash")).toBe(true);
  for (const tool of ["Write", "Edit", "MultiEdit", "apply_patch"]) {
    expect([tool, matched("PostToolUse", tool)]).toEqual([tool, true]);
  }
  expect(matched("PreToolUse", "TaskCreate")).toBe(false);
});

test("the Codex manifest has no hooks key (it reads hooks/hooks.json)", () => {
  expect(json(".codex-plugin/plugin.json")).not.toHaveProperty("hooks");
});

test("the MCP PreToolUse matcher fires for the write tools under both harness names", () => {
  const { serverName, readTools, writeTools } = readBloodMcpNames();
  const groups = (json("hooks/hooks.json").hooks as Record<string, Groups>).PreToolUse ?? [];
  const matcher = groups[1]?.matcher as string;
  const regex = new RegExp(matcher);
  for (const tool of writeTools) {
    expect(regex.test(`mcp__plugin_llmos_${serverName}__${tool}`)).toBe(true);
    expect(regex.test(`mcp__${serverName}__${tool}`)).toBe(true);
  }
  for (const name of [
    ...readTools.map((tool) => `mcp__plugin_llmos_${serverName}__${tool}`),
    "mcp__other__set_property",
    `mcp__plugin_llmos_${serverName}__set_property_extra`,
    "Write",
  ]) {
    expect(regex.test(name)).toBe(false);
  }
});

test("each manifest declares one native llmos MCP server via hooks/run-mcp.sh", () => {
  const { serverName } = readBloodMcpNames();
  expect(json(".claude-plugin/plugin.json").mcpServers).toBe("./.mcp.json");
  expect(json(".codex-plugin/plugin.json").mcpServers).toBe("./.codex-mcp.json");
  expect(json(".antigravity-plugin/plugin.json")).not.toHaveProperty("mcpServers");
  const claudePlugin = json(".claude-plugin/plugin.json");
  const codexPlugin = json(".codex-plugin/plugin.json");
  const agyPlugin = json(".antigravity-plugin/plugin.json");
  expect(agyPlugin.name).toBe(serverName);
  expect(agyPlugin.version).toBe(claudePlugin.version);
  expect(codexPlugin.version).toBe(claudePlugin.version);

  const expectedArgs: Record<string, string[]> = {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal env var in .mcp.json
    ".mcp.json": ["${CLAUDE_PLUGIN_ROOT}/hooks/run-mcp.sh"],
    ".codex-mcp.json": ["./hooks/run-mcp.sh"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal env var in mcp_config.json
    "mcp_config.json": ["${PLUGIN_ROOT}/hooks/run-mcp.sh"],
  };
  for (const [file, args] of Object.entries(expectedArgs)) {
    const servers = json(file).mcpServers as Record<string, { command: string; args: string[] }>;
    expect(Object.keys(servers)).toEqual([serverName]);
    expect(servers[serverName]?.command).toBe("sh");
    expect(servers[serverName]?.args).toEqual(args);
  }
});

test("Codex approves the read tools and prompts for the write tools", () => {
  const { serverName, readTools, writeTools } = readBloodMcpNames();
  const server = (json(".codex-mcp.json").mcpServers as Record<string, Record<string, unknown>>)[
    serverName
  ] as Record<string, unknown>;
  expect(server.default_tools_approval_mode).toBe("prompt");
  const modes = Object.fromEntries(
    Object.entries(server.tools as Record<string, { approval_mode: string }>).map(
      ([tool, config]) => [tool, config.approval_mode],
    ),
  );
  expect(modes).toEqual({
    ...Object.fromEntries(readTools.map((tool) => [tool, "approve"])),
    setup: "approve",
    ...Object.fromEntries(writeTools.map((tool) => [tool, "prompt"])),
  });
});

test("the plugin root holds no package.json and dist/ holds no JS bundles", () => {
  expect(readdirSync(TOOLS)).not.toContain("package.json");
  for (const bundle of ["hooks.js", "pre-tool-use.js", "shell-grammar.js", "mcp.js"]) {
    expect(existsSync(join(TOOLS, "dist", bundle))).toBe(false);
  }
});

test("Antigravity root hooks.json runs run-hook.sh with valid events and matchers", () => {
  const run = (command: string) => {
    const ev = AGY_COMMAND.exec(command)?.[1];
    expect(ev && EVENTS.has(ev)).toBe(true);
    return ev as string;
  };
  const hooks = json("hooks.json").llmos as Record<string, unknown>;
  const sessionStart = hooks.SessionStart as { command: string }[];
  const preToolUse = hooks.PreToolUse as Groups;
  const postToolUse = hooks.PostToolUse as Groups;
  const preInvocation = hooks.PreInvocation as { command: string }[];
  const stop = hooks.Stop as { command: string }[];

  expect(sessionStart.map((h) => run(h.command))).toEqual(["session-start"]);
  expect(preInvocation.map((h) => run(h.command))).toEqual(["pre-invocation"]);
  expect(stop.map((h) => run(h.command))).toEqual(["stop"]);
  expect(preToolUse.flatMap((group) => group.hooks.map((h) => run(h.command)))).toEqual([
    "pre-tool-use",
  ]);
  expect(postToolUse.flatMap((group) => group.hooks.map((h) => run(h.command)))).toEqual([
    "post-tool-use",
  ]);

  const preMatcher = new RegExp(`^(?:${preToolUse[0]?.matcher})$`);
  for (const tool of [
    "read_file",
    "write_file",
    "edit_file",
    "grep_search",
    "find_by_name",
    "run_command",
    "call_mcp_tool",
    "mcp_llmos_llmos_daily_append_thought",
  ]) {
    expect(preMatcher.test(tool)).toBe(true);
  }
  const postMatcher = new RegExp(`^(?:${postToolUse[0]?.matcher})$`);
  expect(postMatcher.test("write_file")).toBe(true);
  expect(postMatcher.test("edit_file")).toBe(true);
});

test("the Hermes hook timeout stays under Hermes's 30 s plugin-callback limit", () => {
  const HERMES_CALLBACK_LIMIT_SECONDS = 30;
  const hermes = readFileSync(join(TOOLS, "hermes/__init__.py"), "utf8");
  const seconds = Number(/^TIMEOUT_SECONDS = (\d+)$/m.exec(hermes)?.[1]);
  expect(seconds).toBeGreaterThan(0);
  expect(seconds).toBeLessThan(HERMES_CALLBACK_LIMIT_SECONDS);
});

test("Blood hook_limits.blood timeouts match hooks.json, hooks.json (agy), and Hermes", () => {
  const { timeouts, reserveMs } = readBloodHookLimits();
  const hooks = json("hooks/hooks.json").hooks as Record<string, Groups>;
  const found: Record<string, number> = {};
  for (const groups of Object.values(hooks)) {
    for (const hook of groups.flatMap((group) => group.hooks)) {
      found[COMMAND.exec(hook.command)?.[1] ?? hook.command] = hook.timeout * 1000;
    }
  }
  const agyHooks = json("hooks.json").llmos as Record<
    string,
    { command?: string; timeout?: number; hooks?: { command: string; timeout: number }[] }[]
  >;
  for (const entries of Object.values(agyHooks)) {
    for (const entry of entries) {
      for (const hook of entry.hooks ?? [entry as { command: string; timeout: number }]) {
        found[AGY_COMMAND.exec(hook.command)?.[1] ?? hook.command] = hook.timeout * 1000;
      }
    }
  }
  const hermes = readFileSync(join(TOOLS, "hermes/__init__.py"), "utf8");
  const hermesSeconds = Number(/^TIMEOUT_SECONDS = (\d+)$/m.exec(hermes)?.[1]);
  expect(timeouts).toEqual({ ...found, "guard-bash": hermesSeconds * 1000 });
  expect(reserveMs).toBeLessThan(1_000);
});
