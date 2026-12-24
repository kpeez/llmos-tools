#!/usr/bin/env bun
/**
 * Cold-start latency (p50/p95/p99) and peak RSS benchmark harness for the
 * llmOS CLI, hooks, and MCP server.
 *
 * Uses `hyperfine` when installed (otherwise high-resolution Bun timing) and
 * measures peak RSS separately with `/usr/bin/time -l` (macOS) or `-v` (Linux).
 * All runs target isolated copies of `cli/test/fixtures/vault` in `mktemp -d`.
 *
 * Usage:
 *   bun scripts/bench-blood.ts [--out FILE] [--runs N] [--warmup N]
 *   bun scripts/bench-blood.ts --llmos-bin /path/to/llmos --out report.json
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
import { parseArgs } from "node:util";

const CLI_DIR = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(CLI_DIR, "..");
const FIXTURE_VAULT = join(CLI_DIR, "test", "fixtures", "vault");
const DEFAULT_LLMOS_BIN = join(REPO_ROOT, "dist", "bin", "llmos");
const DEFAULT_HOOK_SH = join(REPO_ROOT, "hooks", "run-hook.sh");
const DEFAULT_PRE_TOOL_USE_JS = join(REPO_ROOT, "dist", "bin", "llmos");

function run(
  cmd: string[],
  opts: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    stdin?: string | Uint8Array;
    stdout?: "pipe" | "inherit" | "ignore";
    stderr?: "pipe" | "inherit" | "ignore";
    timeoutMs?: number;
  } = {},
): { exitCode: number; stdout: Buffer; stderr: Buffer } {
  const input = typeof opts.stdin === "string" ? new TextEncoder().encode(opts.stdin) : opts.stdin;
  const res = Bun.spawnSync({
    cmd,
    cwd: opts.cwd,
    env: opts.env,
    stdin: input,
    stdout: opts.stdout ?? "pipe",
    stderr: opts.stderr ?? "pipe",
    timeout: opts.timeoutMs,
  });
  return {
    exitCode: res.exitCode ?? 1,
    stdout: Buffer.from(res.stdout ?? []),
    stderr: Buffer.from(res.stderr ?? []),
  };
}
const BENCH_TIMEOUT_MS = 120_000;
const SINGLE_RUN_TIMEOUT_MS = 30_000;

interface BenchStats {
  name: string;
  runs: number;
  engine: "hyperfine" | "bun";
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
  meanMs: number;
  peakRssBytes: number | null;
  peakRssMb: number | null;
  exitCodes: number[];
}

interface BenchReport {
  timestamp: string;
  platform: string;
  arch: string;
  bunVersion: string;
  hyperfineVersion: string | null;
  llmosBin: string;
  hookSh: string;
  preToolUseJs: string;
  runs: number;
  warmup: number;
  results: BenchStats[];
  notes: string[];
}

interface BenchCase {
  name: string;
  cmd: string[];
  stdin?: string;
  allowedExits: number[];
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

function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] as number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function detectHyperfine(): string | null {
  try {
    const res = run(["hyperfine", "--version"], {
      stdout: "pipe",
      stderr: "ignore",
      timeoutMs: 5_000,
    });
    if (res.exitCode === 0) return res.stdout.toString().trim();
  } catch {
    // hyperfine not installed; fall back to high-res timing.
  }
  return null;
}

function parsePeakRssBytes(stderr: string): number | null {
  // macOS `/usr/bin/time -l`: "<bytes>  maximum resident set size"
  const macMatch = /^\s*(\d+)\s+maximum resident set size/m.exec(stderr);
  if (macMatch?.[1]) return Number.parseInt(macMatch[1], 10);
  // Linux `/usr/bin/time -v`: "Maximum resident set size (kbytes): <kb>"
  const linuxMatch = /Maximum resident set size \(kbytes\):\s*(\d+)/m.exec(stderr);
  if (linuxMatch?.[1]) return Number.parseInt(linuxMatch[1], 10) * 1024;
  return null;
}

function measurePeakRss(
  tc: BenchCase,
  env: Record<string, string>,
  cwd: string,
  stdinBuf: Buffer | undefined,
): number | null {
  const timeBin = "/usr/bin/time";
  if (!existsSync(timeBin)) return null;
  const timeFlag = process.platform === "darwin" ? "-l" : "-v";
  const samples: number[] = [];
  for (let i = 0; i < 3; i++) {
    const res = run([timeBin, timeFlag, ...tc.cmd], {
      cwd,
      env,
      stdin: stdinBuf,
      stdout: "ignore",
      stderr: "pipe",
      timeoutMs: SINGLE_RUN_TIMEOUT_MS,
    });
    const rss = parsePeakRssBytes(res.stderr.toString());
    if (rss !== null) samples.push(rss);
  }
  if (samples.length === 0) return null;
  return Math.max(...samples);
}

interface HyperfineV1Entry {
  times: number[];
  exit_codes: number[];
}

interface HyperfineV2Measurement {
  time_wall_clock: { value: number; unit: string };
  memory_peak_resident?: { value: number; unit: string };
  exit_code: number;
}

interface HyperfineV2Entry {
  measurements: HyperfineV2Measurement[];
}

function runWithHyperfine(
  tc: BenchCase,
  env: Record<string, string>,
  cwd: string,
  runs: number,
  warmup: number,
  scratch: string,
  stdinPath: string | null,
): { timesMs: number[]; exitCodes: number[]; peakRssBytes: number | null } {
  const exportPath = join(scratch, `hf-${tc.name.replaceAll(/[^a-zA-Z0-9_-]/g, "_")}.json`);
  const cmdStr = tc.cmd.map(shellQuote).join(" ");
  const hfArgs = [
    "hyperfine",
    "--warmup",
    String(warmup),
    "--runs",
    String(runs),
    "--ignore-failure",
    "--export-json",
    exportPath,
    ...(stdinPath ? ["--input", stdinPath] : []),
    cmdStr,
  ];
  const res = run(hfArgs, {
    cwd,
    env,
    stdout: "ignore",
    stderr: "pipe",
    timeoutMs: BENCH_TIMEOUT_MS,
  });
  if (res.exitCode !== 0 || !existsSync(exportPath)) {
    throw new Error(`hyperfine failed for ${tc.name}: ${res.stderr.toString()}`);
  }
  const parsed = JSON.parse(readFileSync(exportPath, "utf8")) as {
    schema_version?: number;
    results: (HyperfineV1Entry | HyperfineV2Entry)[];
  };
  const entry = parsed.results[0];
  if (!entry) throw new Error(`hyperfine returned no results for ${tc.name}`);
  if ("measurements" in entry) {
    const timesMs = entry.measurements.map((m) => m.time_wall_clock.value * 1000);
    const exitCodes = [...new Set(entry.measurements.map((m) => m.exit_code))];
    const rssSamples = entry.measurements
      .map((m) => m.memory_peak_resident?.value)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    return {
      timesMs,
      exitCodes,
      peakRssBytes: rssSamples.length > 0 ? Math.max(...rssSamples) : null,
    };
  }
  return {
    timesMs: entry.times.map((t) => t * 1000),
    exitCodes: [...new Set(entry.exit_codes)],
    peakRssBytes: null,
  };
}

function runWithBunTiming(
  tc: BenchCase,
  env: Record<string, string>,
  cwd: string,
  runs: number,
  warmup: number,
  stdinBuf: Buffer | undefined,
): { timesMs: number[]; exitCodes: number[]; peakRssBytes: number | null } {
  const timesMs: number[] = [];
  const exits = new Set<number>();
  for (let i = 0; i < warmup + runs; i++) {
    const start = performance.now();
    const res = run(tc.cmd, {
      cwd,
      env,
      stdin: stdinBuf,
      stdout: "ignore",
      stderr: "ignore",
      timeoutMs: SINGLE_RUN_TIMEOUT_MS,
    });
    const elapsed = performance.now() - start;
    const code = res.exitCode ?? -1;
    if (!tc.allowedExits.includes(code)) {
      throw new Error(`${tc.name} exited with unexpected code ${code}`);
    }
    if (i >= warmup) {
      timesMs.push(elapsed);
      exits.add(code);
    }
  }
  return { timesMs, exitCodes: [...exits], peakRssBytes: null };
}

function main(): void {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      runs: { type: "string", default: "25" },
      warmup: { type: "string", default: "5" },
      "llmos-bin": { type: "string" },
      "hook-sh": { type: "string" },
      "pre-tool-use-js": { type: "string" },
    },
    strict: true,
  });

  const runs = Number.parseInt(values.runs ?? "25", 10);
  const warmup = Number.parseInt(values.warmup ?? "5", 10);
  if (!Number.isFinite(runs) || runs < 1) throw new Error(`invalid --runs: ${values.runs}`);
  if (!Number.isFinite(warmup) || warmup < 0) throw new Error(`invalid --warmup: ${values.warmup}`);

  const envLlmosBin = process.env.LLMOS_BIN ? resolve(process.env.LLMOS_BIN) : null;
  const envHookBin = process.env.LLMOS_HOOK_BIN ? resolve(process.env.LLMOS_HOOK_BIN) : null;
  const llmosBin = values["llmos-bin"]
    ? resolve(values["llmos-bin"])
    : (envLlmosBin ?? DEFAULT_LLMOS_BIN);
  const hookSh = values["hook-sh"] ? resolve(values["hook-sh"]) : DEFAULT_HOOK_SH;
  const preToolUseJs = values["pre-tool-use-js"]
    ? resolve(values["pre-tool-use-js"])
    : (envHookBin ?? DEFAULT_PRE_TOOL_USE_JS);

  const hyperfineVersion = detectHyperfine();
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "llmos-bench-")));

  try {
    const vault = join(scratch, "vault");
    const outside = join(scratch, "outside");
    const home = join(scratch, "home");
    const tmp = join(scratch, "tmp");
    cpSync(FIXTURE_VAULT, vault, { recursive: true });
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    mkdirSync(join(home, ".cache", "qmd"), { recursive: true });
    mkdirSync(join(home, ".config", "qmd"), { recursive: true });
    mkdirSync(join(home, ".local", "state"), { recursive: true });

    const note = join(vault, "notes", "alpha.md");
    const outsideFile = join(outside, "hello.txt");
    writeFileSync(outsideFile, "outside\n");

    const env: Record<string, string> = {
      HOME: home,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TMPDIR: tmp,
      TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      INDEX_PATH: join(home, ".cache", "qmd", "no-index.sqlite"),
      QMD_CONFIG_DIR: join(home, ".config", "qmd"),
      LLMOS_ROOT: vault,
      LLMOS_SERVICE: "off",
      CLAUDECODE: "1",
      ...(values["llmos-bin"] || envLlmosBin ? { LLMOS_BIN: llmosBin } : {}),
      ...(values["pre-tool-use-js"] || envHookBin ? { LLMOS_HOOK_BIN: preToolUseJs } : {}),
    };

    const mcpPayload = `${[
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "bench", version: "1.0.0" },
        },
      }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    ].join("\n")}\n`;

    const cases: BenchCase[] = [
      {
        name: "run-hook.sh pre-tool-use (outside vault)",
        cmd: ["sh", hookSh, "pre-tool-use"],
        stdin: JSON.stringify({ tool_name: "Read", tool_input: { file_path: outsideFile } }),
        allowedExits: [0],
      },
      {
        name: "run-hook.sh pre-tool-use (vault read)",
        cmd: ["sh", hookSh, "pre-tool-use"],
        stdin: JSON.stringify({ tool_name: "Read", tool_input: { file_path: note } }),
        allowedExits: [0],
      },
      {
        name: "run-hook.sh pre-tool-use (bash rm guard)",
        cmd: ["sh", hookSh, "pre-tool-use"],
        stdin: JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: `rm ${note}` },
          cwd: vault,
        }),
        allowedExits: [0, 2],
      },
      {
        name: "run-hook.sh post-tool-use",
        cmd: ["sh", hookSh, "post-tool-use"],
        stdin: JSON.stringify({ session_id: "bench-sess", tool_input: { file_path: note } }),
        allowedExits: [0],
      },
      {
        name: "run-hook.sh session-start",
        cmd: ["sh", hookSh, "session-start"],
        stdin: JSON.stringify({ cwd: vault }),
        allowedExits: [0],
      },
      {
        name: "dist/pre-tool-use.js direct (vault read)",
        cmd: commandFor(preToolUseJs, ["pre-tool-use"]),
        stdin: JSON.stringify({ tool_name: "Read", tool_input: { file_path: note } }),
        allowedExits: [0],
      },
      {
        name: "llmos --help",
        cmd: commandFor(llmosBin, ["--help"]),
        allowedExits: [0],
      },
      {
        name: "llmos check (JSON)",
        cmd: commandFor(llmosBin, ["check"]),
        allowedExits: [0, 1],
      },
      {
        name: "llmos health --json",
        cmd: commandFor(llmosBin, ["health", "--json"]),
        allowedExits: [0, 1],
      },
      {
        name: "llmos mcp initialize+tools/list",
        cmd: commandFor(llmosBin, ["mcp"]),
        stdin: mcpPayload,
        allowedExits: [0],
      },
    ];

    const results: BenchStats[] = [];
    for (const [idx, tc] of cases.entries()) {
      const stdinBuf = tc.stdin !== undefined ? Buffer.from(tc.stdin) : undefined;
      let stdinPath: string | null = null;
      if (tc.stdin !== undefined) {
        stdinPath = join(scratch, `stdin-${idx}.txt`);
        writeFileSync(stdinPath, tc.stdin);
      }

      const timing =
        hyperfineVersion !== null
          ? runWithHyperfine(tc, env, vault, runs, warmup, scratch, stdinPath)
          : runWithBunTiming(tc, env, vault, runs, warmup, stdinBuf);

      for (const code of timing.exitCodes) {
        if (!tc.allowedExits.includes(code)) {
          throw new Error(`${tc.name} exited with unexpected code ${code}`);
        }
      }

      const sorted = [...timing.timesMs].sort((a, b) => a - b);
      const mean = sorted.reduce((acc, v) => acc + v, 0) / sorted.length;
      const peakRssBytes = timing.peakRssBytes ?? measurePeakRss(tc, env, vault, stdinBuf);

      results.push({
        name: tc.name,
        runs: sorted.length,
        engine: hyperfineVersion !== null ? "hyperfine" : "bun",
        p50Ms: round2(percentile(sorted, 50)),
        p95Ms: round2(percentile(sorted, 95)),
        p99Ms: round2(percentile(sorted, 99)),
        minMs: round2(sorted[0] ?? 0),
        maxMs: round2(sorted[sorted.length - 1] ?? 0),
        meanMs: round2(mean),
        peakRssBytes,
        peakRssMb: peakRssBytes !== null ? round2(peakRssBytes / (1024 * 1024)) : null,
        exitCodes: timing.exitCodes,
      });
    }

    const report: BenchReport = {
      timestamp: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      bunVersion: Bun.version,
      hyperfineVersion,
      llmosBin,
      hookSh,
      preToolUseJs,
      runs,
      warmup,
      results,
      notes: [
        "`llmos check` outputs JSON by default and has no `--json` flag; benchmark runs `llmos check`.",
        "Peak RSS comes from hyperfine v2 `memory_peak_resident` when available, else max of 3 `/usr/bin/time` runs.",
      ],
    };

    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (values.out) {
      mkdirSync(dirname(resolve(values.out)), { recursive: true });
      writeFileSync(resolve(values.out), json);
    }
    process.stdout.write(json);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main();
