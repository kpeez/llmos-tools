# CLI and scripts

This page is for people who run the llmOS CLI or its scripts.

## Install

On a new host, `cli/scripts/bootstrap.sh <vault root>` from a checkout installs
the CLI, sets the vault root (any path, such as the root of the vault's own Git
repository), installs the plugin for each agent on `PATH`, and runs
`llmos doctor`. The `setup-llmos` skill also
installs the CLI. By hand, install a release archive with `scripts/install-native.sh`:

```sh
sh <checkout>/scripts/install-native.sh
```

This verifies the release archive's SHA-256 against `SHA256SUMS.txt`, stages
`~/.local/share/llmos/<version>/bin/llmos` and its bundled native libraries,
links `~/.local/bin/llmos`, and points `~/.local/share/llmos/current` at the
new version. Hermes Agent runs its plugin through `current`. To build from a
checkout instead, run `just -f cli/justfile blood-build`.

## `llmos`

Every `llmos` command resolves the vault root, runs a handler that
returns a result, and prints JSON, so agents get predictable, parseable
output for reads, listings, moves, links, daily notes, inbox filing, graph
neighbors, search, and vault health checks. The command registry lives in the Blood workspace (`blood/crates/llmos-cli/`).
`skills/vault-cli/references/commands.md` is the routing table skills use to
pick the right verb.

Vault-root resolution lives in `blood/crates/llmos-core/`, which the CLI, the
digest, the hooks, and the MCP server share, so they agree on where the vault is.

## Subcommands and scripts

- **`llmos doctor`** — end-to-end health check: is the vault root valid, are
  the CLI and `qmd` reachable, is the collection indexed, does the MCP server
  start and list its tools, and have the installed plugin hooks run for each
  agent (Claude Code, Codex, Antigravity, Hermes Agent). It also reports the
  `memory` collection (`qmd-memory-collection`) and how many memory notes lack
  an embedding (`memory-embeddings`), the llmOS service (`service`: off,
  not running, or running with its loaded models), and each Hermes profile
  (`hermes-profile-<name>`: wired to llmOS or not).
- **`llmos audit`** — audits frontmatter contracts across the vault; read-only.
- **`llmos fmt [paths...] [--check]`** — formats notes with native rules
  implemented in `blood/crates/llmos-fmt/` matching the vault's
  [Obsidian Linter](https://github.com/platers/obsidian-linter) settings
  (`.obsidian/plugins/obsidian-linter/data.json`), so the result matches
  Obsidian's lint-on-save. It runs the rules again until a pass changes nothing
  (at most 5 passes; else the note is `failed`). It skips `raw/`, dot folders,
  and the Linter's ignored folders and files, and it fails when the vault has
  no Linter settings. `--check` writes nothing and exits 1 when a note would
  change.
- **`llmos daily activity`** — writes the machine-owned `## Projects` block of
  daily notes from GitHub activity. Deterministic: fetch → hash → one model
  call → verify → write. It runs the model as an opencode agent with every
  tool denied.
- **`cli/scripts/`** — `bootstrap.sh`, `release.ts`, `gen-marketplaces.ts`
  (writes the marketplace catalogs at the repository root; `just gen`, and
  `just check` fails when a catalog is stale), `parity-oracle.ts`, and
  `bench-blood.ts`.
- **`scripts/`** — `build-release.sh` and `install-native.sh`.
