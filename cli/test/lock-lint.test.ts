/**
 * Biome GritQL lint tests for `cli/lint/lock.grit` wired via `biome.json`.
 * Runs the real `biome` binary against the repository's `biome.json` and
 * `cli/lint/` rules on isolated synthetic files, plus the real repository.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const CLI_DIR = join(REPO_ROOT, "cli");
const BIOME_BIN = join(CLI_DIR, "node_modules/.bin/biome");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface CheckResult {
  exitCode: number;
  output: string;
}

function checkSynthetic(relativePath: string, source: string): CheckResult {
  const dir = mkdtempSync(join(tmpdir(), "llmos-lock-lint-"));
  tempDirs.push(dir);
  cpSync(join(REPO_ROOT, "biome.json"), join(dir, "biome.json"));
  mkdirSync(join(dir, "cli"), { recursive: true });
  symlinkSync(join(CLI_DIR, "lint"), join(dir, "cli", "lint"));

  const target = join(dir, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, source);

  const proc = Bun.spawnSync(
    [BIOME_BIN, "lint", "--vcs-enabled=false", `--config-path=${join(dir, "biome.json")}`, target],
    { cwd: dir, stdout: "pipe", stderr: "pipe" },
  );
  return {
    exitCode: proc.exitCode,
    output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
  };
}

describe("cli/lint/lock.grit", () => {
  test("real repository passes biome lint (including cli/lint/lock.grit)", () => {
    const proc = Bun.spawnSync([BIOME_BIN, "lint", ".."], {
      cwd: CLI_DIR,
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = `${proc.stdout.toString()}${proc.stderr.toString()}`;
    expect(proc.exitCode, output).toBe(0);
  }, 30_000);

  test.each([
    [
      "static import of bun:sqlite",
      "cli/src/probe.ts",
      'import { Database } from "bun:sqlite";\nexport const db = Database;\n',
      "cli/src/lock.ts",
    ],
    [
      "static import of node:sqlite",
      "cli/src/probe.ts",
      'import { DatabaseSync } from "node:sqlite";\nexport const db = DatabaseSync;\n',
      "cli/src/lock.ts",
    ],
    [
      "static import of proper-lockfile",
      "cli/src/probe.ts",
      'import lockfile from "proper-lockfile";\nexport const l = lockfile;\n',
      "cli/src/lock.ts",
    ],
    [
      "re-export from bun:sqlite",
      "cli/src/probe.ts",
      'export { Database } from "bun:sqlite";\n',
      "cli/src/lock.ts",
    ],
    [
      "dynamic import of bun:sqlite",
      "cli/src/probe.ts",
      'export async function load() {\n  return import("bun:sqlite");\n}\n',
      "cli/src/lock.ts",
    ],
    [
      "require of bun:sqlite",
      "cli/src/probe.ts",
      'export const mod = require("bun:sqlite");\n',
      "cli/src/lock.ts",
    ],
    [
      "require of bun:sqlite inside new expression",
      "cli/src/probe.ts",
      'export const db = new (require("bun:sqlite").Database)("x.db");\n',
      "cli/src/lock.ts",
    ],
    [
      "raw BEGIN EXCLUSIVE string literal",
      "cli/src/probe.ts",
      'export function take(db: { exec(sql: string): void }) {\n  db.exec("BEGIN EXCLUSIVE");\n}\n',
      "raw SQLite lock transactions",
    ],
    [
      "raw begin immediate string literal (case-insensitive)",
      "cli/src/probe.ts",
      'export function take(db: { exec(sql: string): void }) {\n  db.exec("begin immediate");\n}\n',
      "raw SQLite lock transactions",
    ],
    [
      "raw BEGIN EXCLUSIVE template literal",
      "cli/src/probe.ts",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: synthetic template literal source text.
      "export function take(db: { exec(sql: string): void }, mode: string) {\n  db.exec(`BEGIN EXCLUSIVE ${mode}`);\n}\n",
      "raw SQLite lock transactions",
    ],
    [
      "raw openSync on template .lock path",
      "cli/src/probe.ts",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: synthetic template literal source text.
      'import { openSync } from "node:fs";\nexport function take(dir: string) {\n  return openSync(`${dir}/app.lock`, "wx");\n}\n',
      "raw lock-file opens",
    ],
    [
      "raw openSync on .lock file",
      "cli/src/probe.ts",
      'import { openSync } from "node:fs";\nimport { join } from "node:path";\nexport function take(dir: string) {\n  return openSync(join(dir, "app.lock"), "wx");\n}\n',
      "raw lock-file opens",
    ],
    [
      "raw writeFileSync on .lock.db file",
      "cli/src/probe.ts",
      'import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\nexport function take(dir: string) {\n  writeFileSync(join(dir, "app.lock.db"), "1");\n}\n',
      "raw lock-file opens",
    ],
    [
      "raw mkdirSync on .lock directory",
      "cli/src/probe.ts",
      'import { mkdirSync } from "node:fs";\nimport { join } from "node:path";\nexport function take(dir: string) {\n  mkdirSync(join(dir, "app.lock"));\n}\n',
      "raw lock-file opens",
    ],
    [
      "raw Bun.write on .lock file",
      "cli/src/probe.ts",
      'import { join } from "node:path";\nexport function take(dir: string) {\n  return Bun.write(join(dir, "app.lock"), "1");\n}\n',
      "raw lock-file opens",
    ],
    [
      "stale-lock cleanup via rmSync on .lock.db literal",
      "cli/src/probe.ts",
      'import { rmSync } from "node:fs";\nimport { join } from "node:path";\nexport function clean(dir: string) {\n  rmSync(join(dir, "service.lock.db"), { force: true });\n}\n',
      "never remove lock files",
    ],
    [
      "stale-lock cleanup via rmSync on paths.lock property",
      "cli/src/probe.ts",
      'import { rmSync } from "node:fs";\nexport function clean(paths: { lock: string }) {\n  rmSync(paths.lock, { force: true });\n}\n',
      "never remove lock files",
    ],
    [
      "stale-lock cleanup via unlinkSync on lockPath variable",
      "cli/src/probe.ts",
      'import { unlinkSync } from "node:fs";\nexport function clean(lockPath: string) {\n  unlinkSync(lockPath);\n}\n',
      "never remove lock files",
    ],
    [
      "raw openSync on lockFile variable",
      "cli/src/probe.ts",
      'import { openSync } from "node:fs";\nexport function take(lockFile: string) {\n  return openSync(lockFile, "wx");\n}\n',
      "raw lock-file opens",
    ],
    [
      "forging HeldLock with as cast",
      "cli/src/probe.ts",
      'import type { HeldLock } from "./lock.ts";\nexport const fake = { release() {} } as HeldLock;\n',
      "Obtain a HeldLock only from tryLock() or waitLock()",
    ],
    [
      "forging HeldLock with satisfies",
      "cli/src/probe.ts",
      'import type { HeldLock } from "./lock.ts";\nexport const fake = { release() {} } satisfies HeldLock;\n',
      "Obtain a HeldLock only from tryLock() or waitLock()",
    ],
    [
      "enforcement in cli/bin/",
      "cli/bin/probe.ts",
      'import { Database } from "bun:sqlite";\nexport const db = Database;\n',
      "cli/src/lock.ts",
    ],
    [
      "enforcement in cli/scripts/",
      "cli/scripts/probe.ts",
      'import { Database } from "bun:sqlite";\nexport const db = Database;\n',
      "cli/src/lock.ts",
    ],
  ])("rejects %s", (_name, filePath, source, expectedMessage) => {
    const result = checkSynthetic(filePath, source);
    expect(result.exitCode, result.output).not.toBe(0);
    expect(result.output).toContain(expectedMessage);
  });

  test.each([
    [
      "cli/src/lock.ts itself is exempt",
      "cli/src/lock.ts",
      'import { Database } from "bun:sqlite";\nexport function open(path: string) {\n  const db = new Database(path);\n  db.exec("BEGIN EXCLUSIVE");\n  return db;\n}\n',
    ],
    [
      "constructing a lock path and passing it to tryLock",
      "cli/src/probe.ts",
      'import { join } from "node:path";\nimport { tryLock } from "./lock.ts";\nexport function take(dir: string) {\n  return tryLock(join(dir, "service.lock.db"));\n}\n',
    ],
    [
      "normal temp file and socket cleanup",
      "cli/src/probe.ts",
      'import { openSync, rmSync, unlinkSync } from "node:fs";\nexport function clean(paths: { socket: string }, temporary: string, blockPath: string) {\n  const fd = openSync(temporary, "wx", 0o600);\n  rmSync(paths.socket, { force: true });\n  unlinkSync(blockPath);\n  return fd;\n}\n',
    ],
  ])("allows %s", (_name, filePath, source) => {
    const result = checkSynthetic(filePath, source);
    expect(result.exitCode, result.output).toBe(0);
  });
});
