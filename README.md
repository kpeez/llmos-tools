# llmOS tools

The `llmos` agent plugin and the `llmos` CLI for an llmOS vault, an
Obsidian vault at any path. Agents use them to read, write, search, and check
notes. The runtime is a native binary compiled with Blood (`blood/`).

## Install

Install a release archive with `scripts/install-native.sh`, or build from a
checkout with `just -f cli/justfile blood-build` (see
[Development](docs/development.md)). On a new host, run
`cli/scripts/bootstrap.sh <vault root>` after building to point the CLI at the
vault, install the plugin, and run `llmos doctor`. The vault can be at any path.

To install the plugin by hand, in Claude Code:

```text
/plugin marketplace add kpeez/llmos-tools
/plugin install llmos@llmos-tools
```

In Codex:

```text
codex plugin marketplace add kpeez/llmos-tools
codex plugin add llmos@llmos-tools
```

To update, run `claude plugin marketplace update llmos-tools` or
`codex plugin marketplace upgrade llmos-tools`.

In Antigravity (`agy`):

```sh
agy plugin install https://github.com/kpeez/llmos-tools
```

In Hermes Agent, link `hermes/` into each profile's `plugins/` folder and
enable it; the `setup-llmos` skill lists every step (MCP server, skills,
`SOUL.md`).

In OpenCode 2, copy `opencode/llmos.ts` into `~/.config/opencode/plugins/` and
add the MCP server with `opencode mcp add`; the `setup-llmos` skill lists the
commands.

To install the CLI by hand, see [CLI and scripts](docs/cli.md#install).

## Quick start

```sh
llmos --help
llmos health --vault llmos
```

Every command takes `--help`.

## What is included

| Part | What it does | Docs |
| --- | --- | --- |
| Skills | Five skills to file, ingest, consolidate, and repair notes, and to route CLI calls | [skills](docs/skills.md) |
| Hooks | Give agents vault context, guard shell moves, stamp frontmatter, and keep the index current | [hooks](docs/hooks.md) |
| MCP server | Typed read and write tools for the vault | [MCP server](docs/mcp.md) |
| CLI and scripts | `llmos` (with `llmos doctor`, `llmos audit`, and `llmos daily activity`) | [CLI and scripts](docs/cli.md) |

## Docs

- [Skills](docs/skills.md)
- [Hooks](docs/hooks.md)
- [MCP server](docs/mcp.md)
- [CLI and scripts](docs/cli.md)
- [Sources and compiled facts](docs/compiled-facts.md): the formats that
  `source add` writes and `claims lint` checks.
- [Ingest contract](docs/ingest-contract.md): how an agent writes facts from
  captured sources.
- [Development](docs/development.md): layout, the Blood workspace, and tests.
