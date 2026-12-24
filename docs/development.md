# Development

This page is for people who change the code in this repository. Agent rules live in
[`AGENTS.md`](../AGENTS.md).

## Layout

```text
llmos-tools/
├── blood/                 # Native Blood 0.0.22 workspace (zero-Bun runtime)
│   ├── .blood-version     # Pinned Blood compiler version (0.0.22)
│   ├── workspace.blood    # Workspace members and lockfile (package.lock)
│   └── crates/
│       ├── llmos-core/        # VaultFile confinement, linear flock locks, run, git, root, dirty, heartbeat (caps: [])
│       ├── llmos-frontmatter/ # Failsafe comment-preserving YAML frontmatter parser/emitter (caps: [])
│       ├── llmos-shell/       # Shell grammar & guard analyzer (caps: [])
│       ├── llmos-vault/       # VaultModel, write locks, schema, authoring, health, claims lint, discover (caps: [])
│       ├── llmos-workflows/   # Code spans, markdown lint, templates, obsidian, daily, digest
│       ├── llmos-qmd/         # C FFI to libsqlite3, sqlite-vec, and libllama (Metal/CPU)
│       ├── llmos-service/     # Unix-socket warm qmd model daemon + pkg/verify model check
│       ├── llmos-mcp/         # 10-tool stdio JSON-RPC 2.0 MCP server (pkg/jsonrpc)
│       ├── llmos-hooks/       # Lifecycle hooks + pkg/verify memory-sync model check
│       ├── llmos-fmt/         # Obsidian Linter rules (26 rules)
│       ├── llmos-sources/     # Source capture (SSRF-guarded curl, defuddle, MinerU PDF)
│       └── llmos-cli/         # Unified native `llmos` binary (30 commands + hook + mcp + service)
├── hooks/                 # hooks.json + pure POSIX sh wrappers (run-hook.sh, run-mcp.sh)
├── hermes/                # Hermes Agent Python plugin calling `llmos hook <event>`
├── opencode/              # OpenCode server plugin calling `llmos hook <event>`
├── scripts/               # build-release.sh, install-native.sh, install-native.test.ts
├── skills/                # Plugin skills (incl. vault-cli reference & verb table)
├── .mcp.json              # MCP server config for Claude Code (.codex-mcp.json, mcp_config.json)
└── cli/                   # Dev-only verification harness (Biome, tsc, fixtures, snapshots, scripts)
```

The plugin root holds no `package.json`, and shipped plugins carry no Bun or
JavaScript runtime code. `scripts/build-release.sh` builds the `--release`
native `llmos` binary alongside bundled `libllama`/`libggml*` shared libraries,
and `scripts/install-native.sh` installs releases with SHA-256 verification and
atomic symlink swaps.

## Checks

From `cli/`, install dev tools once with `bun install --frozen-lockfile`, then run:

- `just check`: runs `blood-version`, `blood-check`, `blood-test` (including all
  `pkg/verify` model checks and `std.Tape` fuzz targets), `drift`, `types`,
  `lint`, `test` (manifest, release, and adapter checks), `packaging-test`
  (`scripts/install-native.test.ts`), `parity-oracle` (520 contract snapshots +
  17 hook cases), `release-check`, and `attribution`.
- `just verify-llmos`: drives the release native `llmos` binary, MCP server,
  hooks, and service against isolated fixture copies.
- `just pr-check`: verifies version rules and commit/PR attribution before merge.

`.githooks/check push` runs `just check` with `CI=true`; `.githooks/check merge`
also runs `just verify-llmos`.
