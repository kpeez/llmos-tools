/** Where the `qmd` command keeps its index and config. No qmd import, so hooks can use it. */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

export interface QmdLocation {
  dbPath: string;
  configPath?: string;
}

function home(env: Env): string {
  return env.HOME || homedir();
}

export function qmdLocation(env: Env): QmdLocation {
  const dbPath =
    env.INDEX_PATH || join(env.XDG_CACHE_HOME || join(home(env), ".cache"), "qmd", "index.sqlite");
  const configDir =
    env.QMD_CONFIG_DIR ||
    (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "qmd") : join(home(env), ".config", "qmd"));
  const configPath = join(configDir, "index.yml");
  return existsSync(configPath) ? { dbPath, configPath } : { dbPath };
}
