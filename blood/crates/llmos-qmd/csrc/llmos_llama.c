// Thin C ABI bridge for libllama (llama.cpp) embedding inference used by Blood FFI.
//
// Targets pinned ggml-org/llama.cpp commit 3d8048713 (1.2.0-dev, b13672) headers
// vendored in csrc/include/ (MIT licensed).
//
// macOS Metal teardown safety (ggml-org/llama.cpp#22593):
//   In default dlopen() mode, llmos_llama_init() sets GGML_METAL_NO_RESIDENCY=1
//   BEFORE dlopen("libllama.dylib") unless QMD_METAL_KEEP_RESIDENCY=1 is set.
//   Because libggml-metal is mapped only after setenv(), residency sets are never
//   created and process exit completes cleanly (exit 0) without needing re-exec.
//
// Compile with -DLLMOS_QMD_STATIC_LINK to link static libllama.a + libggml*.a.

#define _POSIX_C_SOURCE 200809L

#include <dlfcn.h>
#include <limits.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifdef __APPLE__
#include <mach-o/dyld.h>
#include <mach-o/loader.h>
#endif

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
#include "llama.h"
#pragma GCC diagnostic pop

static char g_llama_err[512] = "";
static char g_llama_lib_path[PATH_MAX] = "";
static int g_backend_initialized = 0;
static int g_active_embedders = 0;

static void set_llama_err(const char *msg) {
    if (!msg) {
        g_llama_err[0] = '\0';
        return;
    }
    snprintf(g_llama_err, sizeof(g_llama_err), "%s", msg);
}

static int g_debug_log = -1;

static void silent_log_callback(enum ggml_log_level level, const char *text, void *user_data) {
    (void)level;
    (void)user_data;
    if (g_debug_log < 0) {
        const char *env = getenv("LLMOS_LLAMA_DEBUG");
        g_debug_log = (env && env[0] != '\0' && strcmp(env, "0") != 0) ? 1 : 0;
    }
    if (g_debug_log && text) {
        fputs(text, stderr);
    }
}

static int get_llama_exe_dir(char *out, size_t out_sz) {
    char buf[PATH_MAX];
    char resolved[PATH_MAX];
#ifdef __APPLE__
    uint32_t sz = (uint32_t)sizeof(buf);
    if (_NSGetExecutablePath(buf, &sz) != 0) return -1;
#else
    ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);
    if (n <= 0) return -1;
    buf[n] = '\0';
#endif
    const char *src = realpath(buf, resolved) ? resolved : buf;
    snprintf(out, out_sz, "%s", src);
    char *slash = strrchr(out, '/');
    if (!slash) return -1;
    *slash = '\0';
    return 0;
}

#ifndef LLMOS_QMD_STATIC_LINK
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
typedef struct {
    void *handle;
    __typeof__(llama_log_set) *log_set;
    __typeof__(llama_backend_init) *backend_init;
    __typeof__(llama_backend_free) *backend_free;
    __typeof__(llama_model_default_params) *model_default_params;
    __typeof__(llama_model_load_from_file) *model_load_from_file;
    __typeof__(llama_model_free) *model_free;
    __typeof__(llama_model_get_vocab) *model_get_vocab;
    __typeof__(llama_model_n_embd_out) *model_n_embd_out;
    __typeof__(llama_model_has_encoder) *model_has_encoder;
    __typeof__(llama_model_has_decoder) *model_has_decoder;
    __typeof__(llama_context_default_params) *context_default_params;
    __typeof__(llama_init_from_model) *init_from_model;
    __typeof__(llama_free) *free_ctx;
    __typeof__(llama_pooling_type) *pooling_type;
    __typeof__(llama_get_memory) *get_memory;
    __typeof__(llama_memory_clear) *memory_clear;
    __typeof__(llama_tokenize) *tokenize;
    __typeof__(llama_vocab_eos) *vocab_eos;
    __typeof__(llama_vocab_get_add_eos) *vocab_get_add_eos;
    __typeof__(llama_batch_init) *batch_init;
    __typeof__(llama_batch_free) *batch_free;
    __typeof__(llama_decode) *decode;
    __typeof__(llama_encode) *encode;
    __typeof__(llama_get_embeddings_seq) *get_embeddings_seq;
    __typeof__(llama_get_embeddings_ith) *get_embeddings_ith;
} llama_api;
#pragma GCC diagnostic pop

static llama_api g_llama = {0};

static int try_open_llama_lib(const char *path) {
    if (!path || path[0] == '\0') return -1;
    void *h = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (!h) return -1;

    // Guard against incompatible older llama.cpp struct ABI (pre-1.2.0-dev).
    if (!dlsym(h, "llama_batch_ext_init")) {
        dlclose(h);
        set_llama_err("libllama ABI mismatch: expected llama.cpp >= 1.2.0-dev (missing llama_batch_ext_init)");
        return -1;
    }

    #pragma GCC diagnostic push
    #pragma GCC diagnostic ignored "-Wdeprecated-declarations"
    #define LOAD_FN(field, sym) \
        g_llama.field = (__typeof__(g_llama.field))dlsym(h, sym); \
        if (!g_llama.field) { dlclose(h); memset(&g_llama, 0, sizeof(g_llama)); return -1; }

    g_llama.handle = h;
    LOAD_FN(log_set, "llama_log_set");
    LOAD_FN(backend_init, "llama_backend_init");
    LOAD_FN(backend_free, "llama_backend_free");
    LOAD_FN(model_default_params, "llama_model_default_params");
    LOAD_FN(model_load_from_file, "llama_model_load_from_file");
    LOAD_FN(model_free, "llama_model_free");
    LOAD_FN(model_get_vocab, "llama_model_get_vocab");
    LOAD_FN(model_n_embd_out, "llama_model_n_embd_out");
    LOAD_FN(model_has_encoder, "llama_model_has_encoder");
    LOAD_FN(model_has_decoder, "llama_model_has_decoder");
    LOAD_FN(context_default_params, "llama_context_default_params");
    LOAD_FN(init_from_model, "llama_init_from_model");
    LOAD_FN(free_ctx, "llama_free");
    LOAD_FN(pooling_type, "llama_pooling_type");
    LOAD_FN(get_memory, "llama_get_memory");
    LOAD_FN(memory_clear, "llama_memory_clear");
    LOAD_FN(tokenize, "llama_tokenize");
    LOAD_FN(vocab_eos, "llama_vocab_eos");
    LOAD_FN(vocab_get_add_eos, "llama_vocab_get_add_eos");
    LOAD_FN(batch_init, "llama_batch_init");
    LOAD_FN(batch_free, "llama_batch_free");
    LOAD_FN(decode, "llama_decode");
    LOAD_FN(encode, "llama_encode");
    LOAD_FN(get_embeddings_seq, "llama_get_embeddings_seq");
    LOAD_FN(get_embeddings_ith, "llama_get_embeddings_ith");

    #undef LOAD_FN
    #pragma GCC diagnostic pop

    snprintf(g_llama_lib_path, sizeof(g_llama_lib_path), "%s", path);
    return 0;
}
#endif

#ifdef __APPLE__
// Returns the Mach-O LC_BUILD_VERSION sdk major version of the host executable (0 if unavailable).
static uint32_t host_executable_sdk_major(void) {
    const struct mach_header_64 *hdr = (const struct mach_header_64 *)_dyld_get_image_header(0);
    if (!hdr || hdr->magic != MH_MAGIC_64) return 0;
    const uint8_t *cmd_ptr = (const uint8_t *)(hdr + 1);
    for (uint32_t i = 0; i < hdr->ncmds; i++) {
        const struct load_command *lc = (const struct load_command *)cmd_ptr;
        if (lc->cmd == LC_BUILD_VERSION) {
            const struct build_version_command *bvc = (const struct build_version_command *)cmd_ptr;
            return (bvc->sdk >> 16) & 0xFFFFu;
        }
        cmd_ptr += lc->cmdsize;
    }
    return 0;
}
#endif

static void ensure_metal_teardown_guard(void) {
#ifdef __APPLE__
    const char *keep = getenv("QMD_METAL_KEEP_RESIDENCY");
    if (!keep || strcmp(keep, "1") != 0) {
        // Set before libggml-metal loads so residency sets are never created.
        setenv("GGML_METAL_NO_RESIDENCY", "1", 0);
    }
    // ggml-metal 1.3.0 enables bf16 MMA kernels based on GPU family, but Apple's
    // Metal compiler caps the shader language version to the host binary's Mach-O
    // LC_BUILD_VERSION SDK (e.g. blood-dev's SDK 15.5). When the host SDK is < 26,
    // disable Metal bf16 before dlopen so mul_mv_mma uses f16/f32 kernels cleanly
    // while binaries built against SDK 26+ keep full bf16 MMA acceleration.
    uint32_t sdk_major = host_executable_sdk_major();
    if (sdk_major > 0 && sdk_major < 26) {
        setenv("GGML_METAL_BF16_DISABLE", "1", 0);
    }
#endif
}

static bool is_cpu_forced(void) {
    const char *fc = getenv("QMD_FORCE_CPU");
    if (fc && fc[0] != '\0' && strcmp(fc, "0") != 0 && strcmp(fc, "false") != 0 && strcmp(fc, "off") != 0) {
        return true;
    }
    const char *gpu = getenv("QMD_LLAMA_GPU");
    if (gpu && (strcmp(gpu, "0") == 0 || strcmp(gpu, "false") == 0 || strcmp(gpu, "off") == 0 || strcmp(gpu, "none") == 0)) {
        return true;
    }
    return false;
}

int32_t llmos_llama_init(const char *explicit_lib) {
    ensure_metal_teardown_guard();

#ifdef LLMOS_QMD_STATIC_LINK
    (void)explicit_lib;
    if (!g_backend_initialized) {
        llama_log_set(silent_log_callback, NULL);
        llama_backend_init();
        g_backend_initialized = 1;
        snprintf(g_llama_lib_path, sizeof(g_llama_lib_path), "static");
    }
    set_llama_err("");
    return 0;
#else
    if (g_llama.handle != NULL) {
        if (!g_backend_initialized) {
            g_llama.log_set(silent_log_callback, NULL);
            g_llama.backend_init();
            g_backend_initialized = 1;
        }
        return 0;
    }

    if (explicit_lib && explicit_lib[0] != '\0') {
        if (try_open_llama_lib(explicit_lib) != 0) {
            if (g_llama_err[0] == '\0') set_llama_err("failed to load explicit libllama path");
            return -1;
        }
        goto init_backend;
    }

    const char *env_lib = getenv("LLMOS_LLAMA_LIB");
    if (env_lib && env_lib[0] != '\0') {
        if (try_open_llama_lib(env_lib) != 0) {
            if (g_llama_err[0] == '\0') set_llama_err("LLMOS_LLAMA_LIB failed to load");
            return -1;
        }
        goto init_backend;
    }

    char exe_dir[PATH_MAX];
    char cand[PATH_MAX];
    if (get_llama_exe_dir(exe_dir, sizeof(exe_dir)) == 0) {
#ifdef __APPLE__
        snprintf(cand, sizeof(cand), "%s/libllama.dylib", exe_dir);
#else
        snprintf(cand, sizeof(cand), "%s/libllama.so", exe_dir);
#endif
        if (try_open_llama_lib(cand) == 0) goto init_backend;
    }

    const char *home = getenv("HOME");
    if (home && home[0] != '\0') {
#ifdef __APPLE__
        snprintf(cand, sizeof(cand), "%s/.local/share/mise/installs/github-ggml-org-llama-cpp/latest/libllama.dylib", home);
#else
        snprintf(cand, sizeof(cand), "%s/.local/share/mise/installs/github-ggml-org-llama-cpp/latest/libllama.so", home);
#endif
        if (try_open_llama_lib(cand) == 0) goto init_backend;
    }

#ifdef __APPLE__
    const char *sys_cands[] = {
        "/opt/homebrew/opt/llama.cpp/lib/libllama.dylib",
        "/opt/homebrew/lib/libllama.dylib",
        "/usr/local/opt/llama.cpp/lib/libllama.dylib",
        "/usr/local/lib/libllama.dylib",
        "libllama.dylib",
        NULL
    };
#else
    const char *sys_cands[] = {
        "/usr/local/lib/libllama.so",
        "/usr/lib/libllama.so",
        "libllama.so",
        NULL
    };
#endif
    for (size_t i = 0; sys_cands[i] != NULL; i++) {
        if (try_open_llama_lib(sys_cands[i]) == 0) goto init_backend;
    }

    if (g_llama_err[0] == '\0') {
        set_llama_err("could not locate libllama (set LLMOS_LLAMA_LIB or install llama.cpp)");
    }
    return -1;

init_backend:
    g_llama.log_set(silent_log_callback, NULL);
    g_llama.backend_init();
    g_backend_initialized = 1;
    set_llama_err("");
    return 0;
#endif
}

const char *llmos_llama_last_error(void) {
    return g_llama_err;
}

const char *llmos_llama_lib_path(void) {
    return g_llama_lib_path;
}

typedef struct {
    struct llama_model *model;
    struct llama_context *ctx;
    const struct llama_vocab *vocab;
    int32_t n_embd_out;
    uint32_t n_ctx;
    enum llama_pooling_type pooling;
    bool has_encoder;
    bool has_decoder;
} llmos_embedder;

static int validate_gguf_magic(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) {
        set_llama_err("cannot open GGUF model file");
        return -1;
    }
    unsigned char magic[4] = {0, 0, 0, 0};
    size_t got = fread(magic, 1, 4, f);
    fclose(f);
    if (got < 4 || memcmp(magic, "GGUF", 4) != 0) {
        set_llama_err("file is not a valid GGUF model (bad magic header)");
        return -1;
    }
    return 0;
}

int32_t llmos_llama_embedder_load(const char *model_path, uint32_t n_ctx, int32_t n_gpu_layers, uint64_t *out_handle) {
    if (!out_handle) return -1;
    *out_handle = 0;

    if (llmos_llama_init("") != 0) return -1;
    if (!model_path || model_path[0] == '\0') {
        set_llama_err("empty GGUF model path");
        return -1;
    }
    if (validate_gguf_magic(model_path) != 0) return -1;

    uint32_t ctx_size = n_ctx > 0 ? n_ctx : 2048;
    int32_t gpu_layers = is_cpu_forced() ? 0 : (n_gpu_layers < 0 ? 999 : n_gpu_layers);

#ifdef LLMOS_QMD_STATIC_LINK
    struct llama_model_params mparams = llama_model_default_params();
    mparams.n_gpu_layers = gpu_layers;
    struct llama_model *model = llama_model_load_from_file(model_path, mparams);
#else
    struct llama_model_params mparams = g_llama.model_default_params();
    mparams.n_gpu_layers = gpu_layers;
    struct llama_model *model = g_llama.model_load_from_file(model_path, mparams);
#endif
    if (!model) {
        set_llama_err("llama_model_load_from_file failed");
        return -1;
    }

#ifdef LLMOS_QMD_STATIC_LINK
    struct llama_context_params cparams = llama_context_default_params();
#else
    struct llama_context_params cparams = g_llama.context_default_params();
#endif
    cparams.n_ctx = ctx_size;
    cparams.n_batch = ctx_size;
    cparams.n_ubatch = ctx_size;
    cparams.n_seq_max = 1;
    cparams.embeddings = true;
    cparams.no_perf = true;

#ifdef LLMOS_QMD_STATIC_LINK
    struct llama_context *ctx = llama_init_from_model(model, cparams);
#else
    struct llama_context *ctx = g_llama.init_from_model(model, cparams);
#endif
    if (!ctx) {
#ifdef LLMOS_QMD_STATIC_LINK
        llama_model_free(model);
#else
        g_llama.model_free(model);
#endif
        set_llama_err("llama_init_from_model failed");
        return -1;
    }

    llmos_embedder *emb = (llmos_embedder *)calloc(1, sizeof(llmos_embedder));
    if (!emb) {
#ifdef LLMOS_QMD_STATIC_LINK
        llama_free(ctx);
        llama_model_free(model);
#else
        g_llama.free_ctx(ctx);
        g_llama.model_free(model);
#endif
        set_llama_err("out of memory allocating llmos_embedder");
        return -1;
    }

    emb->model = model;
    emb->ctx = ctx;
#ifdef LLMOS_QMD_STATIC_LINK
    emb->vocab = llama_model_get_vocab(model);
    emb->n_embd_out = llama_model_n_embd_out(model);
    emb->pooling = llama_pooling_type(ctx);
    emb->has_encoder = llama_model_has_encoder(model);
    emb->has_decoder = llama_model_has_decoder(model);
#else
    emb->vocab = g_llama.model_get_vocab(model);
    emb->n_embd_out = g_llama.model_n_embd_out(model);
    emb->pooling = g_llama.pooling_type(ctx);
    emb->has_encoder = g_llama.model_has_encoder(model);
    emb->has_decoder = g_llama.model_has_decoder(model);
#endif
    emb->n_ctx = ctx_size;

    g_active_embedders++;
    *out_handle = (uint64_t)(uintptr_t)emb;
    set_llama_err("");
    return 0;
}

int32_t llmos_llama_embedder_dims(uint64_t handle) {
    if (handle == 0) return -1;
    llmos_embedder *emb = (llmos_embedder *)(uintptr_t)handle;
    return emb->n_embd_out;
}

int32_t llmos_llama_embedder_pooling(uint64_t handle) {
    if (handle == 0) return -1;
    llmos_embedder *emb = (llmos_embedder *)(uintptr_t)handle;
    return (int32_t)emb->pooling;
}

int32_t llmos_llama_embedder_embed(uint64_t handle, const uint8_t *text, size_t text_len, float *out_vec, size_t out_len) {
    if (handle == 0 || !out_vec) {
        set_llama_err("invalid handle or output buffer");
        return -1;
    }
    llmos_embedder *emb = (llmos_embedder *)(uintptr_t)handle;
    if (emb->n_embd_out <= 0 || out_len < (size_t)emb->n_embd_out) {
        set_llama_err("output buffer smaller than model n_embd_out");
        return -1;
    }
    if (text_len > (size_t)INT32_MAX) {
        set_llama_err("input text exceeds 2 GiB");
        return -1;
    }

    // Tokenize (first pass with n_ctx capacity; if negative, allocate exact needed size then truncate).
    int32_t cap = (int32_t)emb->n_ctx;
    llama_token *tokens = (llama_token *)malloc((size_t)cap * sizeof(llama_token));
    if (!tokens) {
        set_llama_err("out of memory allocating token buffer");
        return -1;
    }

    const char *src = (text_len == 0) ? "" : (const char *)text;
#ifdef LLMOS_QMD_STATIC_LINK
    int32_t n_tok = llama_tokenize(emb->vocab, src, (int32_t)text_len, tokens, cap, true, false);
#else
    int32_t n_tok = g_llama.tokenize(emb->vocab, src, (int32_t)text_len, tokens, cap, true, false);
#endif
    if (n_tok < 0) {
        int32_t needed = -n_tok;
        llama_token *bigger = (llama_token *)realloc(tokens, (size_t)needed * sizeof(llama_token));
        if (!bigger) {
            free(tokens);
            set_llama_err("out of memory growing token buffer");
            return -1;
        }
        tokens = bigger;
#ifdef LLMOS_QMD_STATIC_LINK
        n_tok = llama_tokenize(emb->vocab, src, (int32_t)text_len, tokens, needed, true, false);
#else
        n_tok = g_llama.tokenize(emb->vocab, src, (int32_t)text_len, tokens, needed, true, false);
#endif
        if (n_tok < 0) {
            free(tokens);
            set_llama_err("llama_tokenize failed");
            return -1;
        }
        // Truncate safely to n_ctx, preserving EOS if the vocab appends EOS.
        if (n_tok > cap) {
            n_tok = cap;
#ifdef LLMOS_QMD_STATIC_LINK
            if (llama_vocab_get_add_eos(emb->vocab) && n_tok >= 2) {
                tokens[n_tok - 1] = llama_vocab_eos(emb->vocab);
            }
#else
            if (g_llama.vocab_get_add_eos(emb->vocab) && n_tok >= 2) {
                tokens[n_tok - 1] = g_llama.vocab_eos(emb->vocab);
            }
#endif
        }
    }

    if (n_tok == 0) {
        free(tokens);
        set_llama_err("empty token sequence");
        return -1;
    }

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
#ifdef LLMOS_QMD_STATIC_LINK
    struct llama_batch batch = llama_batch_init(n_tok, 0, 1);
#else
    struct llama_batch batch = g_llama.batch_init(n_tok, 0, 1);
#endif
#pragma GCC diagnostic pop

    batch.n_tokens = n_tok;
    for (int32_t i = 0; i < n_tok; i++) {
        batch.token[i] = tokens[i];
        batch.pos[i] = i;
        batch.n_seq_id[i] = 1;
        batch.seq_id[i][0] = 0;
        batch.logits[i] = 1;
    }
    free(tokens);

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
#ifdef LLMOS_QMD_STATIC_LINK
    llama_memory_clear(llama_get_memory(emb->ctx), true);
    int32_t rc = (emb->has_encoder && !emb->has_decoder)
        ? llama_encode(emb->ctx, batch)
        : llama_decode(emb->ctx, batch);
#else
    g_llama.memory_clear(g_llama.get_memory(emb->ctx), true);
    int32_t rc = (emb->has_encoder && !emb->has_decoder)
        ? g_llama.encode(emb->ctx, batch)
        : g_llama.decode(emb->ctx, batch);
#endif
#pragma GCC diagnostic pop

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wdeprecated-declarations"
#ifdef LLMOS_QMD_STATIC_LINK
    llama_batch_free(batch);
#else
    g_llama.batch_free(batch);
#endif
#pragma GCC diagnostic pop

    if (rc != 0) {
        set_llama_err("llama_decode/encode failed");
        return -1;
    }

    const float *vec = NULL;
    if (emb->pooling != LLAMA_POOLING_TYPE_NONE) {
#ifdef LLMOS_QMD_STATIC_LINK
        vec = llama_get_embeddings_seq(emb->ctx, 0);
#else
        vec = g_llama.get_embeddings_seq(emb->ctx, 0);
#endif
    }
    if (vec == NULL) {
#ifdef LLMOS_QMD_STATIC_LINK
        vec = llama_get_embeddings_ith(emb->ctx, -1);
#else
        vec = g_llama.get_embeddings_ith(emb->ctx, -1);
#endif
    }
    if (vec == NULL) {
        set_llama_err("llama_get_embeddings returned NULL");
        return -1;
    }

    memcpy(out_vec, vec, (size_t)emb->n_embd_out * sizeof(float));
    set_llama_err("");
    return emb->n_embd_out;
}

void llmos_llama_embedder_free(uint64_t handle) {
    if (handle == 0) return;
    llmos_embedder *emb = (llmos_embedder *)(uintptr_t)handle;
    // Free in strict dependency order: context first, then model.
#ifdef LLMOS_QMD_STATIC_LINK
    if (emb->ctx) llama_free(emb->ctx);
    if (emb->model) llama_model_free(emb->model);
#else
    if (emb->ctx) g_llama.free_ctx(emb->ctx);
    if (emb->model) g_llama.model_free(emb->model);
#endif
    free(emb);
    if (g_active_embedders > 0) g_active_embedders--;
}

void llmos_llama_shutdown(void) {
    if (g_active_embedders > 0 || !g_backend_initialized) return;
#ifdef LLMOS_QMD_STATIC_LINK
    llama_backend_free();
#else
    if (g_llama.backend_free) g_llama.backend_free();
#endif
    g_backend_initialized = 0;
}
