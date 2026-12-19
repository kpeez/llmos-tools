---
name: verify-daily-digest
description: Model-check with @anomaly/tear directly against real production code that the daily digest never deletes a thought or a note that someone writes while the digest waits on the model. Use when a change touches processDay, atomicWrite, replaceBlock, or newNoteText in cli/src/digest.ts, or how daily notes are written (cli/src/daily.ts, cli/src/write.ts, cli/src/lock.ts), or when `just verify-daily-digest` fails.
---

# Verify the daily digest's note write

## The rules

Primary rule:

- `NoThoughtLost`: every thought saved before, during, or after `processDay`
  stays in the daily note's `## Thoughts` region (before `MARKER_START`) on
  disk.

Harm when it breaks: the digest silently deletes a thought that Kyle or an
agent wrote to today's note, or replaces a note that someone created, while
the digest waited on the model.

Companion invariants checked after every step:

- `MarkersValid`: whenever the digest wrote the note or markers exist, there
  is one `MARKER_START` followed by one `MARKER_END`, the stored SHA-256 hash
  matches `blockHash`, the latest PR link appears inside the block, and no
  unneutralized `<!--` survives inside the block.
- `LockNotHeldDuringSummarize`: `tryLock` succeeds inside `summarize()`,
  proving `withNoteLock` is never held across the slow model call.
- `NoTempFilesLeft`: `atomicWrite` and `atomicReplace` leave no stray
  temporary files in `daily/`.
- `OutcomeMatchesDisk`, `HashGateSkipsModel`, `HashGatePreservesBytes`,
  `SilentSkipsModel`, `SilentPreservesBytes`: `processDay` returns the exact
  outcome (`created`, `updated`, `unchanged`, `silent`), skips `summarize()`
  on hash match or empty activity, and leaves file bytes untouched.
- `BareRefusalPreservesDisk`: `appendThought` throws `MachineOwnedBlock` on a
  markerless Obsidian note without modifying disk.
- `withNoteLock` mutual exclusion: a held SQLite kernel lock causes
  `withNoteLock` to throw `WriteRefused` until released.

## Run it

From the repository root:

```sh
bun .agents/skills/verify-daily-digest/scripts/check.ts
```

Or from `cli/`:

```sh
just verify-daily-digest
```

`scripts/check.ts` requires `@anomaly/tear` in `cli/node_modules` (installed by
`bun install` in `cli/`). It runs fully offline and deterministically in ~10 s,
exiting 0 only when all three stages pass:

1. **Real-code Tear MBT** (`scripts/daily-digest.tear.ts`, `--runs 60 --seed 42`,
   `maxSteps: 6`): every invariant holds across 60 trials (360 steps) on real
   production code, and all 14 reach probes meet their `cover` thresholds.
2. **Real lock check**: `withNoteLock` in `cli/src/write.ts` refuses entry
   while `tryLock` in `cli/src/lock.ts` holds the vault's note lock.
3. **Real-code mutant proof**: three temporary mutated copies of
   `cli/src/digest.ts` fail specifically on `assert:NoThoughtLost`:
   - `stale-snapshot` (uses pre-model `text` for both absent and present notes);
   - `stale-existing-only` (writes stale `text` only when the note already existed);
   - `stale-absent-only` (checks pre-model `text !== ""` instead of re-checking `existsSync(notePath)`).

## What the Tear suite drives

`scripts/daily-digest.tear.ts` runs per-trial isolated scratch vaults on disk
(each with its own `XDG_STATE_HOME` and `GIT_CEILING_DIRECTORIES`) and calls
the real production code directly:

| Operation | Real code executed |
| --- | --- |
| Digest run | `processDay` in `cli/src/digest.ts` (calling `readProjects`, `groupByProject`, `blockHash`, `existingHash`, `completeSummary`, `buildBlock`, `withNoteLock`, `atomicWrite`, `replaceBlock`, `newNoteText`) with stub `gh` and an injected `summarize` callback |
| CLI thought writer | `expandDailyTemplate` (`cli/src/template.ts`), `createNote` and `appendThought` (`cli/src/write.ts`), `bodyWithThought` and `MachineOwnedBlock` (`cli/src/daily.ts`), `withNoteLock` (`cli/src/lock.ts`) |
| Raw Obsidian writer | Direct unlocked file create (template or bare markerless note) and in-place `## Thoughts` edit on disk |
| Concurrent mid-call writes | 0 to 2 generated writer operations executed inside `summarize()`, including across `completeSummary` omission retries |

## Reach probes

`cover` in `scripts/daily-digest.tear.ts` requires every branch to execute
under the committed `--runs 60 --seed 42` settings:

- `pre-digest-thought` (>= 15%) and `post-digest-thought` (>= 15%)
- Absent-note creation during `summarize()`: `mid-create-cli` (>= 2%),
  `mid-create-obsidian-bare` (>= 2%), `mid-create-obsidian-template` (>= 2%)
- Existing-note append during `summarize()`: `mid-append-cli` (>= 10%),
  `mid-append-obsidian` (>= 15%)
- Multiple thoughts saved in one `summarize()` window: `mid-multi-thought` (>= 10%)
- Digest outcomes and edge paths: `digest-created-fresh` (>= 5%),
  `digest-repeated-update` (>= 15%), `digest-hash-unchanged` (>= 15%),
  `digest-omission-retry` (>= 15%), `digest-silent` (>= 10%),
  `cli-refused-bare-note` (>= 2%)

## Assumptions not covered

- Inside `withNoteLock`, the second `readText` and the rename in `atomicWrite`
  are separate syscalls. Every llmOS writer (`appendThought`, `setProperty`,
  `recordRun`, `removeProperty`, `appendContent`, `stampNote`,
  `stampProperties`, and the PostToolUse stamp hook) takes `withNoteLock`.
  Obsidian takes no lock, so an Obsidian save in that microsecond window can
  still be lost; this suite covers the seconds-to-minutes model-call window.
- One digest run executes at a time (the systemd timer starts one service).
- `--push` (`pushNotes`) and Git merges between hosts are covered by
  `verify-memory-sync`.

## When a change touches the covered code

1. Run `just verify-daily-digest` (or `bun .agents/skills/verify-daily-digest/scripts/check.ts`)
   before and after the change.
2. When `scripts/check.ts` fails on real `cli/src/digest.ts`, inspect the
   shrunk counterexample and replay it directly with Tear:

   ```sh
   ./cli/node_modules/.bin/tear test .agents/skills/verify-daily-digest/scripts/daily-digest.tear.ts --replay <tpbt1_token>
   ```

   Never weaken `NoThoughtLost` to make a failing check pass.
3. When a new writer path or digest branch is added, add it to
   `scripts/daily-digest.tear.ts` with a corresponding `cover` reach probe.
4. When a refactor changes the `existsSync(notePath)` or `replaceBlock(readText(...), block)`
   lines inside `processDay` in `cli/src/digest.ts`, update the mutation anchors
   in `scripts/check.ts` so all three real-code stale-write mutants keep
   exercising the real write block.
