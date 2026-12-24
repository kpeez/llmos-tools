#!/usr/bin/env bun
/**
 * Cross-runtime differential parity oracle for the llmOS CLI and hooks.
 *
 * Replays the contract CLI commands in `cli/test/contract/snapshots/` against
 * `LLMOS_BIN` (defaults to `cli/bin/llmos.ts`) and hook parity cases from
 * `cli/test/hooks/` against `LLMOS_HOOK_BIN` (defaults to `dist/pre-tool-use.js`
 * and `dist/hooks.js`). All runs use isolated fixture copies in `mktemp -d`.
 *
 * Usage:
 *   bun scripts/parity-oracle.ts [--out FILE] [--suite all|contract|hooks]
 *   LLMOS_BIN=/path/to/llmos LLMOS_HOOK_BIN=/path/to/llmos-hook bun scripts/parity-oracle.ts
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { localDate } from "../src/cli.ts";
import { flagPath } from "../src/dirty.ts";
import { run } from "../src/run.ts";
import { writeEdgeVault } from "../test/contract/edge_vault.ts";
import { relativize } from "../test/contract/results.ts";
import {
  type CliSnapshot,
  cliSnapshotPath,
  FIXTURES,
  readSnapshot,
  SNAPSHOT_VAULTS,
  type SnapshotVault,
} from "../test/contract/snapshot.ts";

const CLI_DIR = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(CLI_DIR, "..");
const DEFAULT_LLMOS_BIN = join(CLI_DIR, "bin", "llmos.ts");
const DEFAULT_HOT_HOOK = join(REPO_ROOT, "dist", "pre-tool-use.js");
const DEFAULT_COLD_HOOK = join(REPO_ROOT, "dist", "hooks.js");
const HOT_EVENTS = new Set(["pre-tool-use", "guard-bash", "pre-invocation"]);
const SUBPROCESS_TIMEOUT_MS = 15_000;
const DATE_DEPENDENT_HEALTH_FIELDS = new Set(["stale_inbox", "overdue_jobs"]);

interface CaseResult {
  name: string;
  suite: "contract" | "hooks";
  status: "pass" | "fail";
  note?: string;
  expected?: unknown;
  actual?: unknown;
}

interface OracleReport {
  llmosBin: string;
  hookBin: string | null;
  today: string;
  passed: number;
  failed: number;
  total: number;
  failures: CaseResult[];
  notes: string[];
}

function isScriptPath(path: string): boolean {
  return path.endsWith(".ts") || path.endsWith(".js") || path.endsWith(".mjs");
}

function commandFor(bin: string, args: string[]): string[] {
  if (isScriptPath(bin)) {
    return [process.execPath, "--no-env-file", "--config=/dev/null", bin, ...args];
  }
  return [bin, ...args];
}

function isolatedEnv(home: string, root?: string, extra: Record<string, string> = {}) {
  const scratch = join(home, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(join(home, ".cache", "qmd"), { recursive: true });
  mkdirSync(join(home, ".config", "qmd"), { recursive: true });
  return {
    HOME: home,
    PATH: "/usr/bin:/bin",
    TMPDIR: scratch,
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    INDEX_PATH: join(home, ".cache", "qmd", "no-index.sqlite"),
    QMD_CONFIG_DIR: join(home, ".config", "qmd"),
    LLMOS_SERVICE: "off",
    ...(root !== undefined ? { LLMOS_ROOT: root } : {}),
    ...extra,
  };
}

function runCliSubprocess(
  bin: string,
  argv: string[],
  vaultRoot: string,
  home: string,
): { exit: number; json?: unknown; error?: string } {
  const result = run(commandFor(bin, argv), {
    cwd: vaultRoot,
    env: isolatedEnv(home, vaultRoot),
    stdout: "pipe",
    stderr: "pipe",
    timeoutMs: SUBPROCESS_TIMEOUT_MS,
  });
  if (result.timedOut) {
    return { exit: -1, error: `timed out after ${SUBPROCESS_TIMEOUT_MS}ms` };
  }
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  if (stdout === "") {
    return { exit: result.exitCode ?? -1, error: stderr.trimEnd() };
  }
  try {
    return { exit: result.exitCode ?? -1, json: JSON.parse(stdout) };
  } catch (err) {
    return {
      exit: result.exitCode ?? -1,
      error: `invalid JSON stdout (${String(err)}): ${stdout.slice(0, 300)}`,
    };
  }
}

function prepareVaultCopy(vault: SnapshotVault, baseDir: string): string {
  const root = join(baseDir, vault);
  if (vault === "edge_vault") {
    writeEdgeVault(root);
  } else {
    cpSync(join(FIXTURES, vault), root, { recursive: true });
  }
  return realpathSync(root);
}

function compareContractResult(
  results: CaseResult[],
  name: string,
  expected: unknown,
  actual: unknown,
  note?: string,
): void {
  if (isDeepStrictEqual(expected, actual)) {
    results.push({ name, suite: "contract", status: "pass", ...(note ? { note } : {}) });
  } else {
    results.push({
      name,
      suite: "contract",
      status: "fail",
      expected,
      actual,
      ...(note ? { note } : {}),
    });
  }
}

function runContractSuite(
  llmosBin: string,
  today: string,
): { cases: CaseResult[]; notes: string[] } {
  const cases: CaseResult[] = [];
  const notes: string[] = [];
  const usingDefaultBun = resolve(llmosBin) === resolve(DEFAULT_LLMOS_BIN);
  const scratchRoot = realpathSync(mkdtempSync(join(tmpdir(), "llmos-oracle-contract-")));

  try {
    for (const vault of SNAPSHOT_VAULTS) {
      const snapshot = readSnapshot<CliSnapshot>(cliSnapshotPath(vault));
      const vaultRoot = prepareVaultCopy(vault, scratchRoot);
      const home = join(scratchRoot, `home-${vault}`);
      const exec = (bin: string, argv: string[]) =>
        relativize(runCliSubprocess(bin, argv, vaultRoot, home), vaultRoot) as {
          exit: number;
          json?: unknown;
          error?: string;
        };

      const prefix = `contract:${vault}`;

      // `list`
      const listRes = exec(llmosBin, ["list"]);
      compareContractResult(cases, `${prefix}:list`, snapshot.results.list, listRes.json);

      // `daily recent --n 2`
      const dailyRes = exec(llmosBin, ["daily", "recent", "--n", "2"]);
      compareContractResult(
        cases,
        `${prefix}:daily_recent`,
        snapshot.results.daily_recent,
        dailyRes,
      );

      // Replay every per-note command and by_name lookup recorded in the snapshot.
      for (const [key, expected] of Object.entries(snapshot.results)) {
        if (key.startsWith("read ")) {
          const path = key.slice("read ".length);
          compareContractResult(
            cases,
            `${prefix}:${key}`,
            expected,
            exec(llmosBin, ["read", path]),
          );
        } else if (key.startsWith("neighbors ")) {
          const path = key.slice("neighbors ".length);
          compareContractResult(
            cases,
            `${prefix}:${key}`,
            expected,
            exec(llmosBin, ["neighbors", path]),
          );
        } else if (key.startsWith("subgraph1 ")) {
          const path = key.slice("subgraph1 ".length);
          compareContractResult(
            cases,
            `${prefix}:${key}`,
            expected,
            exec(llmosBin, ["subgraph", path, "--depth", "1"]),
          );
        } else if (key.startsWith("subgraph2 ")) {
          const path = key.slice("subgraph2 ".length);
          compareContractResult(
            cases,
            `${prefix}:${key}`,
            expected,
            exec(llmosBin, ["subgraph", path, "--depth", "2"]),
          );
        } else if (key.startsWith("check ")) {
          const path = key.slice("check ".length);
          compareContractResult(
            cases,
            `${prefix}:${key}`,
            expected,
            exec(llmosBin, ["check", path]),
          );
        } else if (key.startsWith("by_name ")) {
          const name = key.slice("by_name ".length);
          compareContractResult(
            cases,
            `${prefix}:${key}`,
            expected,
            exec(llmosBin, ["read", name]),
          );
        }
      }

      // `health --json`
      const healthRes = exec(llmosBin, ["health", "--json"]);
      const actualHealth: Record<string, unknown> =
        healthRes.json !== null && typeof healthRes.json === "object"
          ? { ...(healthRes.json as Record<string, unknown>), exit: healthRes.exit }
          : { exit: healthRes.exit, error: healthRes.error };

      const refHealth: Record<string, unknown> | null =
        !usingDefaultBun && today !== snapshot.today
          ? (() => {
              const ref = exec(DEFAULT_LLMOS_BIN, ["health", "--json"]);
              return ref.json !== null && typeof ref.json === "object"
                ? { ...(ref.json as Record<string, unknown>), exit: ref.exit }
                : { exit: ref.exit, error: ref.error };
            })()
          : null;

      for (const [key, expected] of Object.entries(snapshot.results)) {
        if (!key.startsWith("health.")) continue;
        const field = key.slice("health.".length);
        if (DATE_DEPENDENT_HEALTH_FIELDS.has(field) && today !== snapshot.today) {
          if (refHealth !== null) {
            compareContractResult(
              cases,
              `${prefix}:${key}`,
              refHealth[field],
              actualHealth[field],
              `compared against Bun baseline on ${today} (snapshot day is ${snapshot.today})`,
            );
          } else {
            const validShape = Array.isArray(actualHealth[field]);
            cases.push({
              name: `${prefix}:${key}`,
              suite: "contract",
              status: validShape ? "pass" : "fail",
              note: `wall-clock today ${today} != snapshot day ${snapshot.today}; verified array shape on baseline`,
              expected: "array (date-dependent field)",
              actual: actualHealth[field],
            });
          }
          continue;
        }
        compareContractResult(cases, `${prefix}:${key}`, expected, actualHealth[field]);
      }

      if (today !== snapshot.today && usingDefaultBun) {
        notes.push(
          `${vault}: wall-clock today (${today}) differs from snapshot (${snapshot.today}); health.{stale_inbox,overdue_jobs} validated for shape only`,
        );
      }
    }
    notes.push(
      "normalize.* and schema.* snapshot entries are in-process library functions (no CLI JSON command); covered by `bun test test/contract/`.",
    );
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }

  return { cases, notes };
}

interface HookResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function invokeHook(
  hookBin: string | null,
  event: string,
  payload: unknown,
  vault: string,
  home: string,
  cwd: string,
  envExtra: Record<string, string> = {},
): HookResult {
  const target = hookBin ?? (HOT_EVENTS.has(event) ? DEFAULT_HOT_HOOK : DEFAULT_COLD_HOOK);
  const result = run(commandFor(target, [event]), {
    cwd,
    env: isolatedEnv(home, vault, envExtra),
    stdin: Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
    timeoutMs: SUBPROCESS_TIMEOUT_MS,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function makeHookVault(root: string): { vault: string; note: string; memory: string } {
  mkdirSync(join(root, ".obsidian"), { recursive: true });
  mkdirSync(join(root, "notes"), { recursive: true });
  mkdirSync(join(root, "projects", "testproj", "memory"), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), "# fake vault\n");
  writeFileSync(join(root, "schema.md"), "SCHEMA-CONTRACT-SENTINEL\n");
  writeFileSync(
    join(root, "authoring.md"),
    "OBSIDIAN-AUTHORING-CONTRACT-SENTINEL\nUse [[wikilinks]].\n",
  );
  const memory = join(root, "projects", "testproj", "memory", "MEMORY.md");
  writeFileSync(memory, "MEMORY-SENTINEL-DO-NOT-LEAK\n");
  const note = join(root, "notes", "sample.md");
  writeFileSync(
    note,
    '---\ncreated: 2026-07-01\ncategories:\n  - "[[Knowledge]]"\n---\n# Sample\n\nBody [[Other]].\n',
  );
  return { vault: root, note, memory };
}

interface HookCase {
  name: string;
  event: string;
  cwd?: (paths: { vault: string; outside: string }) => string;
  payload: (paths: { vault: string; note: string; memory: string; outside: string }) => unknown;
  env?: Record<string, string>;
  check: (
    result: HookResult,
    paths: { vault: string; note: string; memory: string; home: string },
  ) => { ok: boolean; reason?: string };
}

const HOOK_CASES: HookCase[] = [
  {
    name: "claude:session-start-outside-vault",
    event: "session-start",
    cwd: (p) => p.outside,
    payload: (p) => ({ cwd: p.outside }),
    check: (r) => ({ ok: r.exitCode === 0 && r.stdout === "" && r.stderr === "" }),
  },
  {
    name: "claude:session-start-inside-vault",
    event: "session-start",
    cwd: (p) => p.vault,
    payload: (p) => ({ cwd: p.vault }),
    check: (r, p) => ({
      ok:
        r.exitCode === 0 &&
        r.stdout.includes(`llmOS root: ${p.vault}`) &&
        !r.stdout.includes("MEMORY-SENTINEL-DO-NOT-LEAK"),
    }),
  },
  {
    name: "claude:pre-tool-use-read-note",
    event: "pre-tool-use",
    payload: (p) => ({ tool_name: "Read", tool_input: { file_path: p.note } }),
    check: (r) => {
      if (r.exitCode !== 0) return { ok: false, reason: `exit ${r.exitCode}` };
      const parsed = JSON.parse(r.stdout);
      const ctx = parsed?.hookSpecificOutput?.additionalContext ?? "";
      return {
        ok:
          parsed?.hookSpecificOutput?.hookEventName === "PreToolUse" &&
          typeof ctx === "string" &&
          ctx.includes("Obsidian vault note"),
      };
    },
  },
  {
    name: "claude:pre-tool-use-edit-note-injects-schema",
    event: "pre-tool-use",
    payload: (p) => ({ tool_name: "Edit", tool_input: { file_path: p.note } }),
    check: (r) => {
      if (r.exitCode !== 0) return { ok: false, reason: `exit ${r.exitCode}` };
      const parsed = JSON.parse(r.stdout);
      const ctx = parsed?.hookSpecificOutput?.additionalContext ?? "";
      return { ok: typeof ctx === "string" && ctx.includes("SCHEMA-CONTRACT-SENTINEL") };
    },
  },
  {
    name: "claude:pre-tool-use-read-outside-vault-silent",
    event: "pre-tool-use",
    payload: (p) => ({ tool_name: "Read", tool_input: { file_path: join(p.outside, "foo.txt") } }),
    check: (r) => ({ ok: r.exitCode === 0 && r.stdout === "" && r.stderr === "" }),
  },
  {
    name: "claude:pre-tool-use-bash-fast-allow",
    event: "pre-tool-use",
    payload: (p) => ({ tool_name: "Bash", tool_input: { command: "git status" }, cwd: p.vault }),
    check: (r) => ({ ok: r.exitCode === 0 && r.stdout === "" && r.stderr === "" }),
  },
  {
    name: "claude:pre-tool-use-bash-rm-deny",
    event: "pre-tool-use",
    payload: (p) => ({
      tool_name: "Bash",
      tool_input: { command: `rm ${p.note}` },
      cwd: p.vault,
    }),
    check: (r, p) => ({
      ok: r.exitCode === 2 && r.stdout === "" && r.stderr.includes(p.note),
    }),
  },
  {
    name: "claude:guard-bash-untargeted-obsidian-cli-deny",
    event: "guard-bash",
    payload: () => ({ tool_input: { command: "obsidian-cli read" } }),
    check: (r) => ({
      ok:
        r.exitCode === 2 &&
        r.stdout === "" &&
        r.stderr.includes("file=") &&
        r.stderr.includes("path="),
    }),
  },
  {
    name: "claude:guard-bash-targeted-obsidian-cli-allow",
    event: "guard-bash",
    payload: () => ({ tool_input: { command: 'obsidian-cli read path="notes/sample.md"' } }),
    check: (r) => ({ ok: r.exitCode === 0 && r.stdout === "" && r.stderr === "" }),
  },
  {
    name: "claude:post-tool-use-stamp-and-dirty-flag",
    event: "post-tool-use",
    payload: (p) => ({ session_id: "oracle-sess", tool_input: { file_path: p.note } }),
    check: (r, p) => {
      const content = readFileSync(p.note, "utf8");
      const flag = flagPath(p.vault, { HOME: p.home });
      return {
        ok: r.exitCode === 0 && content.includes(`updated: ${localDate()}`) && existsSync(flag),
        reason: `exit=${r.exitCode} hasUpdated=${content.includes("updated:")} hasFlag=${existsSync(flag)}`,
      };
    },
  },
  {
    name: "claude:stop-clean-silent",
    event: "stop",
    payload: () => ({ session_id: "oracle-clean-stop" }),
    check: (r) => ({ ok: r.exitCode === 0 && r.stdout === "" && r.stderr === "" }),
  },
  {
    name: "agy:guard-bash-rm-deny",
    event: "guard-bash",
    payload: (p) => ({
      hookEventName: "PreToolUse",
      conversationId: "conv-1",
      toolCall: { name: "run_command", args: { CommandLine: `rm ${p.note}` } },
    }),
    check: (r, p) => {
      if (r.exitCode !== 0 || r.stderr !== "")
        return { ok: false, reason: `exit=${r.exitCode} stderr=${r.stderr}` };
      const parsed = JSON.parse(r.stdout);
      return {
        ok: parsed.decision === "deny" && String(parsed.reason ?? "").includes(p.note),
      };
    },
  },
  {
    name: "agy:guard-bash-allow",
    event: "guard-bash",
    payload: () => ({
      hookEventName: "PreToolUse",
      conversationId: "conv-1",
      toolCall: { name: "run_command", args: { CommandLine: "git status" } },
    }),
    check: (r) => ({
      ok:
        r.exitCode === 0 &&
        r.stderr === "" &&
        isDeepStrictEqual(JSON.parse(r.stdout), { decision: "allow" }),
    }),
  },
  {
    name: "agy:pre-tool-use-read-note",
    event: "pre-tool-use",
    payload: (p) => ({
      hookEventName: "PreToolUse",
      conversationId: "conv-1",
      toolCall: { name: "read_file", args: { Path: p.note } },
    }),
    check: (r) => {
      if (r.exitCode !== 0 || r.stderr !== "") return { ok: false, reason: `exit=${r.exitCode}` };
      const parsed = JSON.parse(r.stdout);
      return {
        ok:
          parsed.decision === "allow" &&
          String(parsed.reason ?? "").includes("Obsidian vault note"),
      };
    },
  },
  {
    name: "agy:pre-tool-use-read-memory-no-reason",
    event: "pre-tool-use",
    payload: (p) => ({
      hookEventName: "PreToolUse",
      conversationId: "conv-1",
      toolCall: { name: "read_file", args: { Path: p.memory } },
    }),
    check: (r) => ({
      ok:
        r.exitCode === 0 &&
        r.stderr === "" &&
        isDeepStrictEqual(JSON.parse(r.stdout), { decision: "allow" }),
    }),
  },
  {
    name: "agy:pre-tool-use-mcp-write-schema",
    event: "pre-tool-use",
    payload: () => ({
      hookEventName: "PreToolUse",
      conversationId: "conv-1",
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "llmos", ToolName: "set_property", Arguments: {} },
      },
    }),
    check: (r) => {
      if (r.exitCode !== 0 || r.stderr !== "") return { ok: false, reason: `exit=${r.exitCode}` };
      const parsed = JSON.parse(r.stdout);
      return {
        ok:
          parsed.decision === "allow" &&
          String(parsed.reason ?? "").includes("SCHEMA-CONTRACT-SENTINEL"),
      };
    },
  },
  {
    name: "agy:session-start-inside-vault",
    event: "session-start",
    env: { PLUGIN_ROOT: "/agy/plugins/llmos" },
    payload: (p) => ({
      hookEventName: "SessionStart",
      conversationId: "conv-1",
      workspacePaths: [p.vault],
    }),
    check: (r, p) => {
      if (r.exitCode !== 0 || r.stderr !== "") return { ok: false, reason: `exit=${r.exitCode}` };
      const parsed = JSON.parse(r.stdout);
      const msg = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
      return {
        ok:
          typeof msg === "string" &&
          msg.includes(`llmOS root: ${p.vault}.`) &&
          !msg.includes("# Vault Memory"),
      };
    },
  },
];

function runHooksSuite(hookBin: string | null): CaseResult[] {
  const cases: CaseResult[] = [];
  const scratchRoot = realpathSync(mkdtempSync(join(tmpdir(), "llmos-oracle-hooks-")));

  try {
    for (const tc of HOOK_CASES) {
      const caseDir = join(scratchRoot, tc.name.replaceAll(/[^a-zA-Z0-9_-]/g, "_"));
      const outside = join(caseDir, "outside");
      const home = join(caseDir, "home");
      mkdirSync(outside, { recursive: true });
      const { vault, note, memory } = makeHookVault(join(caseDir, "vault"));
      const cwd = tc.cwd ? tc.cwd({ vault, outside }) : vault;
      const payload = tc.payload({ vault, note, memory, outside });

      const actual = invokeHook(hookBin, tc.event, payload, vault, home, cwd, tc.env);
      let verdict: { ok: boolean; reason?: string };
      try {
        verdict = tc.check(actual, { vault, note, memory, home });
      } catch (err) {
        verdict = {
          ok: false,
          reason: `hook check threw: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      if (hookBin !== null) {
        // Also compare byte-for-byte against Bun bundle on a separate copy.
        const refDir = join(scratchRoot, `ref_${tc.name.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}`);
        const refOutside = join(refDir, "outside");
        const refHome = join(refDir, "home");
        mkdirSync(refOutside, { recursive: true });
        const refPaths = makeHookVault(join(refDir, "vault"));
        const refCwd = tc.cwd
          ? tc.cwd({ vault: refPaths.vault, outside: refOutside })
          : refPaths.vault;
        const refPayload = tc.payload({
          vault: refPaths.vault,
          note: refPaths.note,
          memory: refPaths.memory,
          outside: refOutside,
        });
        const ref = invokeHook(null, tc.event, refPayload, refPaths.vault, refHome, refCwd, tc.env);
        const norm = (res: HookResult, v: string): HookResult => ({
          exitCode: res.exitCode,
          stdout: res.stdout.replaceAll(v, "<vault>"),
          stderr: res.stderr.replaceAll(v, "<vault>"),
        });
        const eq = isDeepStrictEqual(norm(ref, refPaths.vault), norm(actual, vault));
        if (!verdict.ok || !eq) {
          cases.push({
            name: `hooks:${tc.name}`,
            suite: "hooks",
            status: "fail",
            note: verdict.reason ?? (eq ? undefined : "differs from Bun hook baseline"),
            expected: norm(ref, refPaths.vault),
            actual: norm(actual, vault),
          });
          continue;
        }
      }

      if (verdict.ok) {
        cases.push({ name: `hooks:${tc.name}`, suite: "hooks", status: "pass" });
      } else {
        cases.push({
          name: `hooks:${tc.name}`,
          suite: "hooks",
          status: "fail",
          note: verdict.reason,
          actual,
        });
      }
    }
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }

  return cases;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      suite: { type: "string", default: "all" },
    },
    strict: true,
  });

  const suite = values.suite ?? "all";
  if (suite !== "all" && suite !== "contract" && suite !== "hooks") {
    throw new Error(`--suite must be all, contract, or hooks (got ${suite})`);
  }

  const llmosBin = process.env.LLMOS_BIN ? resolve(process.env.LLMOS_BIN) : DEFAULT_LLMOS_BIN;
  const hookBin = process.env.LLMOS_HOOK_BIN ? resolve(process.env.LLMOS_HOOK_BIN) : null;
  const today = localDate();

  const allCases: CaseResult[] = [];
  const notes: string[] = [];

  if (suite === "all" || suite === "contract") {
    const contract = runContractSuite(llmosBin, today);
    allCases.push(...contract.cases);
    notes.push(...contract.notes);
  }
  if (suite === "all" || suite === "hooks") {
    allCases.push(...runHooksSuite(hookBin));
  }

  const failures = allCases.filter((c) => c.status === "fail");
  const report: OracleReport = {
    llmosBin,
    hookBin,
    today,
    passed: allCases.length - failures.length,
    failed: failures.length,
    total: allCases.length,
    failures,
    notes,
  };

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) {
    mkdirSync(dirname(resolve(values.out)), { recursive: true });
    writeFileSync(resolve(values.out), json);
  }
  await Bun.write(Bun.stdout, json);
  process.exitCode = failures.length === 0 ? 0 : 1;
}

await main();
