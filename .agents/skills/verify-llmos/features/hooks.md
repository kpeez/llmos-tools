# Hooks

The native `llmos` binary serves hook events for Claude Code and Codex through `llmos hook <event>` (`pre-tool-use`, `session-start`, `post-tool-use`, and `stop`). Each event reads JSON on stdin and answers on its own output channel.

## Sub-features

- `session-start` prints vault context to stdout when the cwd is inside the vault.
- `pre-tool-use` returns `additionalContext` JSON for a tool call on a vault note. For a Bash call it also runs the guard: it exits 2 with the reason on stderr to deny a raw `mv` of a vault note or an untargeted `obsidian-cli` verb.
- `post-tool-use` stamps `updated` on a note a Write tool changed.
- `stop` runs a reindex when a vault write (the CLI, the MCP server, or `post-tool-use`) set the dirty flag. Not driven here; `cli/test/hooks/reindex-after-writes.test.ts` drives it.

## How to get to it (user POV)

- The agent harness runs `sh "$CLAUDE_PLUGIN_ROOT"/hooks/run-hook.sh <event>` from `hooks/hooks.json`, which dispatches to `llmos hook <event>`. A user never calls it by hand.
- The harness sets `CLAUDE_PLUGIN_ROOT`. The skill does not need it.

## Driving it with scripts/verify.ts

Preconditions: launch and doctor passed. The harness sets `CLAUDECODE=1`, as Claude Code does, so the hook heartbeat names `claude`.

- **session-start.** `echo '{"cwd":"<vault>","session_id":"verify"}' | llmos hook session-start`. Exit 0. Stdout starts with `llmOS root: <vault>`.
- **session-start outside.** The same with `cwd` outside the vault. Exit 0, no output.
- **session-start via config.json.** With `LLMOS_ROOT` unset and `$HOME/.config/llmos/config.json` setting `vault_root`, `session-start` resolves the vault root and prints `llmOS root: <vault>`.
- **session-start via symlinked `.agents/docs`.** From a repo containing `.agents/docs -> <vault>/projects/demo` (with `LLMOS_ROOT` unset), `session-start` prints `This project session reaches llmOS through ...`.
- **pre-tool-use (Read).** Payload `{"tool_name":"Read","cwd":"<vault>","session_id":"verify","tool_input":{"file_path":"<vault>/notes/alpha.md"}}`. Stdout is JSON with `hookSpecificOutput.additionalContext` that says "Obsidian vault note".
- **Bash raw mv.** Payload `{"tool_name":"Bash","cwd":"<vault>","tool_input":{"command":"mv <vault>/notes/alpha.md /tmp/x.md"}}` with event `pre-tool-use`, run with `llmos hook pre-tool-use`. Exit 2. Stderr names `obsidian-cli move`.
- **Bash untargeted.** Command `obsidian-cli read`. Exit 2. Stderr names `file=`.
- **Bash allowed.** Command `ls`. Exit 0, no stderr.
- **post-tool-use.** Payload with `tool_name: "Write"` and the path of `notes/alpha.md`. Exit 0. The note now holds `updated: <today>`.
- Run: `bun scripts/verify.ts drive hooks`. Evidence goes to `hooks/`.

## Gotchas

- A hook failure never blocks a tool. An error exits 0 with no output. An empty stdout alone does not prove the hook worked. Check the file effect for `post-tool-use`.
- The hooks write a heartbeat and a dirty flag. The harness keeps them in the scratch `HOME` and `TMPDIR`.
- Changing `blood/crates/llmos-hooks/` needs `just -f cli/justfile blood-build` (or letting `just verify-llmos` rebuild `artifacts/bin/llmos`).
- The cloud path (`CLAUDE_CODE_REMOTE=true`) pulls a git vault. It is not driven.
