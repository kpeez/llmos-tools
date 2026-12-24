/**
 * Minimal dev-harness test helpers for adapter and manifest tests.
 * Zero imports from deleted `cli/src/`.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const TOOLS = resolve(import.meta.dir, "../..");

const SCRATCH_ROOTS: string[] = [];

process.on("exit", () => {
  for (const dir of SCRATCH_ROOTS) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

export function scratch(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `llmos-${label}-`));
  SCRATCH_ROOTS.push(dir);
  return dir;
}

export function makeVault(files: Record<string, string> = {}): string {
  const root = scratch("vault");
  mkdirSync(join(root, ".obsidian"), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), "---\ncreated: 2026-07-01\n---\n# Agents\n");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

export function read(root: string, rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

export function isolatedEnv(extra: Record<string, string> = {}): Record<string, string> {
  const home = scratch("home");
  return {
    HOME: home,
    PATH: "/usr/bin:/bin",
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    INDEX_PATH: join(home, ".cache", "qmd", "index.sqlite"),
    QMD_CONFIG_DIR: join(home, ".config", "qmd"),
    LLMOS_SERVICE: "off",
    ...extra,
  };
}
