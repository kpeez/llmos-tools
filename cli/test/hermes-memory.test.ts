/**
 * The Hermes memory provider (`hermes/memory_provider.py`), run by `python3`
 * with a stub of Hermes's `agent.memory_provider` module and a self-contained
 * stub `repisodic` executable (passed via `REPISODIC_BIN`).
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratch, TOOLS } from "./helpers.ts";

const FAKE_REPISODIC = `#!/usr/bin/env python3
import json, os, sys

state_file = os.environ["FAKE_REPISODIC_STATE"]
state = json.loads(open(state_file).read()) if os.path.exists(state_file) else {"next": 1, "items": {}, "calls": []}
args = sys.argv[1:]
as_json = False
if args and args[0] == "--json":
    as_json = True
    args = args[1:]
state["calls"].append(args)
cmd = args[0] if args else ""

def save_state():
    with open(state_file, "w") as f:
        json.dump(state, f)

if cmd == "scope":
    d = args[args.index("--dir") + 1] if "--dir" in args else ""
    scope = "github.com/example/my-repo" if "my-repo" in d else "personal"
    save_state()
    print(json.dumps({"scope": scope}) if as_json else scope)
elif cmd == "session-start":
    d = args[args.index("--dir") + 1] if "--dir" in args else ""
    scope = "github.com/example/my-repo" if "my-repo" in d else "personal"
    save_state()
    print(f"repisodic memory (scope: {scope} + personal)\\n- [feedback | personal | m0] Use uv\\nPast sessions: \`repisodic recall search\`")
elif cmd in ("remember", "supersede"):
    def opt(flag, default=""):
        return args[args.index(flag) + 1] if flag in args else default
    desc = opt("--description")
    body = opt("--body")
    if "DUPLICATE" in desc and "--new" not in args and cmd == "remember":
        save_state()
        sys.stderr.write("refused: found 1 near match(es) in scope\\n")
        sys.exit(2)
    mem_id = args[1] if cmd == "supersede" else f"mem-{state['next']}"
    if cmd == "remember":
        state["next"] += 1
    ev = {
        "mem_id": mem_id,
        "scope": opt("--scope", "personal"),
        "type": opt("--type", "project"),
        "description": desc,
        "body": body,
        "agent": opt("--agent", "cli"),
        "op": "supersede" if cmd == "supersede" else "save",
    }
    state["items"][mem_id] = ev
    save_state()
    print(json.dumps(ev))
elif cmd == "search":
    query = args[-1] if "--" in args else ""
    scope_filter = args[args.index("--scope") + 1] if "--scope" in args else None
    hits = []
    for item in state["items"].values():
        if item.get("forgotten"):
            continue
        if scope_filter and item["scope"] != scope_filter:
            continue
        if query.lower() in (item["description"] + " " + item["body"]).lower():
            hits.append({"memory": item, "score": -1.0})
    save_state()
    print(json.dumps(hits))
elif cmd == "forget":
    mem_id = args[-1]
    if mem_id not in state["items"]:
        save_state()
        sys.stderr.write(f"error: memory not found: {mem_id}\\n")
        sys.exit(1)
    state["items"][mem_id]["forgotten"] = True
    save_state()
    print(json.dumps({"mem_id": mem_id, "op": "forget"}))
else:
    sys.stderr.write(f"unknown command: {cmd}\\n")
    sys.exit(1)
`;

const DRIVER = `
import importlib.util, json, sys
stub, provider_file = sys.argv[1], sys.argv[2]
sys.path.insert(0, stub)
spec = importlib.util.spec_from_file_location("llmos_memory_provider", provider_file)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
request = json.loads(sys.stdin.read())
provider = module.LlmosMemoryProvider()
provider.initialize("session", **request["init"])
out = {
    "available": provider.is_available(),
    "prompt": provider.system_prompt_block(),
    "tools": [schema["name"] for schema in provider.get_tool_schemas()],
    "calls": [json.loads(provider.handle_tool_call(name, args)) for name, args in request["calls"]],
    "prefetch": provider.prefetch("hi", session_id="s1"),
    "recall_status": provider.recall_status(),
}
print(json.dumps(out))
`;

const STUB = `
from dataclasses import dataclass

class MemoryProvider:
    pass

@dataclass(frozen=True)
class RecallStatus:
    provider_label: str
    count: int
`;

interface RunResult {
  available: boolean;
  prompt: string;
  tools: string[];
  calls: unknown[];
  prefetch: string;
  recall_status: unknown;
}

function setup() {
  const folder = scratch("hermes-repisodic");
  const stub = join(folder, "stub");
  mkdirSync(join(stub, "agent"), { recursive: true });
  writeFileSync(join(stub, "agent", "__init__.py"), "");
  writeFileSync(join(stub, "agent", "memory_provider.py"), STUB);
  const driver = join(folder, "driver.py");
  writeFileSync(driver, DRIVER);
  const bin = join(folder, "fake-repisodic");
  writeFileSync(bin, FAKE_REPISODIC);
  chmodSync(bin, 0o755);
  const state = join(folder, "state.json");
  return { folder, stub, driver, bin, state };
}

function runProvider(
  s: ReturnType<typeof setup>,
  init: Record<string, unknown>,
  calls: [string, Record<string, unknown>][] = [],
  extraEnv: Record<string, string> = {},
): RunResult {
  const py = Bun.which("python3");
  if (!py) throw new Error("python3 not found");
  const proc = Bun.spawnSync({
    cmd: [py, s.driver, s.stub, join(TOOLS, "hermes", "memory_provider.py")],
    stdin: new TextEncoder().encode(JSON.stringify({ init, calls })),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: s.folder,
      REPISODIC_BIN: s.bin,
      FAKE_REPISODIC_STATE: s.state,
      ...extraEnv,
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`driver exited ${proc.exitCode}: ${proc.stderr.toString()}`);
  }
  return JSON.parse(proc.stdout.toString()) as RunResult;
}

describe("Hermes repisodic memory provider", () => {
  test("injects repisodic session-start and delegates save, search, supersede, and forget", () => {
    const s = setup();
    const repo = join(s.folder, "my-repo");
    mkdirSync(repo, { recursive: true });

    const res = runProvider(s, { cwd: repo, agent_context: "primary" }, [
      [
        "memory_save",
        {
          description: "Tank heater setting",
          body: "Set the heater to 26 C.",
          type: "project",
        },
      ],
      ["memory_search", { query: "heater" }],
      [
        "memory_save",
        {
          description: "Tank heater setting updated",
          body: "Set the heater to 27 C.",
          type: "project",
          supersede_id: "mem-1",
        },
      ],
      ["memory_forget", { id: "mem-1" }],
      ["memory_search", { query: "heater" }],
    ]);

    expect(res.available).toBe(true);
    expect(res.tools).toEqual(["memory_save", "memory_search", "memory_forget"]);
    expect(res.prompt).toContain("github.com/example/my-repo");
    expect(res.prompt).toContain("repisodic memory");
    expect(res.prompt).toContain("Use uv");
    expect(res.prefetch).toBe("");
    expect(res.recall_status).toBeNull();

    expect(res.calls[0]).toMatchObject({
      mem_id: "mem-1",
      scope: "github.com/example/my-repo",
      agent: "hermes",
      op: "save",
    });
    expect(res.calls[1]).toHaveLength(1);
    expect(res.calls[2]).toMatchObject({ mem_id: "mem-1", op: "supersede" });
    expect(res.calls[3]).toMatchObject({ mem_id: "mem-1", op: "forget" });
    expect(res.calls[4]).toEqual([]);
  });

  test("surfaces duplicate refusal from repisodic and blocks writes in subagents", () => {
    const s = setup();
    const dup = runProvider(s, { agent_context: "primary" }, [
      ["memory_save", { description: "DUPLICATE rule", body: "Body", type: "feedback" }],
      [
        "memory_save",
        { description: "DUPLICATE rule", body: "Body", type: "feedback", force_new: true },
      ],
    ]);
    expect(dup.calls[0]).toMatchObject({ duplicate: true });
    expect(dup.calls[1]).toMatchObject({ mem_id: "mem-1", scope: "personal" });

    const sub = runProvider(s, { agent_context: "subagent" }, [
      ["memory_save", { description: "Blocked", body: "No", type: "project" }],
      ["memory_forget", { id: "mem-1" }],
      ["memory_search", { query: "Body" }],
    ]);
    expect(sub.calls[0]).toMatchObject({ error: expect.stringContaining("does not write") });
    expect(sub.calls[1]).toMatchObject({ error: expect.stringContaining("does not write") });
    expect(sub.calls[2]).toHaveLength(1);
  });

  test("reports unavailable cleanly when repisodic is missing", () => {
    const s = setup();
    const missing = runProvider(
      s,
      { agent_context: "primary" },
      [["memory_search", { query: "x" }]],
      { REPISODIC_BIN: join(s.folder, "missing-repisodic") },
    );
    expect(missing.available).toBe(false);
    expect(missing.prompt).toBe("");
    expect(missing.calls[0]).toMatchObject({ error: expect.stringContaining("not available") });
  });
});
