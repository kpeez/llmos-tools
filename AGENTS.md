# Agent instructions

This repository is the `llmos` agent plugin. Its Bun TypeScript project lives in `cli/`. Run `bun` and `just` commands from `cli/`, where `src/`, `bin/`, `test/`, `lint/`, and `scripts/` are relative to `cli/`.

Project documents live in the llmOS vault through `.agents/docs` (gitignored). Create the link from the repository root with `ln -s <vault root>/projects/llmos .agents/docs`, or from `cli/` with `ln -s <vault root>/projects/llmos ../.agents/docs`. Treat files reached through `.agents/docs` as canonical vault Markdown, not repository Markdown.

Keep `package.json` and `bun.lock` in `cli/`, never in the plugin root. `test/hooks/manifest.test.ts` enforces this rule (see [docs/development.md](docs/development.md)).

## Work and verify

Every change goes through a pull request. Before a merge, run `repo-checks run merge` and `just pr-check` on the final head. Preserve unrelated working-tree changes.

Tests and probes use `test/fixtures/`, never the real vault (`$LLMOS_ROOT`). For live probes, point `LLMOS_ROOT` at a temporary vault and isolate qmd with `INDEX_PATH`, `QMD_CONFIG_DIR`, and `XDG_CACHE_HOME` (as `isolatedEnv` in `test/helpers.ts` does).

Before calling a change complete, run each matching recipe from `cli/`:

| Change | Run |
| --- | --- |
| Any change | `just check` (after `bun install --frozen-lockfile`) |
| `src/hooks/`, `src/mcp-launcher.ts`, or core code they import | `just hooks`, and commit `dist/hooks.js`, `dist/pre-tool-use.js`, `dist/shell-grammar.js`, and `dist/mcp.js` |
| A command's help or registry entry | `bun bin/llmos.ts docs`, and commit `skills/vault-cli/references/commands.md` and `skills/vault-cli/SKILL.md` |
| Command behavior, MCP server, or hooks (`src/`, `dist/`, `hooks/`) | `just verify-llmos` |
| Daily note writes or digest (`src/digest.ts`, `src/daily.ts`, `src/write.ts`) | `just verify-daily-digest` |
| Vault git or lock code (`src/git.ts`, `src/lock.ts`, `src/hooks/sync.ts`, `pushNotes` in `src/digest.ts`) | `just verify-memory-sync` |
| Service lifecycle (`withStartLock`, `serveService`, or `close()` in `src/service.ts`, `servicePaths` in `src/service-client.ts`) | `just verify-llmos-service` |
| `withNoteLock` in `src/write.ts` | `just verify-models` (all three model recipes above) |
| Intended contract change | `just contract-record`, and review the snapshot diff in the pull request |

- `just check` runs `drift`, `types`, `lint`, `test`, `smoke`, `hooks-drift`, `release-check`, and `attribution`. It is not read-only because `drift` regenerates catalogs and `hooks-drift` rebuilds bundles before diffing. It skips the Tear model checks (`just verify-models`), which the merge check runs.
- `just verify-llmos` drives the CLI, MCP server, and hooks on a scratch fixture copy and writes evidence to `artifacts/verify-llmos/<timestamp>/`.
- The four repo-local verification skills live in `.agents/skills/`, each with a committed link at `.claude/skills/<skill>` (to `../../.agents/skills/<skill>`). The five plugin skills in `skills/` are not linked in `.claude/skills/`.
- To check frontmatter invariants on the real vault, copy it outside the vault, run `just invariants <copy>`, and write any `--report FILE` output to `artifacts/`. Never pass the live vault.

## Contract

The external contract covers canonical frontmatter on disk, CLI command names, flags, JSON shapes, exit codes (3 means Obsidian is not running), hook output channels, and digest markers and block hashes.

- `test/contract/snapshots/` pins CLI, `normalize`, schema audit, and digest outputs. Change snapshots only for an intended contract change. `test/hooks/` pins hook output channels.
- `src/commands.ts` is the command registry (`src/cli.ts`, entry points in `bin/`). Handlers return results and never print or exit. `bun test` fails when `skills/vault-cli/references/commands.md` or the verb table in `skills/vault-cli/SKILL.md` differs from the registry.
- `Context.fetch` is the network seam for `source add`. Tests replay `test/fixtures/web/` (or in-memory pages) and never touch the network.

## One door per risk

Each risky operation has one module. Biome lints (`biome.json`, `lint/*.grit`) and types enforce git, subprocesses, locks, vault reads, and hook channels. MCP argument checks remain behavioral invariants with no Biome lint.

- **Git (`src/git.ts`).** Run git only through `src/git.ts` (timeouts, path-safe options, no `rebase`, `stash`, `reset`, or `pull`). `lint/git-spawn.grit` and `lint/git-words.grit` enforce this, except template literals, ternaries, reassignments, and runtime-built strings.
- **Subprocesses (`src/run.ts`).** Spawn subprocesses only through `run`, `start`, or `startDetached` with `timeoutMs`. `lint/subprocess.grit` enforces this in `cli/`, not in `opencode/llmos.ts`. `runHook` (`src/hooks/runtime.ts`) arms the hook deadline from `src/hook-limits.ts`, and `run` trims each call to the time left. `test/hooks/manifest.test.ts` checks `HOOK_TIMEOUT_MS` against `hooks/hooks.json` and Hermes `guard-bash`, and checks `HOOK_RESERVE_MS < 1000`. Keep per-call limits at or above prior values.
- **Locks (`src/lock.ts`).** Take every lock through `src/lock.ts` (kernel-dropped exclusive SQLite transaction, refuses symlink lock paths) and wrap read-modify-write note updates in `withNoteLock` (`src/write.ts`). Hold `HeldLock` until `release()` so garbage collection does not free it early. Keep lock files out of the vault tree and write no stale-file cleanup logic. `lint/lock.grit` (`test/lock-lint.test.ts`) enforces this in `cli/src/`, `cli/bin/`, and `cli/scripts/` outside `src/lock.ts` by banning SQLite and file-lock module loads, raw `BEGIN EXCLUSIVE` or `BEGIN IMMEDIATE` statements, raw filesystem calls on `.lock`, `.lock.db`, or lock-named paths, and `HeldLock` casts. Remaining behavioral rules include wrapping note updates in `withNoteLock`, holding `HeldLock` until `release()`, and indirect lock-path aliases.
- **Vault reads (`src/vault-file.ts`).** `resolveInVault(root, relative)` is the sole constructor of `VaultFile` (regular file inside the real vault root, no dot folders). It refuses absolute paths, escaping `..`, links out of the vault or to missing files, and folders (interior `..` is normalized and checked against the real root). `biome.json` (`noRestrictedImports`, `lint/vault-reads.grit`) enforces this in core vault modules. Uncovered surfaces include `src/sources.ts`, `readSkillFile` in `src/docs.ts`, `src/hooks/stamp.ts`, `hermes/`, and `readWalkedNote` (refuses absolute paths and escaping `..`, follows symlinks for `walkVault` paths).
- **Hook and MCP output (`emit()` in `src/hooks/runtime.ts`).** Hooks emit protocol output only through `emit()`, and `src/mcp.ts` writes JSON-RPC through its injected `Writable` stream (`src/commands.ts` passes `process.stdout`). `lint/hook-channels.grit` bans direct `console`, `globalThis`, `process.stdout`, `Bun.stdout`, and `process.cwd` in `src/hooks/` (including `src/hooks/sync.ts`) and `src/mcp.ts`, except `src/hooks/main.ts`, `src/hooks/pre-tool-use.ts`, and `src/hooks/runtime.ts`. Uncaught bypasses include computed keys, aliases, `process.env.PWD`, `path.resolve(".")`, and `fs.writeSync`.
- **MCP server (`src/mcp.ts`).** Validate every tool argument in its handler, route vault paths through `resolveInVault` or `src/write.ts`, and add no shell or arbitrary-file tool. Keep `--no-install --no-env-file --config=/dev/null` in `.mcp.json`, `.codex-mcp.json`, and `mcp_config.json` (`test/hooks/manifest.test.ts` pins all three).

## Bundles, Bun, and releases

- `src/hooks/pre-tool-use.ts` builds the shared hot bundle (`dist/pre-tool-use.js`) for `pre-tool-use` (matched tool calls) and `guard-bash` (Hermes terminal calls). Keep YAML, vault-model, and frontmatter code out of its imports, and keep `@tobilu/qmd` out of all hook bundles (`test/hooks/hot-bundle.test.ts` enforces both).
- `.tool-versions` pins Bun for local builds and `.githooks/check`, and `just hooks` refuses any other version. Update `.tool-versions` and `@types/bun` in `package.json` together. Changing `hooks/hooks.json` requires every host to re-approve Codex hooks.
- Ask the owner for the release level (`major`, `minor`, or `patch`), then run `just release <level>`. That recipe is the sole writer of `version` across `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.antigravity-plugin/plugin.json`, and `package.json`, and it dates `CHANGELOG.md`.
- `just release-check` fails on version mismatches, missing `CHANGELOG.md` headings, or a missing `origin/main`, and warns when shipped files changed without a release. `just pr-check` also fails on version changes in PRs not titled `chore(release): ...`. `just gen` regenerates `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`, and `just check` fails on drift.
