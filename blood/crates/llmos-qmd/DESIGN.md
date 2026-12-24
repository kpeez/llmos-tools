# `llmos-qmd` Native Blood 0.0.19 FFI Design (KP-819 Spike 3)

This crate proves the zero-Bun gate for replacing `@tobilu/qmd` 2.9.0 directly inside native Blood 0.0.19 through C FFI to `libsqlite3`, `sqlite-vec` (`vec0`), and `libllama` (`llama.cpp` with Metal on macOS arm64).

## 1. Spike Verdict and Empirical Results

Both native FFI layers compile, pass `blood check`, `blood lint` (0 findings), and `blood test` (`--dev` and `--release`), and match `@tobilu/qmd` 2.9.0 on a scratch copy of a real 225 MiB qmd index (1,438 active documents, 30,875 embedded 768-dim chunks) using `hf_ggml-org_embeddinggemma-2-Q8_0.gguf` (read-only):

| Check | Blood `llmos-qmd` | `@tobilu/qmd` 2.9.0 (Bun 1.4.5) | Parity |
| --- | --- | --- | --- |
| `indexed_paths("llmos")` | 1,438 paths | 1,438 paths | Exact set & order match |
| `unembedded_in("llmos")` | 8 | 8 | Exact match |
| `document_vectors("llmos")` | 1,430 docs (768-dim), 4,947 ms | 1,430 docs (768-dim), 5,004 ms | Exact count, `0.00e+00` max diff on 20x8 sample |
| BM25 `search_lex` (5 queries, 24 hits) | Exact paths, titles, scores, lines, snippets | Reference | `0.00e+00` score diff, 24/24 exact snippets |
| `libllama` 768-dim embedding (3 queries) | Metal (`b13672`), norm `1115.306` | `node-llama-cpp` (`v0.9.0`), norm `1115.328` | Cosine **`1.00000000`** (>= 0.999999) on all 3 queries |
| `vectors_by_collection` top-10 KNN (3 queries) | 10/10 exact rank order, `max_score_diff <= 4.05e-06` | Reference | **30/30** exact top-10 hits |
| macOS Metal teardown (clean env, no `GGML_METAL_NO_RESIDENCY`) | Exit `0`, empty stderr | Requires re-exec in `cli/bin/llmos.ts` | No re-exec required |

### Cold Latency, Warm Latency, and Peak RSS (`/usr/bin/time -l`, Apple M1 Pro)

| Workload | Blood `llmos-qmd` | `@tobilu/qmd` (Bun) | Improvement |
| --- | --- | --- | --- |
| Cold BM25 lexical search (process wall) | `< 10 ms` (`0.00 s` real) | `60 ms` (`0.06 s` real) | **~10x faster** |
| Cold BM25 Peak RSS | **6.83 MiB** (`7,159,808` B) | 38.70 MiB (`40,583,168` B) | **5.7x lower RSS** |
| Cold semantic search (spawn -> GGUF load -> Metal embed -> KNN -> exit) | **0.55 s** real (421 ms load + 72 ms cold embed + 49 ms KNN) | 1.62 s real (2.85 s user) | **2.95x faster** |
| Warm semantic embed (in-process repeat) | **12.5–15.4 ms** | 16.6 ms | **~1.1–1.3x faster** |
| Warm `vectors_by_collection` KNN (30,875 chunks) | **49.4 ms** | 123.2 ms | **2.5x faster** |
| Cold semantic Peak RSS | **515.25 MiB** (`540,278,784` B) | 1,089.41 MiB (`1,142,325,248` B) | **2.11x lower RSS (-574 MiB)** |

> **Why `document_vectors` took ~4.95 s in both Blood and Bun:** `vectors_by_collection` is a `sqlite-vec` v0.1.9 virtual table queried one `rowid` at a time (`SELECT embedding FROM vectors_by_collection WHERE rowid = ?`) 30,875 times to avoid `vec0`'s JOIN hang. Over 95% of wall time is spent inside `vec0`'s per-rowid scan, not in Blood or JS. Blood accumulates each document's chunk vectors in place inside C (`llmos_sqlite_column_add_f32`) with zero per-chunk heap allocation. If `llmos discover` later needs sub-100 ms `document_vectors`, PR-6 can optionally read `vectors_by_collection_rowids` + `vectors_by_collection_vector_chunks00` shadow tables directly (verified against `vecLayout().shadow`) while falling back to per-rowid `vec0` queries if shadow layout ever changes.

---

## 2. Exact `qmd` 2.9.0 Schema and Algorithm Parity Map

Every detail below was audited directly against `@tobilu/qmd@2.9.0` (`dist/{db,vec-layout,store,llm,maintenance,index}.js`) and `node-llama-cpp` (`dist/evaluator/Llama{Embedding,Ranking}Context.js`, `llama/addon/AddonContext.cpp`).

### 2.1 SQLite Connection Pragmas and Schema

- **Pragmas:**
  - Read-write opens: `PRAGMA busy_timeout = 120000;`, followed by `PRAGMA journal_mode = WAL;` (retrying `SQLITE_BUSY`/`SQLITE_LOCKED` with 5–25 ms backoff up to the 120,000 ms budget and failing closed on timeout/error, matching qmd `db.js` `enableWal`), then `PRAGMA foreign_keys = ON;`.
  - Read-only opens: `SQLITE_OPEN_READONLY` plus `PRAGMA busy_timeout = 120000; PRAGMA query_only = ON;` (and `OpenMode.ReadOnlyImmutable` adds `SQLITE_OPEN_URI` with `file:<encoded>?mode=ro&immutable=1` percent-encoding `%`, `?`, and `#` for strictly read-only directories where SQLite cannot create `-shm`).
  - Extension loading: `sqlite3_enable_load_extension(db, 1)` -> `sqlite3_load_extension(db, path, "sqlite3_vec_init", &err)` -> `sqlite3_enable_load_extension(db, 0)` -> verify `SELECT vec_version()`.
- **Core tables (all read/written directly with zero schema drift from `qmd` CLI):**
  - `content(hash TEXT PRIMARY KEY, doc TEXT NOT NULL, created_at TEXT NOT NULL)` — SHA-256 content-addressed store.
  - `documents(id INTEGER PRIMARY KEY AUTOINCREMENT, collection TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL, modified_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, UNIQUE(collection, path))` with indices on `(collection, active)`, `(hash)`, and `(path, active)`.
  - `documents_fts USING fts5(filepath, title, body, tokenize='porter unicode61')` — rowid matches `documents.id`; triggers `documents_ai`, `documents_ad`, `documents_au` mirror active rows (`filepath = collection || '/' || path`).
  - `content_vectors(hash TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, pos INTEGER NOT NULL DEFAULT 0, model TEXT NOT NULL, embed_fingerprint TEXT NOT NULL DEFAULT '', total_chunks INTEGER NOT NULL DEFAULT 1, embedded_at TEXT NOT NULL, PRIMARY KEY (hash, seq))`.
  - `vector_collection_ids(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`.
  - `vector_rows(id INTEGER PRIMARY KEY, hash TEXT NOT NULL, seq INTEGER NOT NULL, collection_id INTEGER NOT NULL, UNIQUE(hash, seq, collection_id))` with index `idx_vector_rows_collection(collection_id)`.
  - `vectors_by_collection USING vec0(collection_id INTEGER PARTITION KEY, embedding float[<dim>] distance_metric=cosine)` — rowid equals `vector_rows.id`; `dim = 768` for `embeddinggemma-2`.
  - `store_collections(name TEXT PRIMARY KEY, path TEXT NOT NULL, pattern TEXT NOT NULL DEFAULT '**/*.md', ignore_patterns TEXT, include_by_default INTEGER DEFAULT 1, update_command TEXT, context TEXT)`.
  - `store_config(key TEXT PRIMARY KEY, value TEXT)` — stores `fts_cjk_normalized_version = '1'`, `config_hash`, etc.
  - `file_sync_state(collection, relative_path, mtime_ms, size, content_hash, document_id)` — fast-path incremental scanner state.
  - `llm_cache(hash TEXT PRIMARY KEY, result TEXT NOT NULL, created_at TEXT NOT NULL)` — caches query expansions and rerank results.
  - `document_metadata` / `processor_specs` — optional metadata-filter & custom-processor tables (`llmos` does not pass metadata filters today, so `LEFT JOIN document_metadata` is only needed if metadata filtering is added).

### 2.2 Lexical Search (BM25) — Implemented & Verified in Spike

1. **Query translation (`build_fts5_query` in `query.blood`):**
   - Quoted `"phrase"` -> CJK-space + split on `[^\p{L}\p{N}'_]+` + lowercase -> `"exact phrase"` (no prefix `*`).
   - Leading `-` -> FTS5 `NOT <clause>` (if no positive terms exist, returns `.None` / empty hits).
   - Compound term containing separators (`multi-agent`, `DEC-0054`, `src/lib/i18n.ts`, `@tobilu/qmd`) -> phrase `"part1 part2 ..."` (no prefix `*`).
   - Plain single-part term (keeping `'` and `_`, e.g. `apply_secrets`) -> prefix `"term"*`.
   - CJK terms -> space each Han/Hiragana/Katakana/Hangul codepoint into an exact phrase.
   - Positive terms join with ` AND `; negative terms append ` NOT <neg>`.
2. **SQL query (`search_lex` in `store.blood`):**
   - Uses `WITH fts_matches AS MATERIALIZED (SELECT rowid, bm25(documents_fts, 1.5, 4.0, 1.0) AS bm25_score FROM documents_fts WHERE documents_fts MATCH ?)` to prevent SQLite's planner from folding the collection filter into FTS5 and triggering a full scan.
   - Joins `documents` (`active = 1 AND collection = ?`) and `content`, capping `doc` at `BODY_CAP_CHARS = 262144` bytes/chars.
   - Orders by `fm.bm25_score ASC, filepath ASC LIMIT ?`.
3. **Scoring & snippets:**
   - Score: `|bm25| / (1 + |bm25|)` in `[0, 1)`, rounded to 2 decimal places (`round2`) for `SearchHit.score`.
   - Snippet (`extract_snippet` in `query.blood`): matches qmd's line scoring (`+1.0` per lowercase whitespace token), `chunkPos` windowing (`[chunkPos - 100, chunkPos + 3700]`), diff-style header `@@ -start,count @@ (before before, after after)`, and UTF-16 code-unit truncation at `maxLen = 300` (`maxLen - 3` + `"..."`).

### 2.3 Vector Search (KNN) and `document_vectors` — Implemented & Verified in Spike

1. **Two-step `vec0` KNN (`search_vec_by_embedding` in `store.blood`):**
   - **Rule:** Never JOIN `vectors_by_collection` in SQL (`sqlite-vec` hangs).
   - Resolve `collection_id` from `vector_collection_ids`.
   - Loop `k = limit * 3`, doubling up to `SQLITE_VEC_MAX_K = 4096`:
     - Step 1: `SELECT rowid, distance FROM vectors_by_collection WHERE embedding MATCH ? AND k = ? AND collection_id = ?` (query vector bound as raw little-endian `f32` BLOB, `k` and `collection_id` bound as 64-bit `INTEGER`).
     - Step 2: Pass matched rowids as one JSON array parameter to `FROM json_each(?) j JOIN vector_rows vr ... JOIN content_vectors cv ... JOIN documents d ... WHERE d.active = 1`, deduplicating by `filepath` keeping minimum `distance`.
     - Stop once `unique_docs >= limit`, `matches.len() < k`, or `k == 4096`.
   - Sort by `(distance ASC, filepath ASC)`, take `limit`, set `score = 1.0 - distance`, fetch capped body, extract snippet anchored at `cv.pos`.
2. **`document_vectors` (`store.blood`):**
   - Streams `(d.path, vr.id)` ordered by `(d.path, vr.seq)` for active docs in `collection`, looks up `vectors_by_collection WHERE rowid = ?`, accumulates Float32 chunk sums in place, divides by L2 norm (`f64` sqrt), and drops zero-norm vectors.

### 2.4 Structured Queries and RRF Fusion — RRF Implemented; Parser Straightforward for PR-6

- **Structured query parser (`cli/src/qmd.ts` `parseStructuredQuery`):** line-oriented grammar supporting `lex:`, `vec:`, `hyde:`, single `intent:`, and single-line `expand:`; rejects plain multi-line input and control characters other than `\n`. Pure Blood (~80 LOC in PR-6).
- **RRF (`rrf_fuse` in `query.blood`, implemented & tested):**
  - `score += weight / (k + rank + 1)` with `k = 60.0`.
  - Hybrid weights: original FTS & original vector lists get `2.0`; expansion lists get `1.0`. Structured search weights: list 0 gets `2.0`, remaining lists get `1.0`.
  - Top-rank bonus: `+0.05` if `min_rank == 0`, else `+0.02` if `min_rank <= 2`.

### 2.5 Chunking, Reranking, Query Expansion, `update`, `embed`, and `Maintenance` (PR-6 Scope)

| Subsystem | Exact qmd 2.9.0 Behavior | Port Plan (PR-6) |
| --- | --- | --- |
| **Markdown chunking** | `CHUNK_SIZE_TOKENS = 900`, `CHUNK_OVERLAP_TOKENS = 135` (15%), `CHUNK_WINDOW_TOKENS = 200` (char fallback: 3600 / 540 / 800). Breakpoint scores: h1=100, h2=90, h3/codeblock=80, h4=70, h5/hr=60, h6=50, blank=20, list/numlist=5, newline=1; squared distance decay `1 - 0.7*(d/W)^2`; never split inside triple-backtick fences or UTF-16 surrogate pairs. | Pure Blood in `llmos-qmd` (~180 LOC) + `llama_tokenize` token-count helper in `llmos_llama.c`. |
| **Embedding prompts & pooling** | `embeddinggemma-2-Q8_0` (`gemma-embedding2`, `n_embd=512`, **`n_embd_out=768`**, `pooling=MEAN`, `add_bos=true`, `add_eos=true`, `causal=false`): query `"task: search result \| query: <q>"`, doc `"title: <t\|none> \| text: <txt>"`. `Qwen3-Embedding`: query `"Instruct: Retrieve relevant documents for the given query\nQuery: <q>"`, doc `"<title>\n<txt>"`. Raw unnormalized `llama_get_embeddings_seq(ctx, 0)` (cosine metric normalizes). | **Implemented & verified in this spike (`1.00000000` cosine parity).** |
| **Reranking (`Qwen3-Reranker-0.6B`)** | `pooling_type = LLAMA_POOLING_TYPE_RANK` (`4`), `n_ctx = 4096` (`QMD_RERANK_CONTEXT_SIZE`), `RERANK_TEMPLATE_OVERHEAD = 512`, `RERANK_CANDIDATE_LIMIT = 40`. Uses GGUF `tokenizer.chat_template.rerank` (`<\|im_start\|>system\nJudge whether the Document meets the requirements...<Query>: {query}\n<Document>: {document}<\|im_end\|>\n<\|im_start\|>assistant\n<think>\n\n</think>\n\n`). Reads `llama_get_embeddings_seq(ctx, 0)[0]`; `qwen3` outputs normalized probability directly (other arches apply sigmoid `1/(1+exp(-x))`). Position-aware blend with RRF rank: `rank <= 3 -> 0.75`, `<= 10 -> 0.60`, else `0.40`: `w * (1/rank) + (1-w) * rerank_score`. | Add `llmos_llama_reranker_{load,score,free}` (~120 LOC C in `llmos_llama.c` using same `libllama` handle) + Blood blending (~80 LOC). |
| **Query expansion (`qmd-query-expansion-1.7B`)** | Bypassed when `!intent && topBM25 >= 0.85 && (topBM25 - secondBM25) >= 0.15`. Prompt: `"/no_think Expand this search query: <q>"`, `n_ctx = 2048`, `max_tokens = 600`, `temp = 0.7`, `top_k = 20`, `top_p = 0.8`, `repeat_last_n = 64`, `presence_penalty = 0.5`, GBNF grammar `root ::= line+; line ::= ("lex" \| "vec" \| "hyde") ": " [^\n]+ "\n"`. Cached in `llm_cache`. | Add `llmos_llama_generator_{load,expand,free}` (~160 LOC C using `llama_sampler_chain` + `llama_sampler_init_grammar` already exported by `libllama`). |
| **`update` / `embed` / `Maintenance`** | `update`: walk collection glob/ignore, compare `(mtime_ms, size)` against `file_sync_state`, SHA-256 content upsert, update `documents` & `documents_fts` (CJK-normalized), deactivate missing files, `copyVectorsToNewCollections`, `cleanupOrphanedVectors`. `embed`: take exclusive SQLite embed lock (`src/lock.ts` model!), compute `embed_fingerprint` (first 6 hex chars of SHA-256 of model+probe templates+chunk sizes), chunk & batch embed, write `content_vectors` + `vector_rows` + `vectors_by_collection`. `Maintenance.run()`: clear `llm_cache`, delete orphaned vectors/inactive docs/orphaned content, `INSERT INTO documents_fts(documents_fts) VALUES('optimize')`, `VACUUM`. | Pure Blood over `QmdDb` + `LlamaEmbedder` + `llmos_core` SHA-256/walk (~400 LOC). |

---

## 3. Blood 0.0.19 FFI Architecture and macOS Engineering Findings

### 3.1 Safety and Resource Discipline

- **Manifest (`package.blood`):** Declares explicit symbol wildcards `["llmos_sqlite_*", "llmos_llama_*"]` and compiles `csrc/llmos_sqlite.c` + `csrc/llmos_llama.c` via Clang with `-std=c11 -O2 -Wall -Wextra`.
- **Zero raw pointer unsafety in Blood (`std.Unsafe` unused):** All handles (`QmdDb`, `Stmt`, `LlamaEmbedder`) are opaque `u64` wrapped in **`linear struct`**. Blood's linearity checker statically rejects any code path (including `?` error unwinds) that fails to consume a handle via `close(move db)`, `finalize(move stmt)`, or `close(move emb)`. All string and Float32 slice transfers copy through bounded `(ptr, len)` C slice parameters, so Blood never holds raw pointers across SQLite `step()` or llama `decode()` calls.
- **Effect isolation:** Pure query/math functions (`query.blood`) carry no `needs`; database functions require `needs { SqliteRaw }`; inference functions require `needs { LlamaRaw }`. Only roots (`main`, `test`) wire `provide { SqliteRaw, LlamaRaw }`.

### 3.2 Critical macOS Findings Solved in This Spike

1. **Zero-reexec Metal teardown (`ggml-org/llama.cpp#22593`):**
   - On macOS, `libggml-metal`'s static destructor aborts at `exit()` if residency sets were enabled (`[rsets->data count] == 0`). `cli/bin/llmos.ts` had to re-exec Bun whenever a model verb ran.
   - Because `llmos_llama.c` loads `libllama.dylib` lazily via `dlopen()`, calling `setenv("GGML_METAL_NO_RESIDENCY", "1", 0)` inside `llmos_llama_init()` executes **before** `libggml-metal` is mapped into the process. Result: clean `exit 0` with zero stderr and **zero re-exec overhead**, even when `GGML_METAL_NO_RESIDENCY` is unset in the caller's environment.
   - **Thread-safety requirement for `llmos service`:** POSIX `setenv()` is not thread-safe against concurrent `getenv()` calls. In multi-threaded `llmos service serve`, call `llmos_llama_init()` (or set the Metal guards) on the main thread during startup before spawning worker threads.
2. **Mach-O `LC_BUILD_VERSION.sdk` vs `ggml-metal` bf16 MMA kernels:**
   - During testing we uncovered a subtle `ggml-metal` 1.3.0 bug on macOS 26/27: `ggml_metal_device_init` sets `has_bfloat = true` from GPU family, requesting `kernel_mul_mv_mma_bf16_f32_nt4_rt2`, while Apple's Metal runtime caps shader language compilation to the **host binary's Mach-O `LC_BUILD_VERSION.sdk`**.
   - `blood build` / `blood test --release` binaries link with Xcode's current SDK (`27.2`) and compile bf16 MMA kernels cleanly (12.5 ms warm embed). `blood test` (`--dev`) runs inside the prebuilt `blood-dev` host (`sdk 15.5`), where Metal omitted the bf16 MMA kernel and crashed with `SIGSEGV addr=0x0`.
   - `llmos_llama.c` inspects `_dyld_get_image_header(0)` (`LC_BUILD_VERSION.sdk`): if `sdk_major < 26`, it sets `GGML_METAL_BF16_DISABLE=1` before `dlopen()`, keeping `blood test --dev` green on Metal while `blood build` / release binaries retain full Metal bf16 speed (measured cosine between bf16 on vs off: `0.99999983`).
3. **Blood 0.0.19 `Ffi { Link { ... } }` path sandbox:**
   - Empirically verified: Blood rejects absolute/out-of-package paths in `lib_dirs`, `include_dirs`, `c_sources`, `c_flags` (`-I/opt/...`), and `ld_flags` (`-L/opt/...`). All paths in `package.blood` must remain inside the package directory; `-Wl,-rpath,@loader_path` (macOS) and `r"-Wl,-rpath,$ORIGIN"` (Linux) are accepted.

---

## 4. Cross-Platform Linking and GitHub Releases Packaging Strategy

### Option A (Recommended): Static SQLite + `sqlite-vec` Amalgamation, Bundled Shared `libllama` Loaded Lazily via `dlopen`

**How it builds and ships:**

1. **SQLite 3.54+ and `sqlite-vec` 0.1.9 compiled statically into `llmos`:**
   - In CI (or fetched into gitignored `blood/crates/llmos-qmd/vendor/` by a reproducible `just fetch-native` script with SHA-256 pinning):
     - Official SQLite amalgamation (`sqlite3.c`, `sqlite3.h`) compiled with `-DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_JSON1 -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_THREADSAFE=1`.
     - Official `sqlite-vec-0.1.9-amalgamation.tar.gz` (`sqlite-vec.c`, `sqlite-vec.h`) compiled with `-DSQLITE_CORE`.
   - Compile `llmos_sqlite.c` with `-DLLMOS_QMD_STATIC_LINK` (already implemented in `csrc/llmos_sqlite.c`!).
   - **Impact:** Adds ~1.6 MiB to `llmos`, **eliminates** Homebrew `sqlite`, `vec0.dylib`, `libsqlite3.so`, and `SQLITE_OMIT_LOAD_EXTENSION` problems completely on both macOS and Linux. Every `llmos` command that only touches SQLite/BM25/`document_vectors` is a **single zero-dependency binary**.

2. **`libllama` + `libggml*` bundled beside `llmos` in the GitHub Release archive, loaded via `dlopen`:**
   - Pin one `ggml-org/llama.cpp` build tag (matching vendored `csrc/include/llama.h` + `ggml*.h`, currently commit `3d8048713` / `b13672`, verified by `dlsym("llama_batch_ext_init")` ABI guard).
   - `get_exe_dir` / `get_llama_exe_dir` resolve symlinks via `realpath()` so symlinked installs (for example `/usr/local/bin/llmos -> /opt/llmos/bin/llmos`) still locate sibling shared libraries beside the real executable.
   - Release archives (downloaded from official `ggml-org/llama.cpp` release tarballs and SHA-256 verified in CI — **no 10-minute CMake build required**):
     - **`llmos-macos-arm64.tar.gz` (~3.9 MiB compressed for all 7 dylibs):**
       - `bin/llmos`
       - All 7 `@rpath` shared libraries required by `otool -L libllama.1.2.0.dylib` (versioned real files plus `.1.dylib` / `.dylib` symlinks):
         - `bin/libllama.1.2.0.dylib` (`libllama.1.dylib`, `libllama.dylib`)
         - `bin/libggml.1.3.0.dylib` (`libggml.1.dylib`)
         - `bin/libggml-base.1.3.0.dylib` (`libggml-base.1.dylib`)
         - `bin/libggml-cpu.1.3.0.dylib` (`libggml-cpu.1.dylib`)
         - `bin/libggml-blas.1.3.0.dylib` (`libggml-blas.1.dylib`)
         - `bin/libggml-metal.1.3.0.dylib` (`libggml-metal.1.dylib`)
         - `bin/libggml-rpc.1.3.0.dylib` (`libggml-rpc.1.dylib`) — hard load dependency of upstream `libllama.1.2.0.dylib` (unless rebuilt from source with `-DGGML_RPC=OFF`).
       - **macOS signing / Gatekeeper:** Sign `bin/llmos` and all 7 bundled `.dylib` files (ad-hoc `codesign --force --sign -` for CLI/Homebrew/curl installs, or Developer ID + notarization if distributed for browser downloads subject to Gatekeeper quarantine).
     - **`llmos-linux-x86_64.tar.gz` (~6 MiB compressed, CPU AVX2 default):**
       - `bin/llmos` (linked with `-ldl -lm -Wl,-rpath,$ORIGIN`)
       - Every `DT_NEEDED` shared library reported by `ldd` / `readelf -d` on `libllama.so` from `llama-<tag>-bin-ubuntu-x64.tar.gz` (`libllama.so*`, `libggml.so*`, `libggml-base.so*`, `libggml-cpu*.so*`, and `libggml-rpc.so*` if linked).
       - **Linux runtime dependencies to audit in PR-8 CI:** Verify `libgomp.so.1` availability (or build with `-DGGML_OPENMP=OFF`), confirm the `GLIBC` / `GLIBCXX` minimum symbol floor matches Blood's `glibc 2.27+` target, and test `dlopen` in a minimal container with empty `LD_LIBRARY_PATH`.
     - **Optional Linux GPU drop-ins:** `llmos-linux-x86_64-cuda.tar.gz` (from `llama-<tag>-bin-ubuntu-cuda-12.8-x64.tar.gz`) or Vulkan (`llama-<tag>-bin-ubuntu-vulkan-x64.tar.gz`). Users can also point `LLMOS_LLAMA_LIB` at any matching system `libllama.so`.

**Why Option A is strictly superior for `llmos`:**
- **Zero startup/RSS tax on hooks and non-model verbs:** `llmos check`, `llmos pre-tool-use`, `llmos health`, and `llmos search` (keyword mode) never `dlopen` `libllama` or `libggml-metal` (6.8 MiB RSS, `< 10 ms` cold).
- **No macOS re-exec:** `setenv("GGML_METAL_NO_RESIDENCY", "1", 0)` runs in-process before `dlopen`.
- **Swappable Linux accelerators:** One `llmos` ELF binary supports CPU, Vulkan, and CUDA backends simply by placing the matching `libggml-*.so` beside it.
- **Fast, deterministic CI:** Fetching pinned upstream `llama.cpp` binaries takes seconds and avoids maintaining CUDA toolkits in GitHub Actions runners.

### Option B (Alternative): 100% Static Single Binary (`libllama.a` + `libggml*.a`)

Documented here for completeness if a single-file binary is ever required. Requires building `llama.cpp` from pinned git submodule/tarball in CI into `blood/crates/llmos-qmd/native/<target>/`:

- **macOS arm64 (Metal + Accelerate):**
  ```sh
  cmake -S llama.cpp -B build-macos -G Ninja \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF \
    -DLLAMA_BUILD_COMMON=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_TOOLS=OFF \
    -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON \
    -DGGML_ACCELERATE=ON -DGGML_RPC=OFF
  cmake --build build-macos --target llama
  ```
  Blood `package.blood` `macos: Link`:
  ```blood
  macos: Link {
      lib_dirs: ["native/macos-arm64"]
      libs: ["llama", "ggml", "ggml-base", "ggml-cpu", "ggml-blas", "ggml-metal", "c++"]
      frameworks: ["Metal", "Foundation", "Accelerate", "MetalKit"]
      c_flags: ["-DLLMOS_QMD_STATIC_LINK"]
  }
  ```
- **Linux x86_64 (CPU; add `-DGGML_CUDA=ON` + `libs: [..., "ggml-cuda", "cudart", "cublas"]` for CUDA):**
  ```sh
  cmake -S llama.cpp -B build-linux -G Ninja \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF \
    -DLLAMA_BUILD_COMMON=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_TOOLS=OFF \
    -DGGML_NATIVE=OFF -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DGGML_OPENMP=OFF
  cmake --build build-linux --target llama
  ```
  Blood `package.blood` `linux: Link`:
  ```blood
  linux: Link {
      lib_dirs: ["native/linux-x86_64"]
      libs: ["llama", "ggml", "ggml-base", "ggml-cpu", "stdc++", "pthread", "m", "dl"]
      c_flags: ["-DLLMOS_QMD_STATIC_LINK"]
  }
  ```
- **Honest drawbacks of Option B:**
  1. Static `libggml-metal.a` links `Metal.framework` and C++ static destructors into **every** `llmos` invocation (including hot hooks!), re-introducing the macOS re-exec requirement for `GGML_METAL_NO_RESIDENCY=1`.
  2. Static C++ runtime (`libstdc++` / `libc++`) + GGML kernels bloat every binary by ~15–25 MiB and cannot switch between CPU/Vulkan/CUDA on Linux without separate binaries.
  3. Therefore **Option A is the recommended shipping architecture for PR-6 and PR-8**.

---

## 5. Honest List of Remaining Gaps and Build Prerequisites

1. **Linux x86_64 build not executed in this spike:** `package.blood` (`linux: Link { libs: ["dl", "m"], ld_flags: [r"-Wl,-rpath,$ORIGIN"] }`) and POSIX `dlopen` / `/proc/self/exe` code paths in `llmos_sqlite.c` and `llmos_llama.c` are written for Linux, but this spike ran on macOS arm64 only. PR-6/PR-8 CI must verify `blood build` and `blood test` on an `ubuntu-latest` x86_64 runner with `llama-<tag>-bin-ubuntu-x64.tar.gz`.
2. **`llama.cpp` C struct ABI pinning:** `struct llama_model_params` and `struct llama_context_params` are passed by value across the C ABI and change fields between `llama.cpp` releases (e.g., `v0.9.0` vs `1.2.0-dev` `b13672`). Currently `csrc/include/` vendors `3d8048713` headers and `llmos_llama.c` rejects incompatible older `libllama` binaries lacking `llama_batch_ext_init`. In PR-8, the bundled `libllama` version in GitHub Releases MUST be locked to the exact `llama.cpp` commit whose headers are vendored in `csrc/include/`.
3. **Developer workstation prerequisites (before PR-8 bundles native libs):**
   - `libsqlite3` with `sqlite3_load_extension` (Homebrew `sqlite` on macOS, system `libsqlite3.so.0` on Linux), or static SQLite + `sqlite-vec` amalgamation enabled in PR-6.
   - `vec0.dylib` / `vec0.so` (auto-discovered from `<exe_dir>`, `cli/node_modules/sqlite-vec-*`, Bun cache, or `LLMOS_SQLITE_VEC_PATH`).
   - `libllama.dylib` / `libllama.so` `>= 1.2.0-dev` (auto-discovered from `<exe_dir>`, mise `github-ggml-org-llama-cpp`, Homebrew, or `LLMOS_LLAMA_LIB`).
4. **PR-6 (`KP-823`) full `llmos-qmd` + `llmos-service` engine status (implemented):**
   - **Reranker (`llama.blood`, `csrc/llmos_llama.c`, `hybrid.blood`):** `linear struct LlamaReranker` (`Qwen3-Reranker-0.6B`, `LLAMA_POOLING_TYPE_RANK`, GGUF `tokenizer.chat_template.rerank`, `RERANK_TEMPLATE_OVERHEAD = 512`, `llm_cache`, `0.75/0.60/0.40` position-aware blending).
   - **Query expansion (`llama.blood`, `csrc/llmos_llama.c`, `structured.blood`, `hybrid.blood`):** `linear struct LlamaExpander` (`qmd-query-expansion-1.7B`, GBNF grammar + presence penalty `0.5` / `64` + `top_k=20` / `top_p=0.8` / `temp=0.7`, `llm_cache`, strong-signal BM25 bypass `>= 0.85` / gap `>= 0.15`, dud-cache invalidation).
   - **Structured queries & YAML config (`structured.blood`, `config.blood`):** `parse_structured_query`, `validate_search_query`, `validate_lex_query`, `validate_semantic_query`, `needs_model`, and `~/.config/qmd/index.yml` parsing with `models` overrides (`QMD_EMBED_MODEL`, `QMD_GENERATE_MODEL`, `QMD_RERANK_MODEL`) without mutating SQLite collections on read (`sync_config = false`).
   - **Indexing & Maintenance (`chunk.blood`, `reindex.blood`):** scored Markdown + token-aware chunking (`900` tokens / `135` overlap / `0.7` squared decay, code-fence protection), `embedding_fingerprint` (`e317f4` for `embeddinggemma-2`), `update_collection` (`file_sync_state` mtime+size fast-path, `2000 ms` racily-clean guard, SHA-256 content hashes, FTS5 sync), `embed_collection` under linear sidecar `EmbedLock` (`.qmd-embed.lock.sqlite`, `PRAGMA busy_timeout = 250`, `BEGIN EXCLUSIVE` -> `EmbedLockBusy`), and `run_maintenance` (`llm_cache`, orphaned vectors, inactive docs, orphaned content, FTS5 optimize, `VACUUM`).
   - **Native Unix-socket daemon (`blood/crates/llmos-service/`):** `service.sock` (`0700` dir, `0600` socket, `MAX_SOCKET_PATH = 100`), linear POSIX `flock` `StartLock` (`O_NOFOLLOW`, never unlinked), strict NDJSON protocol (`status`, `search`, `embed`, `MAX_LINE_BYTES = 16384`), 30-min idle shutdown deferred while embeds run, background embed retry on `EmbedLockBusy`, detached daemon spawn (`GGML_METAL_NO_RESIDENCY=1`), `LLMOS_SERVICE=off` bypass, and exhaustive `pkg/verify` formal model + mutant proofs (`file-close-removes`, `file-lock`, `close-removes`).
   - **Remaining gap:** First-run GGUF download from HuggingFace (`hf:<org>/<repo>/<file>` -> `~/.cache/qmd/models/` with ETag check and GGUF magic validation); currently cached GGUFs in `~/.cache/qmd/models/` are opened read-only and missing models return a clear error.
5. **Local-only runtime scope:** Remote HTTP embedders (`remote-openai:`) and remote `JevReranker` are not used by `llmos` and remain out of scope unless explicitly requested.
