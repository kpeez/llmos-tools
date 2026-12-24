# Capture a source

`source add` freezes an arXiv paper, web page, or PDF into `raw/<slug>/`: raw bytes, figures, converted text, and a manifest in `source.md`.

## Sub-features

- `capture-arxiv` captures an arXiv paper from its HTML version.
- `capture-repeat` leaves a captured source unchanged and exits 0.
- `refuse-local` refuses a URL aimed at an IP address or a local host.
- `capture-pdf` converts a PDF with MinerU. Not driven.

## How to get to it (user POV)

- CLI: `llmos source add <arXiv id|URL|PDF|inbox note>`.
- Skill `llmos:ingest-source` calls it.
- No MCP tool.

## Driving it with scripts/verify.ts

Preconditions: launch and doctor passed. No network is used.

- **Offline fixtures.** `blood test llmos_sources` exercises recorded arXiv/web pages in `cli/test/fixtures/web/` without network access.
- **Refuse.** `llmos source add http://127.0.0.1:9/x`. Exit not 0: "names an IP address, not a host". The command makes no request.
- Run: `bun scripts/verify.ts drive source-capture`. Evidence goes to `source-capture/`.

## Gotchas

- A real run is `llmos source add 1811.00743`. It requests `arxiv.org` and the figure hosts, and writes `raw/arxiv-1811.00743v2/` in the vault. Do it only on request and only on a scratch vault.
- The recorded figures are 48-pixel stand-ins.
- A web page needs defuddle (installed). A PDF needs MinerU (`LLMOS_MINERU` or `mineru-kit`). `capture-pdf` is not driven: no MinerU here.
- `source add` accepts only the vault `llmos`.
