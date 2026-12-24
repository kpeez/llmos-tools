// Thin POSIX C shim for llmos-service: permissions (chmod/umask), multi-fd poll,
// signal-safe shutdown flags, SIGPIPE suppression, executable path, and detached daemon spawn.

// POSIX.1-2008 + XSI (declares realpath() under glibc -std=c11).
#ifndef _XOPEN_SOURCE
#define _XOPEN_SOURCE 700
#endif
#ifdef __APPLE__
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE 1
#endif
#endif

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

static volatile sig_atomic_t g_stop_flag = 0;

static void handle_stop_signal(int sig) {
    (void)sig;
    g_stop_flag = 1;
}

void llmos_svc_install_signals(void) {
    g_stop_flag = 0;
    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handle_stop_signal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
}

int32_t llmos_svc_stop_requested(void) {
    return g_stop_flag != 0 ? 1 : 0;
}

void llmos_svc_request_stop(void) {
    g_stop_flag = 1;
}

void llmos_svc_clear_stop(void) {
    g_stop_flag = 0;
}

int32_t llmos_svc_chmod(const char *path, uint32_t mode) {
    if (!path || path[0] == '\0') return -1;
    return chmod(path, (mode_t)mode) == 0 ? 0 : errno;
}

uint32_t llmos_svc_umask(uint32_t mask) {
    return (uint32_t)umask((mode_t)mask);
}

int32_t llmos_svc_exe_path(uint8_t *out, size_t cap) {
    if (!out || cap == 0) return -1;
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
    size_t len = strlen(src);
    if (len > cap) len = cap;
    memcpy(out, src, len);
    return (int32_t)len;
}

int32_t llmos_svc_poll_multi(
    const int32_t *fds,
    size_t fds_len,
    const int16_t *events,
    size_t events_len,
    int16_t *revents,
    size_t revents_len,
    int32_t timeout_ms
) {
    size_t n = fds_len;
    if (events_len < n) n = events_len;
    if (revents_len < n) n = revents_len;
    if (n == 0) {
        if (timeout_ms > 0) {
            struct pollfd dummy;
            (void)dummy;
            return (int32_t)poll(NULL, 0, timeout_ms);
        }
        return 0;
    }
    struct pollfd stack_pfds[64];
    struct pollfd *pfds = stack_pfds;
    if (n > 64) {
        pfds = (struct pollfd *)malloc(n * sizeof(struct pollfd));
        if (!pfds) return -1;
    }
    for (size_t i = 0; i < n; i++) {
        pfds[i].fd = fds[i];
        pfds[i].events = events[i];
        pfds[i].revents = 0;
    }
    int rc = poll(pfds, (nfds_t)n, timeout_ms);
    if (rc < 0) {
        int saved = errno;
        if (pfds != stack_pfds) free(pfds);
        if (saved == EINTR) return 0;
        return -saved;
    }
    for (size_t i = 0; i < n; i++) {
        revents[i] = pfds[i].revents;
    }
    if (pfds != stack_pfds) free(pfds);
    return (int32_t)rc;
}

static void apply_env_pairs(const uint8_t *env_buf, size_t env_len) {
    // Format: NUL-separated "KEY=VALUE" entries.
    size_t pos = 0;
    while (pos < env_len) {
        const char *entry = (const char *)(env_buf + pos);
        size_t slen = strnlen(entry, env_len - pos);
        if (slen == 0) {
            pos++;
            continue;
        }
        const char *eq = memchr(entry, '=', slen);
        if (eq && eq > entry) {
            size_t klen = (size_t)(eq - entry);
            size_t vlen = slen - klen - 1;
            char *k = (char *)malloc(klen + 1);
            char *v = (char *)malloc(vlen + 1);
            if (k && v) {
                memcpy(k, entry, klen);
                k[klen] = '\0';
                memcpy(v, eq + 1, vlen);
                v[vlen] = '\0';
                setenv(k, v, 1);
            }
            free(k);
            free(v);
        }
        pos += slen + 1;
    }
}

static char **split_nul_argv(const char *exe, const uint8_t *args_buf, size_t args_len) {
    // Count entries
    size_t count = 1;
    size_t pos = 0;
    while (pos < args_len) {
        const char *s = (const char *)(args_buf + pos);
        size_t slen = strnlen(s, args_len - pos);
        if (slen > 0) count++;
        pos += slen + 1;
    }
    char **argv = (char **)calloc(count + 1, sizeof(char *));
    if (!argv) return NULL;
    argv[0] = strdup(exe);
    size_t idx = 1;
    pos = 0;
    while (pos < args_len && idx < count) {
        const char *s = (const char *)(args_buf + pos);
        size_t slen = strnlen(s, args_len - pos);
        if (slen > 0) {
            char *copy = (char *)malloc(slen + 1);
            if (copy) {
                memcpy(copy, s, slen);
                copy[slen] = '\0';
                argv[idx++] = copy;
            }
        }
        pos += slen + 1;
    }
    argv[idx] = NULL;
    return argv;
}

// Spawns `exe` detached (double-fork + setsid + /dev/null stdio + GGML_METAL_NO_RESIDENCY=1).
// Returns 0 on successful launch, negative errno on fork failure.
int32_t llmos_svc_spawn_detached(
    const char *exe,
    const uint8_t *args_buf,
    size_t args_len,
    const uint8_t *env_buf,
    size_t env_len
) {
    if (!exe || exe[0] == '\0') return -EINVAL;
    pid_t p1 = fork();
    if (p1 < 0) return -errno;
    if (p1 > 0) {
        int status = 0;
        (void)waitpid(p1, &status, 0);
        return 0;
    }
    if (setsid() < 0) _exit(127);
    pid_t p2 = fork();
    if (p2 < 0) _exit(127);
    if (p2 > 0) _exit(0);

    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
        dup2(devnull, STDIN_FILENO);
        dup2(devnull, STDOUT_FILENO);
        dup2(devnull, STDERR_FILENO);
        if (devnull > STDERR_FILENO) close(devnull);
    }
    apply_env_pairs(env_buf, env_len);
    setenv("GGML_METAL_NO_RESIDENCY", "1", 1);

    char **argv = split_nul_argv(exe, args_buf, args_len);
    if (!argv) _exit(127);
    execv(exe, argv);
    _exit(127);
}

// Spawns a tracked child process (redirecting stdio to /dev/null) and returns child PID (>0) or -errno.
int32_t llmos_svc_spawn_child(
    const char *exe,
    const uint8_t *args_buf,
    size_t args_len,
    const uint8_t *env_buf,
    size_t env_len
) {
    if (!exe || exe[0] == '\0') return -EINVAL;
    pid_t pid = fork();
    if (pid < 0) return -errno;
    if (pid > 0) return (int32_t)pid;

    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
        dup2(devnull, STDIN_FILENO);
        dup2(devnull, STDOUT_FILENO);
        dup2(devnull, STDERR_FILENO);
        if (devnull > STDERR_FILENO) close(devnull);
    }
    apply_env_pairs(env_buf, env_len);
    setenv("GGML_METAL_NO_RESIDENCY", "1", 1);

    char **argv = split_nul_argv(exe, args_buf, args_len);
    if (!argv) _exit(127);
    execv(exe, argv);
    _exit(127);
}

int32_t llmos_svc_kill(int32_t pid, int32_t sig) {
    if (pid <= 0) return -EINVAL;
    return kill((pid_t)pid, sig) == 0 ? 0 : -errno;
}

// Non-blocking waitpid. Returns:
//   0  -> still running
//   1  -> exited normally (*out_code = exit status)
//   2  -> terminated by signal (*out_code = signal number)
//  -1  -> error (e.g. ECHILD)
int32_t llmos_svc_poll_child(int32_t pid, int32_t *out_code) {
    if (out_code) *out_code = 0;
    if (pid <= 0) return -1;
    int status = 0;
    pid_t r = waitpid((pid_t)pid, &status, WNOHANG);
    if (r == 0) return 0;
    if (r < 0) return -1;
    if (WIFEXITED(status)) {
        if (out_code) *out_code = WEXITSTATUS(status);
        return 1;
    }
    if (WIFSIGNALED(status)) {
        if (out_code) *out_code = WTERMSIG(status);
        return 2;
    }
    return 1;
}

int32_t llmos_svc_wait_child(int32_t pid, int32_t *out_code) {
    if (out_code) *out_code = 0;
    if (pid <= 0) return -1;
    int status = 0;
    pid_t r = waitpid((pid_t)pid, &status, 0);
    if (r < 0) return -1;
    if (WIFEXITED(status)) {
        if (out_code) *out_code = WEXITSTATUS(status);
        return 1;
    }
    if (WIFSIGNALED(status)) {
        if (out_code) *out_code = WTERMSIG(status);
        return 2;
    }
    return 1;
}
