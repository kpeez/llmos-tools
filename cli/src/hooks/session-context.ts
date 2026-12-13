/**
 * The session-start context: where the vault is and the MCP tool list.
 * Shared agent memory lives in `repisodic`, not in vault `MEMORY.md` files.
 */

import { AUTHORING_NOTE, DAILY_DIR, SCHEMA_NOTE } from "../layout.ts";
import {
  READ_TOOLS as MCP_READ_TOOLS,
  WRITE_TOOLS as MCP_WRITE_TOOLS,
  SERVER_NAME,
} from "../mcp-names.ts";
import {
  isDir,
  isSymlink,
  isUnder,
  joinPath,
  localDate,
  type Payload,
  pathFrom,
  payloadCwd,
  resolvedRoot,
} from "./common.ts";

function* ancestors(path: string): Generator<string> {
  let current = path;
  for (;;) {
    yield current;
    if (current === "/") return;
    const cut = current.lastIndexOf("/");
    current = cut <= 0 ? "/" : current.slice(0, cut);
  }
}

function linkedProjectDocs(cwd: string, root: string): [string, string] | null {
  for (const ancestor of ancestors(cwd)) {
    for (const dotDirectory of [".agents", ".agent"]) {
      const folder = joinPath(ancestor, dotDirectory);
      const candidate = joinPath(folder, "docs");
      try {
        if (!isDir(candidate)) continue;
        const target = pathFrom(candidate);
        if (target === null) continue;
        if ((isSymlink(candidate) || isSymlink(folder)) && isUnder(target, root)) {
          return [candidate, target];
        }
      } catch {}
    }
  }
  return null;
}

export interface SessionStartOptions {
  data?: Payload;
  /** The session's folder. */
  cwd?: string | null;
  /** The hook process's folder, for a session start whose payload names none. */
  processCwd?: string | null;
}

export function sessionContext(
  root: string,
  linked: [string, string] | null,
  _options: SessionStartOptions = {},
): string {
  const routes =
    `For durable vault work, read ${joinPath(root, "AGENTS.md")}, ` +
    `${joinPath(root, SCHEMA_NOTE)}, and ${joinPath(root, AUTHORING_NOTE)}.`;
  const access = linked
    ? `This project session reaches llmOS through ${linked[0]} ` +
      `(resolves to ${linked[1]}). Treat those files as Obsidian vault notes. `
    : `llmOS root: ${root}. `;
  const daily =
    `Insight worth keeping goes under ## Thoughts in ` +
    `${joinPath(root, DAILY_DIR, `${localDate()}.md`)} -- prose only, and never a ` +
    "restatement of commits, issues, or PRs, which GitHub already records.";
  return [`${access}${routes}`, daily, MCP_LINE].join("\n");
}

const MCP_LINE =
  `When the ${SERVER_NAME} MCP server is connected, use its tools before Grep, Read, or the ` +
  "llmos CLI: search to find notes about a topic; read with section or " +
  "properties_only when you need one heading or the frontmatter, not the whole note; list " +
  "with a folder for the properties of every note there; neighbors or subgraph for links; " +
  "set_property to change one property. All tools: " +
  `${MCP_READ_TOOLS.join(", ")} to look notes up; ${MCP_WRITE_TOOLS.join(", ")} to write ` +
  "(they stamp updated themselves).";

export function sessionStart(data: Payload, options: SessionStartOptions = {}): string | null {
  const root = resolvedRoot();
  if (root === null) return null;
  const cwd = payloadCwd(data) ?? options.processCwd ?? null;
  if (cwd === null) return null;
  const inside = isUnder(cwd, root);
  const linked = inside ? null : linkedProjectDocs(cwd, root);
  if (!inside && linked === null) return null;
  return sessionContext(root, linked, { ...options, data, cwd });
}
