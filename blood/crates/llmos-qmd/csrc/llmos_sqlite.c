// Thin C ABI bridge for libsqlite3 + sqlite-vec (vec0) used by Blood FFI.
//
// Default mode loads libsqlite3 dynamically via dlopen() so macOS uses a
// full-featured SQLite (with sqlite3_load_extension enabled, unlike Apple's
// /usr/lib/libsqlite3.dylib) and `blood check`/`blood test` need no host-specific
// link paths in package.blood.
//
// Compile with -DLLMOS_QMD_STATIC_LINK to link static libsqlite3.a +
// libsqlite_vec0.a directly for zero-dependency release binaries.

// POSIX.1-2008 + XSI (declares realpath() under glibc -std=c11).
#ifndef _XOPEN_SOURCE
#define _XOPEN_SOURCE 700
#endif
#ifdef __APPLE__
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE 1
#endif
#endif

#include <dirent.h>
#include <dlfcn.h>
#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

#ifdef LLMOS_QMD_STATIC_LINK
#include <sqlite3.h>
extern int sqlite3_vec_init(sqlite3 *db, char **pzErrMsg, const sqlite3_api_routines *pApi);
#else
typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;
typedef void (*sqlite3_destructor_type)(void *);

#define SQLITE_OK           0
#define SQLITE_BUSY         5
#define SQLITE_LOCKED       6
#define SQLITE_ROW          100
#define SQLITE_DONE         101
#define SQLITE_NULL         5
#define SQLITE_OPEN_READONLY   0x00000001
#define SQLITE_OPEN_READWRITE  0x00000002
#define SQLITE_OPEN_CREATE     0x00000004
#define SQLITE_OPEN_URI        0x00000040
#define SQLITE_TRANSIENT       ((sqlite3_destructor_type)-1)

typedef const char *(*fn_libversion)(void);
typedef int (*fn_open_v2)(const char *, sqlite3 **, int, const char *);
typedef int (*fn_close_v2)(sqlite3 *);
typedef const char *(*fn_errmsg)(sqlite3 *);
typedef void (*fn_free)(void *);
typedef int (*fn_enable_load_extension)(sqlite3 *, int);
typedef int (*fn_load_extension)(sqlite3 *, const char *, const char *, char **);
typedef int (*fn_exec)(sqlite3 *, const char *, int (*)(void *, int, char **, char **), void *, char **);
typedef int (*fn_prepare_v2)(sqlite3 *, const char *, int, sqlite3_stmt **, const char **);
typedef int (*fn_finalize)(sqlite3_stmt *);
typedef int (*fn_reset)(sqlite3_stmt *);
typedef int (*fn_clear_bindings)(sqlite3_stmt *);
typedef int (*fn_bind_int64)(sqlite3_stmt *, int, int64_t);
typedef int (*fn_bind_double)(sqlite3_stmt *, int, double);
typedef int (*fn_bind_text)(sqlite3_stmt *, int, const char *, int, sqlite3_destructor_type);
typedef int (*fn_bind_blob)(sqlite3_stmt *, int, const void *, int, sqlite3_destructor_type);
typedef int (*fn_bind_null)(sqlite3_stmt *, int);
typedef int (*fn_step)(sqlite3_stmt *);
typedef int (*fn_column_type)(sqlite3_stmt *, int);
typedef int64_t (*fn_column_int64)(sqlite3_stmt *, int);
typedef double (*fn_column_double)(sqlite3_stmt *, int);
typedef int (*fn_column_bytes)(sqlite3_stmt *, int);
typedef const unsigned char *(*fn_column_text)(sqlite3_stmt *, int);
typedef const void *(*fn_column_blob)(sqlite3_stmt *, int);
typedef int (*fn_changes)(sqlite3 *);
typedef int64_t (*fn_last_insert_rowid)(sqlite3 *);

typedef struct {
    void *handle;
    char lib_path[PATH_MAX];
    fn_libversion libversion;
    fn_open_v2 open_v2;
    fn_close_v2 close_v2;
    fn_errmsg errmsg;
    fn_free free_mem;
    fn_enable_load_extension enable_load_extension;
    fn_load_extension load_extension;
    fn_exec exec;
    fn_prepare_v2 prepare_v2;
    fn_finalize finalize;
    fn_reset reset;
    fn_clear_bindings clear_bindings;
    fn_bind_int64 bind_int64;
    fn_bind_double bind_double;
    fn_bind_text bind_text;
    fn_bind_blob bind_blob;
    fn_bind_null bind_null;
    fn_step step;
    fn_column_type column_type;
    fn_column_int64 column_int64;
    fn_column_double column_double;
    fn_column_bytes column_bytes;
    fn_column_text column_text;
    fn_column_blob column_blob;
    fn_changes changes;
    fn_last_insert_rowid last_insert_rowid;
} sqlite_api;

static sqlite_api g_sql = {0};
#endif

static char g_last_err[512] = "";
static char g_vec_path[PATH_MAX] = "";

static void set_err(const char *msg) {
    if (!msg) {
        g_last_err[0] = '\0';
        return;
    }
    snprintf(g_last_err, sizeof(g_last_err), "%s", msg);
}

static int get_exe_dir(char *out, size_t out_sz) {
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
static int try_open_sqlite_lib(const char *path) {
    if (!path || path[0] == '\0') return -1;
    void *h = dlopen(path, RTLD_NOW | RTLD_LOCAL);
    if (!h) return -1;

    // Require extension loading support so sqlite-vec can always load.
    fn_enable_load_extension p_en = (fn_enable_load_extension)dlsym(h, "sqlite3_enable_load_extension");
    fn_load_extension p_ld = (fn_load_extension)dlsym(h, "sqlite3_load_extension");
    if (!p_en || !p_ld) {
        dlclose(h);
        return -1;
    }

    #define LOAD_SYM(field, sym) \
        g_sql.field = (__typeof__(g_sql.field))dlsym(h, sym); \
        if (!g_sql.field) { dlclose(h); memset(&g_sql, 0, sizeof(g_sql)); return -1; }

    g_sql.handle = h;
    snprintf(g_sql.lib_path, sizeof(g_sql.lib_path), "%s", path);
    g_sql.enable_load_extension = p_en;
    g_sql.load_extension = p_ld;

    LOAD_SYM(libversion, "sqlite3_libversion");
    LOAD_SYM(open_v2, "sqlite3_open_v2");
    LOAD_SYM(close_v2, "sqlite3_close_v2");
    LOAD_SYM(errmsg, "sqlite3_errmsg");
    LOAD_SYM(free_mem, "sqlite3_free");
    LOAD_SYM(exec, "sqlite3_exec");
    LOAD_SYM(prepare_v2, "sqlite3_prepare_v2");
    LOAD_SYM(finalize, "sqlite3_finalize");
    LOAD_SYM(reset, "sqlite3_reset");
    LOAD_SYM(clear_bindings, "sqlite3_clear_bindings");
    LOAD_SYM(bind_int64, "sqlite3_bind_int64");
    LOAD_SYM(bind_double, "sqlite3_bind_double");
    LOAD_SYM(bind_text, "sqlite3_bind_text");
    LOAD_SYM(bind_blob, "sqlite3_bind_blob");
    LOAD_SYM(bind_null, "sqlite3_bind_null");
    LOAD_SYM(step, "sqlite3_step");
    LOAD_SYM(column_type, "sqlite3_column_type");
    LOAD_SYM(column_int64, "sqlite3_column_int64");
    LOAD_SYM(column_double, "sqlite3_column_double");
    LOAD_SYM(column_bytes, "sqlite3_column_bytes");
    LOAD_SYM(column_text, "sqlite3_column_text");
    LOAD_SYM(column_blob, "sqlite3_column_blob");
    LOAD_SYM(changes, "sqlite3_changes");
    LOAD_SYM(last_insert_rowid, "sqlite3_last_insert_rowid");

    #undef LOAD_SYM
    return 0;
}
#endif

int32_t llmos_sqlite_init(void) {
#ifdef LLMOS_QMD_STATIC_LINK
    set_err("");
    return 0;
#else
    if (g_sql.handle != NULL) return 0;

    const char *env_lib = getenv("LLMOS_SQLITE_LIB");
    if (env_lib && env_lib[0] != '\0') {
        if (try_open_sqlite_lib(env_lib) == 0) {
            set_err("");
            return 0;
        }
        set_err("LLMOS_SQLITE_LIB failed to load or lacks sqlite3_load_extension");
        return -1;
    }

    char exe_dir[PATH_MAX];
    char candidate[PATH_MAX];
    if (get_exe_dir(exe_dir, sizeof(exe_dir)) == 0) {
#ifdef __APPLE__
        snprintf(candidate, sizeof(candidate), "%s/libsqlite3.dylib", exe_dir);
#else
        snprintf(candidate, sizeof(candidate), "%s/libsqlite3.so.0", exe_dir);
#endif
        if (try_open_sqlite_lib(candidate) == 0) {
            set_err("");
            return 0;
        }
    }

#ifdef __APPLE__
    const char *candidates[] = {
        "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
        "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
        "libsqlite3.dylib",
        NULL
    };
#else
    const char *candidates[] = {
        "libsqlite3.so.0",
        "libsqlite3.so",
        "/usr/lib/x86_64-linux-gnu/libsqlite3.so.0",
        "/usr/lib/aarch64-linux-gnu/libsqlite3.so.0",
        "/usr/lib64/libsqlite3.so.0",
        NULL
    };
#endif

    for (size_t i = 0; candidates[i] != NULL; i++) {
        if (try_open_sqlite_lib(candidates[i]) == 0) {
            set_err("");
            return 0;
        }
    }

    set_err("could not find libsqlite3 with sqlite3_load_extension enabled (set LLMOS_SQLITE_LIB or install Homebrew sqlite)");
    return -1;
#endif
}

const char *llmos_sqlite_last_error(void) {
    return g_last_err;
}

const char *llmos_sqlite_lib_path(void) {
#ifdef LLMOS_QMD_STATIC_LINK
    return "static";
#else
    return g_sql.lib_path;
#endif
}

const char *llmos_sqlite_vec_path(void) {
    return g_vec_path;
}

const char *llmos_sqlite_libversion(void) {
    if (llmos_sqlite_init() != 0) return "";
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_libversion();
#else
    return g_sql.libversion();
#endif
}

static int file_readable(const char *p) {
    return p && p[0] != '\0' && access(p, R_OK) == 0;
}

static int find_vec_extension(const char *explicit_path, char *out, size_t out_sz) {
    if (file_readable(explicit_path)) {
        snprintf(out, out_sz, "%s", explicit_path);
        return 0;
    }

    const char *env_vec = getenv("LLMOS_SQLITE_VEC_PATH");
    if (file_readable(env_vec)) {
        snprintf(out, out_sz, "%s", env_vec);
        return 0;
    }

#ifdef __APPLE__
    const char *ext = "dylib";
#if defined(__aarch64__)
    const char *plat = "darwin-arm64";
#else
    const char *plat = "darwin-x64";
#endif
#else
    const char *ext = "so";
#if defined(__aarch64__)
    const char *plat = "linux-arm64";
#else
    const char *plat = "linux-x64";
#endif
#endif

    char exe_dir[PATH_MAX];
    char cand[PATH_MAX];
    if (get_exe_dir(exe_dir, sizeof(exe_dir)) == 0) {
        snprintf(cand, sizeof(cand), "%s/vec0.%s", exe_dir, ext);
        if (file_readable(cand)) {
            snprintf(out, out_sz, "%s", cand);
            return 0;
        }
    }

    // Walk upward from cwd looking for cli/node_modules/sqlite-vec-<plat>/vec0.<ext>.
    char cwd[PATH_MAX];
    if (getcwd(cwd, sizeof(cwd)) != NULL) {
        char cur[PATH_MAX];
        snprintf(cur, sizeof(cur), "%s", cwd);
        for (int depth = 0; depth < 8; depth++) {
            snprintf(cand, sizeof(cand), "%s/cli/node_modules/sqlite-vec-%s/vec0.%s", cur, plat, ext);
            if (file_readable(cand)) {
                snprintf(out, out_sz, "%s", cand);
                return 0;
            }
            char *slash = strrchr(cur, '/');
            if (!slash || slash == cur) break;
            *slash = '\0';
        }
    }

    // Search Bun's global install cache under $HOME/.cache/.bun/install/cache/sqlite-vec-<plat>@*.
    const char *home = getenv("HOME");
    if (home && home[0] != '\0') {
        char cache_dir[PATH_MAX];
        char prefix[128];
        snprintf(cache_dir, sizeof(cache_dir), "%s/.cache/.bun/install/cache", home);
        snprintf(prefix, sizeof(prefix), "sqlite-vec-%s@", plat);
        size_t prefix_len = strlen(prefix);
        DIR *d = opendir(cache_dir);
        if (d) {
            struct dirent *ent;
            while ((ent = readdir(d)) != NULL) {
                if (strncmp(ent->d_name, prefix, prefix_len) == 0) {
                    snprintf(cand, sizeof(cand), "%s/%s/vec0.%s", cache_dir, ent->d_name, ext);
                    if (file_readable(cand)) {
                        closedir(d);
                        snprintf(out, out_sz, "%s", cand);
                        return 0;
                    }
                }
            }
            closedir(d);
        }
    }

#ifdef __APPLE__
    const char *sys_cands[] = {
        "/opt/homebrew/lib/vec0.dylib",
        "/usr/local/lib/vec0.dylib",
        NULL
    };
#else
    const char *sys_cands[] = {
        "/usr/local/lib/vec0.so",
        "/usr/lib/vec0.so",
        NULL
    };
#endif
    for (size_t i = 0; sys_cands[i] != NULL; i++) {
        if (file_readable(sys_cands[i])) {
            snprintf(out, out_sz, "%s", sys_cands[i]);
            return 0;
        }
    }

    return -1;
}

// open_mode: 0 = read-only, 1 = read-only immutable URI, 2 = read-write + create
int32_t llmos_sqlite_open(const char *path, int32_t open_mode, uint64_t *out_db) {
    if (!out_db) return -1;
    *out_db = 0;
    if (llmos_sqlite_init() != 0) return -1;

    int flags = SQLITE_OPEN_READONLY;
    const char *open_target = path;
    char uri_buf[PATH_MAX + 64];

    if (open_mode == 1) {
        flags = SQLITE_OPEN_READONLY | SQLITE_OPEN_URI;
        // Percent-encode '%', '?', and '#' per SQLite URI rules so paths with those characters open safely.
        size_t pos = 0;
        const char *pfx = "file:";
        const char *sfx = "?mode=ro&immutable=1";
        size_t cap = sizeof(uri_buf);
        size_t sfx_len = strlen(sfx);
        memcpy(uri_buf, pfx, 5);
        pos = 5;
        for (const char *p = path; *p != '\0'; p++) {
            if (*p == '%' || *p == '?' || *p == '#') {
                if (pos + 3 + sfx_len >= cap) {
                    set_err("database path too long for SQLite URI");
                    return -1;
                }
                uri_buf[pos++] = '%';
                if (*p == '%') {
                    uri_buf[pos++] = '2';
                    uri_buf[pos++] = '5';
                } else if (*p == '?') {
                    uri_buf[pos++] = '3';
                    uri_buf[pos++] = 'F';
                } else {
                    uri_buf[pos++] = '2';
                    uri_buf[pos++] = '3';
                }
            } else {
                if (pos + 1 + sfx_len >= cap) {
                    set_err("database path too long for SQLite URI");
                    return -1;
                }
                uri_buf[pos++] = *p;
            }
        }
        memcpy(uri_buf + pos, sfx, sfx_len + 1);
        open_target = uri_buf;
    } else if (open_mode == 2 || open_mode == 3) {
        flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    }

    sqlite3 *db = NULL;
#ifdef LLMOS_QMD_STATIC_LINK
    int rc = sqlite3_open_v2(open_target, &db, flags, NULL);
#else
    int rc = g_sql.open_v2(open_target, &db, flags, NULL);
#endif
    if (rc != SQLITE_OK || db == NULL) {
        if (db) {
#ifdef LLMOS_QMD_STATIC_LINK
            set_err(sqlite3_errmsg(db));
            sqlite3_close_v2(db);
#else
            set_err(g_sql.errmsg(db));
            g_sql.close_v2(db);
#endif
        } else {
            set_err("sqlite3_open_v2 failed");
        }
        return rc != SQLITE_OK ? rc : -1;
    }

    // Match qmd's busy_timeout (120_000 ms for index opens; 250 ms fail-fast for lock sidecars).
    const char *busy_sql = (open_mode == 3) ? "PRAGMA busy_timeout = 250;" : "PRAGMA busy_timeout = 120000;";
    long wal_budget_ms = (open_mode == 3) ? 250L : 120000L;
    char *errmsg = NULL;
    int prag_rc = SQLITE_OK;
#ifdef LLMOS_QMD_STATIC_LINK
    prag_rc = sqlite3_exec(db, busy_sql, NULL, NULL, &errmsg);
    if (errmsg) { sqlite3_free(errmsg); errmsg = NULL; }
#else
    prag_rc = g_sql.exec(db, busy_sql, NULL, NULL, &errmsg);
    if (errmsg) { g_sql.free_mem(errmsg); errmsg = NULL; }
#endif
    (void)prag_rc;

    if (open_mode == 2 || open_mode == 3) {
        struct timespec ts_start, ts_now;
        clock_gettime(CLOCK_MONOTONIC, &ts_start);
        int wal_rc = SQLITE_OK;
        for (int attempt = 0; ; attempt++) {
#ifdef LLMOS_QMD_STATIC_LINK
            wal_rc = sqlite3_exec(db, "PRAGMA journal_mode = WAL;", NULL, NULL, &errmsg);
#else
            wal_rc = g_sql.exec(db, "PRAGMA journal_mode = WAL;", NULL, NULL, &errmsg);
#endif
            if (wal_rc == SQLITE_OK) {
                if (errmsg) {
#ifdef LLMOS_QMD_STATIC_LINK
                    sqlite3_free(errmsg);
#else
                    g_sql.free_mem(errmsg);
#endif
                    errmsg = NULL;
                }
                break;
            }
            int base_rc = wal_rc & 0xFF;
            clock_gettime(CLOCK_MONOTONIC, &ts_now);
            long elapsed_ms = (ts_now.tv_sec - ts_start.tv_sec) * 1000L +
                              (ts_now.tv_nsec - ts_start.tv_nsec) / 1000000L;
            if ((base_rc != SQLITE_BUSY && base_rc != SQLITE_LOCKED) || elapsed_ms >= wal_budget_ms) {
                set_err(errmsg ? errmsg : "PRAGMA journal_mode = WAL failed");
                if (errmsg) {
#ifdef LLMOS_QMD_STATIC_LINK
                    sqlite3_free(errmsg);
#else
                    g_sql.free_mem(errmsg);
#endif
                }
#ifdef LLMOS_QMD_STATIC_LINK
                sqlite3_close_v2(db);
#else
                g_sql.close_v2(db);
#endif
                return wal_rc;
            }
            if (errmsg) {
#ifdef LLMOS_QMD_STATIC_LINK
                sqlite3_free(errmsg);
#else
                g_sql.free_mem(errmsg);
#endif
                errmsg = NULL;
            }
            int sleep_ms = 5 + attempt;
            if (sleep_ms > 25) sleep_ms = 25;
            struct timespec nap = { 0, (long)sleep_ms * 1000000L };
            nanosleep(&nap, NULL);
        }
#ifdef LLMOS_QMD_STATIC_LINK
        int fk_rc = sqlite3_exec(db, "PRAGMA foreign_keys = ON;", NULL, NULL, &errmsg);
        if (fk_rc != SQLITE_OK) {
            set_err(errmsg ? errmsg : sqlite3_errmsg(db));
            if (errmsg) sqlite3_free(errmsg);
            sqlite3_close_v2(db);
            return fk_rc;
        }
        if (errmsg) { sqlite3_free(errmsg); errmsg = NULL; }
#else
        int fk_rc = g_sql.exec(db, "PRAGMA foreign_keys = ON;", NULL, NULL, &errmsg);
        if (fk_rc != SQLITE_OK) {
            set_err(errmsg ? errmsg : g_sql.errmsg(db));
            if (errmsg) g_sql.free_mem(errmsg);
            g_sql.close_v2(db);
            return fk_rc;
        }
        if (errmsg) { g_sql.free_mem(errmsg); errmsg = NULL; }
#endif
    }

    *out_db = (uint64_t)(uintptr_t)db;
    set_err("");
    return SQLITE_OK;
}

int32_t llmos_sqlite_close(uint64_t db_handle) {
    if (db_handle == 0) return SQLITE_OK;
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_close_v2(db);
#else
    return g_sql.close_v2(db);
#endif
}

const char *llmos_sqlite_errmsg(uint64_t db_handle) {
    if (db_handle == 0) return g_last_err;
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    const char *m = sqlite3_errmsg(db);
#else
    const char *m = g_sql.errmsg(db);
#endif
    return m ? m : "";
}

int32_t llmos_sqlite_load_vec(uint64_t db_handle, const char *explicit_path) {
    if (db_handle == 0) {
        set_err("null sqlite db handle");
        return -1;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_handle;

#ifdef LLMOS_QMD_STATIC_LINK
    (void)explicit_path;
    char *errmsg = NULL;
    int rc = sqlite3_vec_init(db, &errmsg, NULL);
    if (rc != SQLITE_OK) {
        set_err(errmsg ? errmsg : sqlite3_errmsg(db));
        if (errmsg) sqlite3_free(errmsg);
        return rc;
    }
    snprintf(g_vec_path, sizeof(g_vec_path), "static");
    set_err("");
    return SQLITE_OK;
#else
    char path[PATH_MAX];
    if (find_vec_extension(explicit_path, path, sizeof(path)) != 0) {
        set_err("could not locate sqlite-vec extension vec0 (set LLMOS_SQLITE_VEC_PATH)");
        return -1;
    }

    int rc = g_sql.enable_load_extension(db, 1);
    if (rc != SQLITE_OK) {
        set_err(g_sql.errmsg(db));
        return rc;
    }

    char *errmsg = NULL;
    rc = g_sql.load_extension(db, path, "sqlite3_vec_init", &errmsg);
    // Disable extension loading again once vec0 is registered.
    g_sql.enable_load_extension(db, 0);

    if (rc != SQLITE_OK) {
        set_err(errmsg ? errmsg : g_sql.errmsg(db));
        if (errmsg) g_sql.free_mem(errmsg);
        return rc;
    }
    snprintf(g_vec_path, sizeof(g_vec_path), "%s", path);
    set_err("");
    return SQLITE_OK;
#endif
}

int32_t llmos_sqlite_exec(uint64_t db_handle, const char *sql) {
    if (db_handle == 0) return -1;
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_handle;
    char *errmsg = NULL;
#ifdef LLMOS_QMD_STATIC_LINK
    int rc = sqlite3_exec(db, sql, NULL, NULL, &errmsg);
    if (rc != SQLITE_OK) {
        set_err(errmsg ? errmsg : sqlite3_errmsg(db));
    } else {
        set_err("");
    }
    if (errmsg) sqlite3_free(errmsg);
#else
    int rc = g_sql.exec(db, sql, NULL, NULL, &errmsg);
    if (rc != SQLITE_OK) {
        set_err(errmsg ? errmsg : g_sql.errmsg(db));
    } else {
        set_err("");
    }
    if (errmsg) g_sql.free_mem(errmsg);
#endif
    return rc;
}

int32_t llmos_sqlite_prepare(uint64_t db_handle, const uint8_t *sql, size_t sql_len, uint64_t *out_stmt) {
    if (!out_stmt || db_handle == 0) return -1;
    *out_stmt = 0;
    if (sql_len > (size_t)INT32_MAX) {
        set_err("SQL statement exceeds 2 GiB");
        return -1;
    }
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_handle;
    sqlite3_stmt *stmt = NULL;
#ifdef LLMOS_QMD_STATIC_LINK
    int rc = sqlite3_prepare_v2(db, (const char *)sql, (int)sql_len, &stmt, NULL);
    if (rc != SQLITE_OK) {
        set_err(sqlite3_errmsg(db));
        return rc;
    }
#else
    int rc = g_sql.prepare_v2(db, (const char *)sql, (int)sql_len, &stmt, NULL);
    if (rc != SQLITE_OK) {
        set_err(g_sql.errmsg(db));
        return rc;
    }
#endif
    *out_stmt = (uint64_t)(uintptr_t)stmt;
    set_err("");
    return SQLITE_OK;
}

int32_t llmos_sqlite_finalize(uint64_t stmt_handle) {
    if (stmt_handle == 0) return SQLITE_OK;
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_finalize(stmt);
#else
    return g_sql.finalize(stmt);
#endif
}

int32_t llmos_sqlite_reset(uint64_t stmt_handle) {
    if (stmt_handle == 0) return -1;
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_reset(stmt);
#else
    return g_sql.reset(stmt);
#endif
}

int32_t llmos_sqlite_clear_bindings(uint64_t stmt_handle) {
    if (stmt_handle == 0) return -1;
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_clear_bindings(stmt);
#else
    return g_sql.clear_bindings(stmt);
#endif
}

int32_t llmos_sqlite_bind_int64(uint64_t stmt_handle, int32_t idx, int64_t val) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_bind_int64(stmt, idx, val);
#else
    return g_sql.bind_int64(stmt, idx, val);
#endif
}

int32_t llmos_sqlite_bind_double(uint64_t stmt_handle, int32_t idx, double val) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_bind_double(stmt, idx, val);
#else
    return g_sql.bind_double(stmt, idx, val);
#endif
}

int32_t llmos_sqlite_bind_text(uint64_t stmt_handle, int32_t idx, const uint8_t *data, size_t len) {
    if (len > (size_t)INT32_MAX) return -1;
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
    const char *ptr = (len == 0) ? "" : (const char *)data;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_bind_text(stmt, idx, ptr, (int)len, SQLITE_TRANSIENT);
#else
    return g_sql.bind_text(stmt, idx, ptr, (int)len, SQLITE_TRANSIENT);
#endif
}

int32_t llmos_sqlite_bind_blob(uint64_t stmt_handle, int32_t idx, const uint8_t *data, size_t len) {
    if (len > (size_t)INT32_MAX) return -1;
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
    const void *ptr = (len == 0) ? "" : (const void *)data;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_bind_blob(stmt, idx, ptr, (int)len, SQLITE_TRANSIENT);
#else
    return g_sql.bind_blob(stmt, idx, ptr, (int)len, SQLITE_TRANSIENT);
#endif
}

int32_t llmos_sqlite_bind_f32_blob(uint64_t stmt_handle, int32_t idx, const float *data, size_t count) {
    if (count > (size_t)INT32_MAX / sizeof(float)) return -1;
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
    const void *ptr = (count == 0) ? "" : (const void *)data;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_bind_blob(stmt, idx, ptr, (int)(count * sizeof(float)), SQLITE_TRANSIENT);
#else
    return g_sql.bind_blob(stmt, idx, ptr, (int)(count * sizeof(float)), SQLITE_TRANSIENT);
#endif
}

int32_t llmos_sqlite_bind_null(uint64_t stmt_handle, int32_t idx) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_bind_null(stmt, idx);
#else
    return g_sql.bind_null(stmt, idx);
#endif
}

int32_t llmos_sqlite_step(uint64_t stmt_handle) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_step(stmt);
#else
    return g_sql.step(stmt);
#endif
}

int32_t llmos_sqlite_column_type(uint64_t stmt_handle, int32_t col) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_column_type(stmt, col);
#else
    return g_sql.column_type(stmt, col);
#endif
}

int64_t llmos_sqlite_column_int64(uint64_t stmt_handle, int32_t col) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_column_int64(stmt, col);
#else
    return g_sql.column_int64(stmt, col);
#endif
}

double llmos_sqlite_column_double(uint64_t stmt_handle, int32_t col) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_column_double(stmt, col);
#else
    return g_sql.column_double(stmt, col);
#endif
}

int32_t llmos_sqlite_column_bytes(uint64_t stmt_handle, int32_t col) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_column_bytes(stmt, col);
#else
    return g_sql.column_bytes(stmt, col);
#endif
}

int32_t llmos_sqlite_column_copy_text(uint64_t stmt_handle, int32_t col, uint8_t *dst, size_t dst_len) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    const unsigned char *src = sqlite3_column_text(stmt, col);
    int n = sqlite3_column_bytes(stmt, col);
#else
    const unsigned char *src = g_sql.column_text(stmt, col);
    int n = g_sql.column_bytes(stmt, col);
#endif
    if (!src || n <= 0) return 0;
    size_t to_copy = (size_t)n < dst_len ? (size_t)n : dst_len;
    if (to_copy > 0 && dst != NULL) {
        memcpy(dst, src, to_copy);
    }
    return (int32_t)to_copy;
}

int32_t llmos_sqlite_column_copy_f32(uint64_t stmt_handle, int32_t col, float *dst, size_t dst_count) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    const void *src = sqlite3_column_blob(stmt, col);
    int nbytes = sqlite3_column_bytes(stmt, col);
#else
    const void *src = g_sql.column_blob(stmt, col);
    int nbytes = g_sql.column_bytes(stmt, col);
#endif
    if (!src || nbytes <= 0 || (nbytes % (int)sizeof(float)) != 0) return 0;
    size_t count = (size_t)nbytes / sizeof(float);
    size_t to_copy = count < dst_count ? count : dst_count;
    if (to_copy > 0 && dst != NULL) {
        memcpy(dst, src, to_copy * sizeof(float));
    }
    return (int32_t)to_copy;
}

int32_t llmos_sqlite_column_add_f32(uint64_t stmt_handle, int32_t col, float *acc, size_t acc_count) {
    sqlite3_stmt *stmt = (sqlite3_stmt *)(uintptr_t)stmt_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    const void *src = sqlite3_column_blob(stmt, col);
    int nbytes = sqlite3_column_bytes(stmt, col);
#else
    const void *src = g_sql.column_blob(stmt, col);
    int nbytes = g_sql.column_bytes(stmt, col);
#endif
    if (!src || nbytes <= 0 || (nbytes % (int)sizeof(float)) != 0) return 0;
    size_t count = (size_t)nbytes / sizeof(float);
    if (count != acc_count || acc == NULL) return -1;
    // memcpy per element avoids unaligned-float UB on any SQLite BLOB alignment.
    const uint8_t *bytes = (const uint8_t *)src;
    for (size_t i = 0; i < count; i++) {
        float v;
        memcpy(&v, bytes + i * sizeof(float), sizeof(float));
        acc[i] += v;
    }
    return (int32_t)count;
}

int32_t llmos_sqlite_changes(uint64_t db_handle) {
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_changes(db);
#else
    return g_sql.changes(db);
#endif
}

int64_t llmos_sqlite_last_insert_rowid(uint64_t db_handle) {
    sqlite3 *db = (sqlite3 *)(uintptr_t)db_handle;
#ifdef LLMOS_QMD_STATIC_LINK
    return sqlite3_last_insert_rowid(db);
#else
    return g_sql.last_insert_rowid(db);
#endif
}
