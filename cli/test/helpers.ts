/** Shared test helpers: temporary vaults, a recorded obsidian-cli, and CLI runs. */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type CliResult, type Context, runCli } from "../src/cli.ts";
import { COMMANDS } from "../src/commands.ts";
import type { ObsidianRunner } from "../src/obsidian.ts";
import type { PdfConverter } from "../src/pdf.ts";
import { openQmd, qmdLocation } from "../src/qmd.ts";
import type { Fetcher } from "../src/sources.ts";
import { VaultModel } from "../src/vault.ts";

export const CLI = resolve(import.meta.dir, "..");
/** The plugin root; the CLI is its `cli/` folder. */
export const TOOLS = resolve(CLI, "..");
export const TODAY = "2026-10-07";

/** The PDF converter of a test that must not run MinerU. */
export const noConverter: PdfConverter = async () => {
  throw new Error("the test reached the PDF converter");
};

/** The network of a test that must not use it. */
export const offline: Fetcher = async (url) => {
  throw new Error(`the test reached the network: ${url}`);
};

export const DAILY_TEMPLATE = `---
status: active
created: "{{date:YYYY-MM-DD}}"
updated: "{{date:YYYY-MM-DD}}"
categories:
  - "[[Reviews]]"
---

# {{date:YYYY-MM-DD}}

## Thoughts

## Projects

<!-- llmos-activity:start -->
<!-- llmos-activity:end -->
`;

/** A new temporary folder. */
export function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `llmos-${prefix}-`));
}

/** Write `files` (vault-relative path to text) under `root`. */
export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A temporary llmOS vault with the daily template and `files`. */
export function makeVault(files: Record<string, string> = {}): string {
  const root = join(scratch("vault"), "llmOS");
  mkdirSync(join(root, ".obsidian"), { recursive: true });
  writeFiles(root, {
    "AGENTS.md": "# Test vault\n",
    "categories/templates/daily-note.md": DAILY_TEMPLATE,
    ...files,
  });
  return root;
}

export function read(root: string, path: string): string {
  return readFileSync(join(root, path), "utf8");
}

/** A daily note for `day` whose activity block starts with `marker`. */
export function dailyNote(day: string, marker = "<!-- llmos-activity:start -->"): string {
  return (
    `---\nstatus: active\ncreated: "${day}"\nupdated: "${day}"\ncategories:\n  - "[[Reviews]]"\n---\n\n` +
    `# ${day}\n\n## Thoughts\n\nEarlier thought.\n\n## Projects\n\n${marker}\n` +
    "- [[projects/demo/demo|Demo]]: machine content  \n<!-- llmos-activity:end -->\n"
  );
}

export interface RecordedObsidian {
  calls: string[][];
  runner: ObsidianRunner;
}

export interface RecordedObsidianOptions {
  notRunning?: boolean;
  /** Initial `alwaysUpdateLinks` value in the simulated app (default: true). */
  linksOn?: boolean;
  /** If true, `setConfig('alwaysUpdateLinks', true)` does not flip the value. */
  refuseSetLinks?: boolean;
}

/**
 * An obsidian-cli stand-in that records every call and does what the app
 * would: `eval` reads/sets `alwaysUpdateLinks` and `move` renames the file.
 * With `notRunning`, it fails the way obsidian-cli does when the app is closed.
 */
export function recordedObsidian(
  root: string,
  notRunningOrOptions: boolean | RecordedObsidianOptions = false,
): RecordedObsidian {
  const options: RecordedObsidianOptions =
    typeof notRunningOrOptions === "boolean"
      ? { notRunning: notRunningOrOptions }
      : notRunningOrOptions;
  let linksOn = options.linksOn ?? true;
  const calls: string[][] = [];
  const runner: ObsidianRunner = (argv) => {
    calls.push(argv);
    if (options.notRunning) {
      return {
        exitCode: 1,
        stdout: "",
        stderr:
          "The CLI is unable to find Obsidian. Please make sure Obsidian is running and try again.",
      };
    }
    const params = Object.fromEntries(
      argv.slice(2).map((arg) => [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]),
    );
    if (argv[1] === "eval") {
      const code = params.code ?? "";
      if (code.includes("getConfig('alwaysUpdateLinks')")) {
        return { exitCode: 0, stdout: `=> ${linksOn}\n`, stderr: "" };
      }
      if (code.includes("setConfig('alwaysUpdateLinks', true)")) {
        if (!options.refuseSetLinks) linksOn = true;
        return { exitCode: 0, stdout: "=> undefined\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "Error: unexpected eval\n", stderr: "" };
    }
    const path = params.path as string;
    if (argv[1] === "move") {
      const rawTo = params.to as string;
      const toPath =
        rawTo.endsWith("/") ||
        (existsSync(join(root, rawTo)) && statSync(join(root, rawTo)).isDirectory())
          ? join(rawTo, basename(path))
          : rawTo;
      mkdirSync(dirname(join(root, toPath)), { recursive: true });
      renameSync(join(root, path), join(root, toPath));
      return { exitCode: 0, stdout: `Moved: ${path} -> ${toPath}\n`, stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected call: ${argv.join(" ")}` };
  };
  return { calls, runner };
}

/**
 * An environment that keeps qmd and the llmOS config inside a temporary
 * folder. The llmOS service is off, so a search never starts a background
 * process; a test of the service passes `LLMOS_SERVICE: "on"` and its own
 * state folder.
 */
export function isolatedEnv(extra: Record<string, string> = {}): Record<string, string> {
  const home = scratch("home");
  return {
    HOME: home,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    INDEX_PATH: join(home, ".cache", "qmd", "index.sqlite"),
    QMD_CONFIG_DIR: join(home, ".config", "qmd"),
    LLMOS_SERVICE: "off",
    ...extra,
  };
}

/** Run the CLI in process against `root` with a recorded obsidian-cli. */
export function cli(
  root: string,
  argv: string[],
  options: {
    obsidian?: ObsidianRunner;
    env?: Record<string, string>;
    fetch?: Fetcher;
    convertPdf?: PdfConverter;
  } = {},
): Promise<CliResult> {
  const context: Context = {
    env: options.env ?? isolatedEnv(),
    root: () => root,
    model: (path) => VaultModel.load(path),
    today: () => TODAY,
    obsidian: options.obsidian ?? recordedObsidian(root).runner,
    fetch: options.fetch ?? offline,
    convertPdf: options.convertPdf ?? noConverter,
  };
  return runCli(argv, COMMANDS, context);
}

/** Write an executable script. */
export function executable(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

/**
 * Index the vault at `root` into the qmd index of `env`, one collection per
 * entry of `collections` (name to glob pattern); keyword search needs no model.
 */
export async function indexVault(
  root: string,
  env: Record<string, string>,
  collections: Record<string, string> = { llmos: "**/*.md" },
): Promise<void> {
  const config = join(env.QMD_CONFIG_DIR as string, "index.yml");
  mkdirSync(dirname(config), { recursive: true });
  const entries = Object.entries(collections).map(
    ([name, pattern]) => `  ${name}:\n    path: ${root}\n    pattern: "${pattern}"\n`,
  );
  writeFileSync(config, `collections:\n${entries.join("")}`);
  mkdirSync(dirname(env.INDEX_PATH as string), { recursive: true });
  const store = await openQmd(qmdLocation(env), true);
  try {
    await store.update({ collections: Object.keys(collections) });
  } finally {
    await store.close();
  }
}
