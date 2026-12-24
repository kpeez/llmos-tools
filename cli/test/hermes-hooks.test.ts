/**
 * The Hermes hook adapter (`hermes/__init__.py`) native-first dispatch tests:
 * proves `LLMOS_HOOK_BIN` / `LLMOS_BIN` bypass `bun` completely, while auto-
 * discovered `<plugin>/dist/bin/llmos` and `~/.local/bin/llmos` require real
 * ELF/Mach-O magic bytes and reject `.ts` symlinks or shell scripts.
 */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeVault, scratch, TOOLS } from "./helpers.ts";

const FAKE_NATIVE_STUB = `#!/bin/sh
stdin=$(cat)
if [ "$1" != "hook" ]; then
  printf 'unexpected subcommand: %s\\n' "$1" >&2
  exit 99
fi
case "$2" in
session-start)
  printf 'HERMES-NATIVE-SESSION\\n'
  ;;
guard-bash)
  case "$stdin" in
  *DENY_ME*)
    printf 'hermes-native-guard-denied\\n' >&2
    exit 2
    ;;
  esac
  ;;
pre-tool-use)
  printf '{"hookSpecificOutput":{"additionalContext":"HERMES-NATIVE-PRE"}}\\n'
  ;;
post-tool-use)
  printf '{"hookSpecificOutput":{"additionalContext":"HERMES-NATIVE-POST"}}\\n'
  ;;
esac
`;

const DRIVER = `
import importlib.util, json, os, sys
from pathlib import Path

init_file = sys.argv[1]
spec = importlib.util.spec_from_file_location("llmos_hermes_test", init_file)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

req = json.loads(sys.stdin.read())
if req.get("dist_override"):
    mod.DIST = Path(req["dist_override"])

mode = req["mode"]
if mode == "dispatch":
    vault = req["vault"]
    note = os.path.join(vault, "notes", "n.md")
    out = {
        "session_start": mod.on_pre_llm_call(session_id="s1", is_first_turn=True),
        "guard_deny": mod.on_pre_tool_call(
            tool_name="terminal", args={"command": "echo DENY_ME"}, session_id="s1"
        ),
        "guard_allow": mod.on_pre_tool_call(
            tool_name="terminal", args={"command": "git status"}, session_id="s1"
        ),
        "transform_read": mod.on_transform_tool_result(
            tool_name="read_file", args={"path": note}, result="body", session_id="s1"
        ),
        "transform_write": mod.on_transform_tool_result(
            tool_name="write_file", args={"path": note}, result="ok", session_id="s1"
        ),
        "stop_cmd": mod._command("stop"),
    }
elif mode == "probe":
    out = {
        "native_bin": mod._native_bin(),
        "cmd_pre": mod._command("pre-tool-use"),
        "cmd_stop": mod._command("stop"),
    }
else:
    raise ValueError(f"unknown mode: {mode}")

print(json.dumps(out))
`;

function runHermes(
  request: Record<string, unknown>,
  env: Record<string, string>,
): Record<string, unknown> {
  const py = Bun.which("python3");
  if (!py) throw new Error("python3 not found");
  const folder = scratch("hermes-driver");
  const driver = join(folder, "driver.py");
  writeFileSync(driver, DRIVER);
  const proc = Bun.spawnSync({
    cmd: [py, driver, join(TOOLS, "hermes", "__init__.py")],
    stdin: new TextEncoder().encode(JSON.stringify(request)),
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`hermes driver exited ${proc.exitCode}: ${proc.stderr.toString()}`);
  }
  return JSON.parse(proc.stdout.toString()) as Record<string, unknown>;
}

describe("Hermes native-first hook dispatch", () => {
  test("LLMOS_HOOK_BIN bypasses Bun completely across all hook events", () => {
    const folder = scratch("hermes-native-dispatch");
    const vault = makeVault({ "notes/n.md": "---\ncreated: 2026-07-01\n---\n# N\n" });
    const stub = join(folder, "fake-llmos");
    writeFileSync(stub, FAKE_NATIVE_STUB);
    chmodSync(stub, 0o755);

    const res = runHermes(
      { mode: "dispatch", vault },
      {
        HOME: folder,
        // No bun anywhere in PATH or HOME.
        PATH: "/usr/bin:/bin",
        LLMOS_ROOT: vault,
        LLMOS_HOOK_BIN: stub,
      },
    );

    expect(res.session_start).toEqual({ context: "HERMES-NATIVE-SESSION" });
    expect(res.guard_deny).toEqual({ action: "block", message: "hermes-native-guard-denied" });
    expect(res.guard_allow).toBeNull();
    expect(res.transform_read).toBe("body\n\n[llmOS vault]\nHERMES-NATIVE-PRE");
    expect(res.transform_write).toBe("ok\n\n[llmOS vault]\nHERMES-NATIVE-POST");
    expect(res.stop_cmd).toEqual([stub, "hook", "stop"]);
  });

  test("rejects .ts symlinks and shell scripts in auto-discovery, accepts native ELF/Mach-O", () => {
    const folder = scratch("hermes-magic");
    const localBinDir = join(folder, ".local", "bin");
    const localBin = join(localBinDir, "llmos");
    mkdirSync(localBinDir, { recursive: true });
    const fakeTs = join(folder, "llmos.ts");
    writeFileSync(fakeTs, "console.log('nope');\n");
    symlinkSync(fakeTs, localBin);

    // 1. Symlink to a .ts script must NOT be selected as native binary.
    const tsLinkRes = runHermes({ mode: "probe" }, { HOME: folder, PATH: "/usr/bin:/bin" });
    expect(tsLinkRes.native_bin).toBeNull();
    expect(tsLinkRes.cmd_pre).toBeNull();

    // 2. Executable shell script in dist/bin/llmos must NOT pass magic-byte check.
    const fakeDist = join(folder, "dist");
    mkdirSync(join(fakeDist, "bin"), { recursive: true });
    const textBin = join(fakeDist, "bin", "llmos");
    writeFileSync(textBin, "#!/bin/sh\nexit 0\n");
    chmodSync(textBin, 0o755);
    const textRes = runHermes(
      { mode: "probe", dist_override: fakeDist },
      { HOME: folder, PATH: "/usr/bin:/bin" },
    );
    expect(textRes.native_bin).toBeNull();

    // 3. Mach-O 64-bit little-endian magic in ~/.local/bin/llmos IS accepted.
    const homeMacho = scratch("hermes-macho");
    const machoDir = join(homeMacho, ".local", "bin");
    const machoBin = join(machoDir, "llmos");
    mkdirSync(machoDir, { recursive: true });
    writeFileSync(machoBin, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]));
    chmodSync(machoBin, 0o755);
    const machoRes = runHermes(
      { mode: "probe", dist_override: fakeDist },
      { HOME: homeMacho, PATH: "/usr/bin:/bin" },
    );
    expect(machoRes.native_bin).toBe(machoBin);
    expect(machoRes.cmd_pre).toEqual([machoBin, "hook", "pre-tool-use"]);

    // 4. Native ELF in <plugin>/dist/bin/llmos takes precedence over ~/.local/bin/llmos.
    const elfDist = join(homeMacho, "plugin-dist");
    mkdirSync(join(elfDist, "bin"), { recursive: true });
    const elfBin = join(elfDist, "bin", "llmos");
    writeFileSync(elfBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
    chmodSync(elfBin, 0o755);
    const elfRes = runHermes(
      { mode: "probe", dist_override: elfDist },
      { HOME: homeMacho, PATH: "/usr/bin:/bin" },
    );
    expect(elfRes.native_bin).toBe(elfBin);
    expect(elfRes.cmd_stop).toEqual([elfBin, "hook", "stop"]);
  });
});
