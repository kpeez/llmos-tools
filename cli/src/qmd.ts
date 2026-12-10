/**
 * qmd search and indexing through its SDK (`@tobilu/qmd`, pinned exactly).
 *
 * The store is the one the `qmd` command uses: the index at
 * `$INDEX_PATH`, else `$XDG_CACHE_HOME/qmd/index.sqlite`, else
 * `~/.cache/qmd/index.sqlite`; and the collections from qmd's YAML config
 * (`$QMD_CONFIG_DIR`, else `$XDG_CONFIG_HOME/qmd`, else `~/.config/qmd`, file
 * `index.yml`), which qmd syncs into the index on every open. The package is
 * imported only when a qmd verb runs: the import alone costs about 48 ms, and
 * hooks must never pay it.
 *
 * The install exposes this same package's `qmd` command, so each host has one
 * qmd version writing the shared index.
 */

import { existsSync, readFileSync } from "node:fs";
import type { ExpandedQuery, QMDStore } from "@tobilu/qmd";
import { parse as parseYaml } from "yaml";
import { controlCharacters } from "./control-characters.ts";
import type { MemoryScope } from "./memory.ts";
import {
  type Env,
  MEMORY_COLLECTION,
  MEMORY_PATTERN,
  type QmdLocation,
  qmdLocation,
} from "./qmd-location.ts";

export { type Env, MEMORY_COLLECTION, MEMORY_PATTERN, type QmdLocation, qmdLocation };

interface ConfiguredModels {
  embed?: string;
  generate?: string;
  rerank?: string;
}

/** Read `models` from qmd's YAML config without syncing collections into SQLite. */
function readConfiguredModels(configPath: string | undefined): ConfiguredModels {
  if (!configPath || !existsSync(configPath)) return {};
  try {
    const parsed = parseYaml(readFileSync(configPath, "utf8")) as {
      models?: Record<string, unknown>;
    } | null;
    const models = parsed?.models;
    if (!models || typeof models !== "object") return {};
    return {
      ...(typeof models.embed === "string" && models.embed ? { embed: models.embed } : {}),
      ...(typeof models.generate === "string" && models.generate
        ? { generate: models.generate }
        : {}),
      ...(typeof models.rerank === "string" && models.rerank ? { rerank: models.rerank } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Open the qmd store. Close it with `store.close()`. With `syncConfig`, qmd's
 * YAML config is synced into the index first, as every `qmd` command does;
 * without it the store keeps the collections the index already holds (so a
 * read never writes collections into SQLite) while still honoring the `models`
 * block in qmd's YAML config.
 */
export async function openQmd(location: QmdLocation, syncConfig: boolean): Promise<QMDStore> {
  const { createStore } = await import("@tobilu/qmd");
  if (syncConfig && location.configPath) {
    return createStore({ dbPath: location.dbPath, configPath: location.configPath });
  }
  const models = readConfiguredModels(location.configPath);
  const overrides: [string, string | undefined][] = [
    ["QMD_EMBED_MODEL", models.embed],
    ["QMD_GENERATE_MODEL", models.generate],
    ["QMD_RERANK_MODEL", models.rerank],
  ];
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of overrides) {
    if (value === undefined) continue;
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  let created: Promise<QMDStore>;
  try {
    // createStore constructs LlamaCpp synchronously before returning its promise,
    // so restoring process.env right away keeps configured models on this store
    // without leaking across concurrent callers.
    created = createStore({ dbPath: location.dbPath });
  } finally {
    for (const [key, previous] of saved) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  return created;
}

export class QmdCollectionMissing extends Error {
  override name = "QmdCollectionMissing";
}

async function requireCollection(store: QMDStore, collection: string): Promise<void> {
  const names = (await store.listCollections()).map((entry) => entry.name);
  if (!names.includes(collection)) {
    throw new QmdCollectionMissing(
      `qmd collection '${collection}' not found (collections: ${names.join(", ") || "none"})`,
    );
  }
}

/** Collection-relative paths of the active documents in `collection`, or null without it. */
export async function indexedPaths(
  store: QMDStore,
  collection: string,
): Promise<Set<string> | null> {
  try {
    await requireCollection(store, collection);
  } catch (error) {
    if (error instanceof QmdCollectionMissing) return null;
    throw error;
  }
  // The query `qmd ls` and qmd's own `getActiveDocumentPaths` use.
  const rows = store.internal.db
    .prepare("SELECT path FROM documents WHERE collection = ? AND active = 1")
    .all(collection) as { path: string }[];
  return new Set(rows.map((row) => row.path));
}

/**
 * One vector per active document of `collection`, keyed by collection-relative
 * path: the mean of the document's stored chunk vectors, scaled to length 1.
 * Returns null without the collection. Reads what `qmd embed` stored and
 * loads no model, so it is cheap; a document without vectors is left out.
 * Throws when the index has no vector table (nothing was ever embedded).
 *
 * Like `indexedPaths`, this uses qmd's internal tables (qmd 2.9.0 layout):
 * `documents`, `vector_collection_ids` (collection name to id), `vector_rows`
 * (one row per chunk and collection, with `hash`, `seq`, `collection_id`), and
 * the sqlite-vec table `vectors_by_collection`, whose rowid is
 * `vector_rows.id`. qmd converts an older `vectors_vec` index when it opens
 * the index; where that conversion cannot run (no sqlite-vec), the new table
 * is missing and this throws. `vectors_by_collection` is read one rowid at a
 * time: a join with it can hang.
 */
export async function documentVectors(
  store: QMDStore,
  collection: string,
): Promise<Map<string, Float32Array> | null> {
  try {
    await requireCollection(store, collection);
  } catch (error) {
    if (error instanceof QmdCollectionMissing) return null;
    throw error;
  }
  const { db } = store.internal;
  const chunks = db
    .prepare(
      `SELECT d.path AS path, vr.id AS id
       FROM documents d
       JOIN vector_collection_ids vc ON vc.name = d.collection
       JOIN vector_rows vr ON vr.hash = d.hash AND vr.collection_id = vc.id
       WHERE d.collection = ? AND d.active = 1
       ORDER BY d.path, vr.seq`,
    )
    .all(collection) as { path: string; id: number }[];
  const byRowid = db.prepare("SELECT embedding FROM vectors_by_collection WHERE rowid = ?");
  const sums = new Map<string, Float32Array>();
  for (const { path, id } of chunks) {
    const row = byRowid.get(id) as { embedding: Uint8Array } | null;
    if (row === null) continue;
    const { buffer, byteOffset, byteLength } = row.embedding;
    const vector = new Float32Array(buffer.slice(byteOffset, byteOffset + byteLength));
    const sum = sums.get(path);
    if (sum === undefined) sums.set(path, vector);
    else if (sum.length === vector.length)
      sums.set(
        path,
        sum.map((x, i) => x + (vector[i] ?? 0)),
      );
  }
  for (const [path, sum] of sums) {
    const length = Math.hypot(...sum);
    if (length === 0) sums.delete(path);
    else
      sums.set(
        path,
        sum.map((x) => x / length),
      );
  }
  return sums;
}

/**
 * Documents in the whole index (every collection) whose vectors are missing
 * or incomplete for the configured embedding model: what `qmd embed` would do.
 * The SDK exposes only the index-wide count.
 */
export function unembeddedCount(store: QMDStore): number {
  return store.internal.getHashesNeedingEmbedding(store.internal.llm?.embedModelName);
}

export interface SearchHit {
  path: string;
  title: string;
  score: number;
  line: number;
  snippet: string;
}

/**
 * How to search: keyword (BM25, no model), semantic (vector similarity; the
 * embedding model only), or hybrid (qmd's full pipeline: query expansion,
 * keyword and vector retrieval, and reranking; three models).
 *
 * A structured query document (`lex:`, `vec:`, `hyde:`, and optional `intent:`
 * lines) bypasses LLM query expansion and routes each line straight to BM25 or
 * vector search, then fuses with RRF and optional reranking.
 */
export type SearchMode = "keyword" | "semantic" | "hybrid";

export class StructuredQueryError extends Error {
  override name = "StructuredQueryError";
}

export interface StructuredQuery {
  queries: ExpandedQuery[];
  intent?: string;
}

const TYPED_LINE = /^(lex|vec|hyde):\s*/i;
const INTENT_LINE = /^intent:\s*/i;
const EXPAND_LINE = /^expand:\s*/i;
const SEARCH_CONTROL = controlCharacters("\n");

/**
 * Parse a qmd structured query document (`lex:`, `vec:`, `hyde:`, optional
 * `intent:` lines). Returns `null` for a plain single-line query. Throws
 * `StructuredQueryError` for malformed typed lines or plain multi-line input.
 */
export function parseStructuredQuery(query: string): StructuredQuery | null {
  const rawLines = query
    .split("\n")
    .map((line, index) => ({ trimmed: line.trim(), number: index + 1 }))
    .filter((line) => line.trimmed.length > 0);
  if (rawLines.length === 0) return null;

  const queries: ExpandedQuery[] = [];
  let intent: string | undefined;
  for (const line of rawLines) {
    if (EXPAND_LINE.test(line.trimmed)) {
      if (rawLines.length > 1) {
        throw new StructuredQueryError(
          `line ${line.number} starts with expand:, which cannot be mixed with typed lines`,
        );
      }
      if (line.trimmed.replace(EXPAND_LINE, "").trim() === "") {
        throw new StructuredQueryError("expand: query must include text");
      }
      return null;
    }
    if (INTENT_LINE.test(line.trimmed)) {
      if (intent !== undefined) {
        throw new StructuredQueryError(
          `line ${line.number}: only one intent: line is allowed per query`,
        );
      }
      const text = line.trimmed.replace(INTENT_LINE, "").trim();
      if (text === "") {
        throw new StructuredQueryError(`line ${line.number}: intent: must include text`);
      }
      intent = text;
      continue;
    }
    const match = TYPED_LINE.exec(line.trimmed);
    if (match) {
      const type = match[1]?.toLowerCase() as ExpandedQuery["type"];
      const text = line.trimmed.slice(match[0].length).trim();
      if (text === "") {
        throw new StructuredQueryError(`line ${line.number} (${type}:) must include text`);
      }
      queries.push({ type, query: text, line: line.number });
      continue;
    }
    if (rawLines.length === 1) return null;
    throw new StructuredQueryError(
      `line ${line.number} is missing a lex:/vec:/hyde:/intent: prefix`,
    );
  }
  if (intent !== undefined && queries.length === 0) {
    throw new StructuredQueryError(
      "intent: cannot appear alone; add at least one lex:, vec:, or hyde: line",
    );
  }
  return queries.length > 0 ? { queries, ...(intent !== undefined ? { intent } : {}) } : null;
}

/**
 * Validate a search query string: single-line plain text or a structured
 * `lex:`/`vec:`/`hyde:`/`intent:` query document, with no control characters
 * other than newlines inside a structured query. Returns an error message, or
 * `null` when valid.
 */
export function validateSearchQuery(query: string): string | null {
  if (query.trim() === "") return "query must not be empty";
  if (SEARCH_CONTROL.test(query)) return "query must not contain control characters";
  try {
    const structured = parseStructuredQuery(query);
    if (structured === null && query.includes("\n")) {
      return "multi-line queries must use lex:, vec:, hyde:, or intent: prefixes";
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Whether executing `query` in `mode` will load or call a local qmd model. */
export function needsModel(query: string, mode: SearchMode, rerank?: boolean): boolean {
  const structured = parseStructuredQuery(query);
  if (structured !== null) {
    return structured.queries.some((entry) => entry.type !== "lex") || rerank !== false;
  }
  return mode !== "keyword";
}

export interface SearchCallOptions {
  collection: string;
  limit: number;
  mode: SearchMode;
  rerank?: boolean;
}

/**
 * Search one collection in `mode`, or run a structured `lex:`/`vec:`/`hyde:`
 * query document directly through qmd's structured search (skipping LLM query
 * expansion). The first model-backed call in a process loads its models; on an
 * M-series Mac a semantic search then takes about 0.8 s, a hybrid one 13 to 22 s.
 */
export async function search(
  store: QMDStore,
  query: string,
  options: SearchCallOptions,
): Promise<SearchHit[]> {
  await requireCollection(store, options.collection);
  const { extractSnippet } = await import("@tobilu/qmd");
  const prefix = `qmd://${options.collection}/`;
  const relative = (file: string): string =>
    file.startsWith(prefix) ? file.slice(prefix.length) : file;
  const structured = parseStructuredQuery(query);
  const snippetQuery =
    structured !== null ? structured.queries.map((entry) => entry.query).join(" ") : query;
  const hit = (
    file: string,
    title: string,
    score: number,
    body: string,
    chunk?: number,
  ): SearchHit => {
    const { line, snippet } = extractSnippet(body, snippetQuery, 300, chunk);
    return { path: relative(file), title, score: Math.round(score * 100) / 100, line, snippet };
  };
  const scope = { collection: options.collection, limit: options.limit };
  if (structured !== null) {
    const results = await store.search({
      queries: structured.queries,
      ...(structured.intent !== undefined ? { intent: structured.intent } : {}),
      ...(options.rerank === false ? { rerank: false } : {}),
      ...scope,
    });
    return results.map((r) => hit(r.file, r.title, r.score, r.body, r.bestChunkPos));
  }
  if (options.mode === "hybrid") {
    const results = await store.search({
      query,
      ...(options.rerank === false ? { rerank: false } : {}),
      ...scope,
    });
    return results.map((r) => hit(r.file, r.title, r.score, r.body, r.bestChunkPos));
  }
  if (options.mode === "semantic") {
    const results = await store.searchVector(query, scope);
    return results.map((r) => hit(r.filepath, r.title, r.score, r.body ?? "", r.chunkPos));
  }
  const results = await store.searchLex(query, scope);
  return results.map((r) => hit(r.filepath, r.title, r.score, r.body ?? ""));
}

/** Runs one search; `search` over a store, or the warm service's answer. */
export type Searcher = (query: string, options: SearchCallOptions) => Promise<SearchHit[]>;

export function storeSearcher(store: QMDStore): Searcher {
  return (query, options) => search(store, query, options);
}

/**
 * Search the memory notes of `scope`. qmd has no path filter, so this asks
 * for more hits than `limit` and keeps the notes of the scope's folder, never
 * its index. In the `memory` collection that is all the filtering there is.
 * Any other collection (the `llmos` fallback, while the `memory` collection
 * is missing) also holds the subfolders of the memory folder, which are not
 * shared memory, so this keeps only the topic notes directly in the folder.
 */
export async function searchMemory(
  searcher: Searcher,
  scope: MemoryScope,
  query: string,
  options: { collection: string; limit: number; mode: SearchMode },
): Promise<SearchHit[]> {
  const hits = await searcher(query, {
    ...options,
    limit: Math.min(options.limit * 10, 200),
  });
  const prefix = `${scope.dir}/`.toLowerCase();
  const index = scope.index.toLowerCase();
  const topLevelOnly = options.collection !== MEMORY_COLLECTION;
  return hits
    .filter((hit) => {
      const path = hit.path.toLowerCase();
      if (!path.startsWith(prefix) || path === index) return false;
      return !topLevelOnly || !path.slice(prefix.length).includes("/");
    })
    .slice(0, options.limit);
}

/**
 * Search memory in the `memory` collection, else in `llmos` while the
 * `memory` collection is missing.
 */
export async function searchMemoryNotes(
  searcher: Searcher,
  scope: MemoryScope,
  query: string,
  options: { limit: number; mode: SearchMode },
): Promise<SearchHit[]> {
  try {
    return await searchMemory(searcher, scope, query, {
      ...options,
      collection: MEMORY_COLLECTION,
    });
  } catch (error) {
    if (!(error instanceof QmdCollectionMissing)) throw error;
    return searchMemory(searcher, scope, query, { ...options, collection: "llmos" });
  }
}

/**
 * Active documents of `collection` that have no stored vector at all. A
 * coarser count than `unembeddedCount`: a document with only some of its
 * chunks embedded counts as embedded. 0 without the collection.
 */
export function unembeddedIn(store: QMDStore, collection: string): number {
  const row = store.internal.db
    .prepare(
      `SELECT COUNT(DISTINCT d.hash) AS count FROM documents d
       WHERE d.collection = ? AND d.active = 1
         AND NOT EXISTS (SELECT 1 FROM content_vectors cv WHERE cv.hash = d.hash)`,
    )
    .get(collection) as { count: number };
  return row.count;
}

/**
 * Whether `error` is qmd's `EmbedLockBusyError`: another process is embedding
 * this index. qmd's `store.embed` takes its own exclusive lock; a caller backs
 * off or retries. Matched by name so the package stays a lazy import.
 */
export function isEmbedLockBusy(error: unknown): boolean {
  return error instanceof Error && error.name === "EmbedLockBusyError";
}

type ScanCounts = {
  indexed: number;
  updated: number;
  unchanged: number;
  removed: number;
  skipped: number;
};

export interface ReindexResult {
  update: ScanCounts;
  /**
   * The scan of the `memory` collection, which a reindex of `llmos` runs too
   * when that collection exists; `null` otherwise.
   */
  memory: ScanCounts | null;
  /** `null` when the embed step was skipped (`embed: false`). */
  embed: {
    docsProcessed: number;
    chunksEmbedded: number;
    errors: number;
    durationMs: number;
  } | null;
  /** `null` when the embed step, and with it cleanup, was skipped. */
  cleanup: {
    cacheCount: number;
    orphanedVectors: number;
    inactiveDocs: number;
    orphanedContent: number;
  } | null;
}

/**
 * Bring `collection` up to date: scan its files (`qmd update`), embed the
 * documents that need vectors (`qmd embed`), then run qmd's cleanup (`qmd
 * cleanup`: LLM cache, orphaned vectors, inactive documents, orphaned
 * content, FTS compaction, vacuum). Cleanup covers the whole index.
 *
 * With `embed: false` only the scan runs: the keyword index is current, no
 * model loads, and vectors for changed documents wait for a full reindex.
 *
 * A reindex of `llmos` also scans the `memory` collection when it exists:
 * memory search reads only that collection, and its notes change outside
 * `llmos memory` too (Claude Code's own writes, the memory sync, hand edits).
 * Embedding `llmos` covers them, since qmd keys vectors by content hash.
 */
export async function reindex(
  store: QMDStore,
  collection: string,
  options: { embed?: boolean } = {},
): Promise<ReindexResult> {
  await requireCollection(store, collection);
  const scan = async (name: string): Promise<ScanCounts> => {
    const scanned = await store.update({ collections: [name] });
    return {
      indexed: scanned.indexed,
      updated: scanned.updated,
      unchanged: scanned.unchanged,
      removed: scanned.removed,
      skipped: scanned.skipped,
    };
  };
  const update = await scan(collection);
  const names = (await store.listCollections()).map((entry) => entry.name);
  const memory =
    collection === "llmos" && names.includes(MEMORY_COLLECTION)
      ? await scan(MEMORY_COLLECTION)
      : null;
  if (options.embed === false) return { update, memory, embed: null, cleanup: null };
  const embed = await store.embed({ collection });
  const { Maintenance } = await import("@tobilu/qmd");
  const cleanup = new Maintenance(store.internal).run();
  return {
    update,
    memory,
    embed: {
      docsProcessed: embed.docsProcessed,
      chunksEmbedded: embed.chunksEmbedded,
      errors: embed.errors,
      durationMs: embed.durationMs,
    },
    cleanup,
  };
}
