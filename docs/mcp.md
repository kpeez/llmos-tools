# MCP server

The plugin declares an MCP server named `llmos`, which starts in every Claude
Code, Codex, and Antigravity (`agy`) session where the plugin is enabled. The
server is implemented in native Blood (`blood/crates/llmos-mcp/`, wired into
`llmos_cli.main` as `llmos mcp`) and requires zero Bun/Node/Python at runtime.

| Tools | Kind |
| --- | --- |
| `read`, `list`, `neighbors`, `subgraph`, `check`, `health`, `search` | Read |
| `daily_append_thought`, `file_inbox`, `set_property` | Write; each stamps `updated` and triggers background embed (`start: false, update: true`) |

Every tool argument is strictly validated before dispatch (`additionalProperties: false`,
UTF-16 lengths, C0/DEL control-character checks, integer bounds, duplicate-key
and lone-surrogate rejection, structured `lex:`/`vec:`/`hyde:`/`intent:` query
validation). Every note path resolves inside the real vault root with symbolic
links resolved. All JSON-RPC frames emit exclusively through the `McpWriter`
service.

Claude Code reads `.mcp.json` (`sh ${CLAUDE_PLUGIN_ROOT}/hooks/run-mcp.sh`).
Codex reads `.codex-mcp.json` (`sh ./hooks/run-mcp.sh`, `cwd: "."`, with
per-tool approval modes: read tools `approve`, write tools `prompt`).
Antigravity reads `mcp_config.json` (`sh ${PLUGIN_ROOT}/hooks/run-mcp.sh`).

`hooks/run-mcp.sh` resolves the native `llmos` binary from `$LLMOS_BIN`,
`dist/bin/llmos`, `~/.local/bin/llmos`, or `PATH` (rejecting `.ts`/`.js`/`.mjs`
scripts) and runs `exec "$native_bin" mcp`. When no native binary is installed,
it serves a minimal POSIX `sh` JSON-RPC 2.0 `setup` tool explaining how to run
`scripts/install-native.sh`.

Hermes Agent lists `llmos mcp` under `mcp_servers` in each profile's
`config.yaml`.

Claude Code names the tools `mcp__plugin_llmos_llmos__<tool>`, Codex and Hermes
`mcp__llmos__<tool>`, and Antigravity `mcp_llmos_llmos_<tool>`.
