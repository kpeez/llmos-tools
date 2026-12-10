---
name: vault-cli
description: Route vault operations to the llmos MCP tools when the server is connected, else the llmos CLI. Use when reading, listing, moving, linking, or filing notes, working with daily notes, checking vault health, or otherwise needing a deterministic headless verb against the llmOS vault or another Obsidian vault instead of hand-typed obsidian-cli calls.
---

# Vault CLI

## Prefer the MCP tools when they are connected

The plugin's `llmos` MCP server offers the common verbs as typed tools for
the llmOS vault: `read`, `list`, `neighbors`, `subgraph`, `check`, `health`,
and `search` to look notes up; `daily_append_thought`, `file_inbox`, and
`set_property` to write; `memory_save`, `memory_search`, and `memory_forget`
for shared project memory. Claude Code lists them as
`mcp__plugin_llmos_llmos__<tool>`, Codex as `mcp__llmos__<tool>`; their
schemas load on demand. When they are present, use them instead of the
matching verb: arguments need no shell quoting, the vault model and the
search models stay loaded, and the write tools stamp `updated`
themselves. Each tool's help is the help of the verb below.

Use them before `Grep` and `Read` too, because they return less text:
`search` finds notes about a topic; `read` with `section` returns one
heading's text and with `properties_only` only the frontmatter; `list` with
a `folder` returns the properties of every note there in one call.

Use the CLI for everything else: another vault (`--vault NAME`), `list` of the whole vault, `move`, `delete`, `create`,
`append`, `remove-property`, `daily get-or-create`, `daily recent`,
`reindex`, and any session where the server is not connected. A `setup` tool
in its place means the CLI is not installed; run `setup-llmos`.

## The CLI

`llmos` is a TypeScript CLI run by Bun. Its command registry
(`cli/src/commands.ts`) is the single source of truth for every verb's
parameters, behavior, and output shape. Discovery is two hops: this table
tells you which verb to run, `llmos <cmd> --help` tells you everything
else.

Reads, deletes, and content or property writes work with Obsidian closed:
writes are atomic file writes in the canonical frontmatter form, and `delete`
moves a note into `.trash/` by an exclusive rename that never overwrites.
Only `move` and `file-inbox` need the running app; they confirm
`alwaysUpdateLinks` is enabled, verify the destination on disk afterwards,
and exit 3 when the app is not running. `search` and `reindex` use qmd's
index through its SDK.

Search stays current after writes. After each turn that changed the vault,
the plugin's Stop hook runs `llmos reindex --no-embed` to refresh keyword
search, then asks the warm llmOS service (`llmos service serve`) to embed
`llmos` in the background (starting the service detached with `--embed llmos`
when it is down). The service keeps models loaded across calls for 30 minutes
of inactivity. Run `llmos reindex` by hand to embed and clean up
synchronously. `llmos health` reports any documents still waiting as
`qmd_unembedded`.

## Structured `lex:` and `vec:` queries

Prefer structured queries over `--hybrid` when you combine exact terms with
conceptual retrieval. A structured query skips qmd's slow 1.7B query-expansion
model and routes each line directly to BM25 (`lex:`) or vector search
(`vec:` and `hyde:`), then fuses hits with RRF and optional reranking.

Pass newline-separated typed lines to MCP `search`, `llmos search`, or
`qmd query -c llmos`:

```sh
llmos search $'lex: "exact phrase" keyword -excluded\nvec: conceptual description of the topic'
llmos search $'lex: macaque face recognition\nvec: primate facial identification benchmarks' --no-rerank
qmd query -c llmos $'intent: find dataset sample sizes\nlex: MacaqueFaces\nvec: number of images and subjects'
```

- `lex:` runs BM25 keyword search (supports `"quoted phrases"` and `-negation`).
- `vec:` runs vector similarity search against embedded notes.
- `hyde:` runs vector similarity against a short hypothetical answer passage.
- `intent:` (at most one line) guides reranking and snippet selection.
- Pass `--no-rerank` (CLI) or `rerank: false` (MCP) for fast RRF-only fusion without the reranker model.

## Verbs

<!-- BEGIN GENERATED VERB TABLE -->
| verb | summary |
| --- | --- |
| `append` | Append content to the end of an existing note. |
| `audit` | Check every llmOS note against the property contract (read-only). |
| `check` | Review one note for unlinked references and Markdown that renders wrongly; with no note, list notes whose frontmatter does not parse. |
| `claims lint` | Check the fact and conflict callouts of notes: each quote occurs in its source section, and each number of a fact occurs in its quote. |
| `config set-root` | Validate a vault root and write it to the llmOS config file. |
| `create` | Create a new note, optionally from a vault template. |
| `daily activity` | Write the machine-owned `## Projects` block of daily notes from GitHub activity. |
| `daily append-thought` | Append `text` under today's daily note's `## Thoughts` heading. |
| `daily get-or-create` | Print today's daily note as JSON, creating it from the daily template if it is missing. |
| `daily recent` | Print the last `n` daily notes' frontmatter and body as JSON, most recent first. |
| `delete` | Move a note to .trash/ by an exclusive rename that never overwrites. |
| `discover` | Rank clusters of notes that restate the same works, as candidates to consolidate. |
| `docs` | Regenerate the vault-cli skill's command reference and verb table from this CLI. |
| `doctor` | Check this host's llmOS prerequisites (read-only). |
| `file-inbox` | File an inbox note: move it via obsidian-cli and stamp its destination properties. |
| `fmt` | Format notes with the vault's Obsidian Linter rules and settings. |
| `health` | Report vault hygiene: orphans, dead-ends, unresolved wikilinks, schema violations, stale inbox items, overdue jobs, and qmd index gaps. |
| `list` | Print every note in the vault with its frontmatter and body as JSON. |
| `mcp` | Serve the llmOS vault tools to an agent over MCP on stdin and stdout. |
| `memory forget` | Delete one shared memory: its topic note and its MEMORY.md index line. |
| `memory save` | Save one shared memory: a topic note and its MEMORY.md index line. |
| `memory scope` | Print which project's shared memory a session uses, and its index path. |
| `memory search` | Search one project's shared memory notes; semantic by default. |
| `move` | Move or rename a note via obsidian-cli, rewriting every backlink. |
| `neighbors` | Print one note's outgoing links, backlinks, and shared-topic siblings. |
| `read` | Print one note's frontmatter and body as JSON. |
| `reindex` | Update, embed, and clean up the qmd index for a collection. |
| `remove-property` | Remove a property from a note. |
| `search` | Search a qmd collection for notes: keyword by default, --semantic for vector search, --hybrid or structured lex:/vec: queries. |
| `service serve` | Run the llmOS service: one warm qmd model set for every agent session on this host. |
| `service status` | Say whether the llmOS service runs, and what it holds. |
| `set-property` | Set a property on a note. |
| `source add` | Capture an arXiv paper, web page, or PDF into a frozen source folder: raw bytes, figures, converted text, and a manifest. |
| `subgraph` | Print the transitive neighborhood of a note out to `depth` hops as JSON. |
<!-- END GENERATED VERB TABLE -->

Run `llmos <cmd> --help` for a verb's full parameters, output shape,
and example invocations. The complete per-command docs (the same text
`--help` renders) are also collected in `references/commands.md`.

## Cold-agent walkthrough

Task: "what links to note X". Two hops:

1. Scan the table above for a verb about links -- `neighbors` reads
   "outgoing links, backlinks, and shared-topic siblings".
2. Run it: `llmos neighbors X --vault llmos`.

No prior knowledge of the vault, the library, or Obsidian is required.

## Regenerating this file

This table and `references/commands.md` are generated from the command
registry -- never hand-edit either. After changing a command's help text or
adding a command, run from `cli/`:

```sh
bun bin/llmos.ts docs
```

`bun test` fails while either file is stale.
