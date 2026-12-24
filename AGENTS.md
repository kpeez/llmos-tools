# Agent instructions

This repository is the `llmos` agent plugin. The runtime is a native zero-Bun Blood `0.0.22` workspace in `blood/` (`blood/.blood-version`). The dev-only verification harness (Biome, TypeScript, contract snapshots, fixtures, manifest checks, release checks) lives in `cli/`.

Project documents live in the llmOS vault through `.agents/docs` (gitignored). Create the link from the repository root with `ln -s <vault root>/projects/llmos .agents/docs`, or from `cli/` with `ln -s <vault root>/projects/llmos ../.agents/docs`. Treat files reached through `.agents/docs` as canonical vault Markdown, not repository Markdown.

Keep `package.json` and `bun.lock` in `cli/`, never in the plugin root. `cli/test/hooks/manifest.test.ts` enforces this rule (see [docs/development.md](docs/development.md)).

## Work and verify

Every change goes through a pull request. Before a merge, run `repo-checks run merge` and `just pr-check` on the final head (from `cli/`). Preserve unrelated working-tree changes.

Tests and probes use `cli/test/fixtures/`, never the real vault (`$LLMOS_ROOT`). For live probes, point `LLMOS_ROOT` at a temporary vault and isolate qmd with `INDEX_PATH`, `QMD_CONFIG_DIR`, and `XDG_CACHE_HOME`.

Before calling a change complete, run each matching recipe from `cli/`:

| Change | Run |
| --- | --- |
| Any change | `just check` (after `bun install --frozen-lockfile`) |
| Command help or registry (`blood/crates/llmos-cli/registry.blood`) | `just blood-build` then `../artifacts/bin/llmos docs`, and commit `skills/vault-cli/references/commands.md` and `skills/vault-cli/SKILL.md` |
| Command behavior, MCP server, hooks, or service (`blood/`, `hooks/`) | `just verify-llmos` |
| Packaging or installer (`scripts/build-release.sh`, `scripts/install-native.sh`) | `just packaging-test` |
| Contract snapshots (`cli/test/contract/snapshots/`) | `just parity-oracle` |

- `just check` runs `blood-version`, `blood-check`, `blood-test`, `drift`, `types`, `lint`, `test`, `packaging-test`, `parity-oracle`, `release-check`, and `attribution`.
- `just verify-llmos` builds the release native `llmos` binary and drives CLI, MCP server, hooks, and service on a scratch fixture copy, writing evidence to `artifacts/verify-llmos/<timestamp>/`.
- Model checks (`verify-daily-digest`, `verify-memory-sync`, `verify-llmos-service`, and `llmos_core.lock`) run directly inside `blood test` via `pkg/verify` and `std.sys.SimFs`.

## Contract and invariants

- External contract covers canonical frontmatter on disk, CLI command names, flags, JSON shapes, exit codes (3 means Obsidian is not running), hook output channels, and digest markers and block hashes.
- `cli/test/contract/snapshots/` pins CLI, `normalize`, schema audit, and digest outputs (replayed by `cli/scripts/parity-oracle.ts`).
- `blood/crates/llmos-core`, `llmos-frontmatter`, `llmos-shell`, `llmos-vault`, and `llmos-workflows/core` declare `caps: []` (pure libraries; all host effects enter via `needs { ... }`).
- `hooks/hooks.json` must remain unchanged unless a Codex hook re-approval is intended.
- `hooks/run-hook.sh` and `hooks/run-mcp.sh` are pure POSIX `sh` wrappers invoking the native `llmos` binary with zero Bun dependency. `.mcp.json`, `.codex-mcp.json`, and `mcp_config.json` all route through `hooks/run-mcp.sh` (`cli/test/hooks/manifest.test.ts` pins all three).
- `blood/.blood-version` pins Blood (`0.0.22`); `just blood-version` enforces it.
- Ask the owner for the release level (`major`, `minor`, or `patch`), then run `just release <level>` from `cli/`. That recipe is the sole writer of `version` across `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.antigravity-plugin/plugin.json`, `cli/package.json`, and `blood/crates/llmos-core/lib.blood`, and it dates `CHANGELOG.md`.
- `just gen` regenerates `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`, and `just check` fails on drift.
