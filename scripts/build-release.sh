#!/usr/bin/env bash
# Build a reproducible native llmOS release tarball and SHA256SUMS.txt.
#
# Usage:
#   scripts/build-release.sh [OPTIONS]
#
# Options:
#   --out DIR             Output directory (default: artifacts/release)
#   --version VER         Release version (default: .claude-plugin/plugin.json)
#   --host HOST           Target host label: macos-arm64 | linux-x86_64 | linux-arm64
#   --entry SYM           Blood build entry symbol (default: llmos_cli.main)
#   --llama-dir DIR       Directory containing libllama / libggml shared libraries
#   --vec-lib FILE        Optional path to sqlite-vec vec0.dylib / vec0.so to bundle
#   --no-sign             Skip ad-hoc codesign on macOS
#   --verify              Extract archive to a temp dir and smoke-test via symlink
#   --verify-only FILE    Verify an existing archive (skips build)
#   -h, --help            Print this help
#
# Matches Option A in blood/crates/llmos-qmd/DESIGN.md:
#   bin/llmos + bundled shared libllama/libggml* libraries (@loader_path on macOS, realpath()+dlopen() on Linux).

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out_dir="$repo_root/artifacts/release"
version=""
host=""
entry="llmos_cli.main"
llama_dir="${LLMOS_LLAMA_DIR:-}"
vec_lib="${LLMOS_SQLITE_VEC_PATH:-}"
do_sign=1
do_verify=0
verify_only=""

usage() {
  sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
  printf 'build-release: %s\n' "$*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out) out_dir="${2:-}"; shift 2 ;;
    --version) version="${2:-}"; shift 2 ;;
    --host) host="${2:-}"; shift 2 ;;
    --entry) entry="${2:-}"; shift 2 ;;
    --llama-dir) llama_dir="${2:-}"; shift 2 ;;
    --vec-lib) vec_lib="${2:-}"; shift 2 ;;
    --no-sign) do_sign=0; shift ;;
    --verify) do_verify=1; shift ;;
    --verify-only) verify_only="${2:-}"; do_verify=1; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

detect_host() {
  local plat
  plat="$(uname -sm)"
  case "$plat" in
    "Darwin arm64") printf '%s\n' "macos-arm64" ;;
    "Linux x86_64") printf '%s\n' "linux-x86_64" ;;
    "Linux aarch64") printf '%s\n' "linux-arm64" ;;
    *) die "unsupported host platform: $plat" ;;
  esac
}

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    die "neither sha256sum nor shasum is available"
  fi
}

check_blood_version() {
  command -v blood >/dev/null 2>&1 || die "blood compiler is not on PATH"
  local pinned actual
  pinned="$(tr -d '[:space:]' < "$repo_root/blood/.blood-version")"
  actual="$(blood --version | awk '{print $2}')"
  if [ "$actual" != "$pinned" ]; then
    die "blood $actual does not match pinned $pinned in blood/.blood-version"
  fi
}

find_llama_dir() {
  if [ -n "$llama_dir" ]; then
    [ -d "$llama_dir" ] || die "--llama-dir does not exist: $llama_dir"
    printf '%s\n' "$llama_dir"
    return 0
  fi
  local candidate
  # Prefer mise llama.cpp installs (matches DESIGN.md), then Homebrew / system.
  for candidate in \
    "${HOME:-}"/.local/share/mise/installs/github-ggml-org-llama-cpp/* \
    /opt/homebrew/opt/llama.cpp/lib \
    /opt/homebrew/lib \
    /usr/local/lib
  do
    if [ -f "$candidate/libllama.dylib" ] || [ -f "$candidate/libllama.so" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  die "could not locate libllama shared libraries; pass --llama-dir DIR or set LLMOS_LLAMA_DIR"
}

find_vec_lib() {
  if [ -n "$vec_lib" ]; then
    [ -f "$vec_lib" ] || die "--vec-lib does not exist: $vec_lib"
    printf '%s\n' "$vec_lib"
    return 0
  fi
  local ext plat candidate
  case "$host" in
    macos-arm64) ext="dylib"; plat="darwin-arm64" ;;
    linux-x86_64) ext="so"; plat="linux-x64" ;;
    linux-arm64) ext="so"; plat="linux-arm64" ;;
    *) return 0 ;;
  esac
  for candidate in \
    "$repo_root/cli/node_modules/sqlite-vec-${plat}/vec0.${ext}" \
    "${HOME:-}/.cache/.bun/install/cache/sqlite-vec-${plat}"@*/"vec0.${ext}" \
    "/opt/homebrew/lib/vec0.${ext}" \
    "/usr/local/lib/vec0.${ext}" \
    "/usr/lib/vec0.${ext}"
  do
    if [ -f "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 0
}

resolve_real_in_dir() {
  local dir="$1"
  local name="$2"
  local p="$dir/$name"
  [ -e "$p" ] || return 1
  local target
  if [ -L "$p" ]; then
    target="$(cd "$dir" && readlink "$name")"
    # Follow chained relative symlinks inside dir.
    while [ -L "$dir/$target" ]; do
      target="$(cd "$dir" && readlink "$target")"
    done
    printf '%s\n' "$(basename "$target")"
  else
    printf '%s\n' "$name"
  fi
}

# Copy libllama and every transitive @rpath dependency (macOS) plus its symlinks.
bundle_macos_dylibs() {
  local src_dir="$1"
  local dst_dir="$2"
  local seen_file="$3"
  local queue=()

  [ -e "$src_dir/libllama.dylib" ] || die "missing libllama.dylib in $src_dir"
  local root_real
  root_real="$(resolve_real_in_dir "$src_dir" "libllama.dylib")"
  queue+=("libllama.dylib" "$root_real")

  : > "$seen_file"
  local copied_files=()

  while [ "${#queue[@]}" -gt 0 ]; do
    local name="${queue[0]}"
    queue=("${queue[@]:1}")
    if grep -Fxq "$name" "$seen_file"; then
      continue
    fi
    printf '%s\n' "$name" >> "$seen_file"

    if [ ! -e "$src_dir/$name" ]; then
      die "missing required @rpath dependency '$name' in $src_dir"
    fi

    if [ -L "$src_dir/$name" ]; then
      local link_target
      link_target="$(readlink "$src_dir/$name")"
      local base_target
      base_target="$(basename "$link_target")"
      ln -s "$base_target" "$dst_dir/$name"
      queue+=("$base_target")
    else
      cp -p "$src_dir/$name" "$dst_dir/$name"
      copied_files+=("$dst_dir/$name")
      local dep
      while IFS= read -r dep; do
        [ -n "$dep" ] || continue
        local dep_name="${dep#@rpath/}"
        [ "$dep_name" = "$name" ] && continue
        queue+=("$dep_name")
      done < <(otool -L "$src_dir/$name" | awk 'NR>1 && $1 ~ /^@rpath\// { print $1 }')
    fi
  done

  if [ "$do_sign" -eq 1 ] && command -v codesign >/dev/null 2>&1; then
    local identity="${CODESIGN_IDENTITY:--}"
    local f
    for f in "${copied_files[@]}"; do
      codesign --force --sign "$identity" "$f" >/dev/null
    done
  fi
}

# Copy libllama.so, dynamic libggml-cpu*.so* backends, and transitive DT_NEEDED libggml*/libllama* libs (Linux).
bundle_linux_sos() {
  local src_dir="$1"
  local dst_dir="$2"
  local seen_file="$3"
  local queue=()

  [ -e "$src_dir/libllama.so" ] || die "missing libllama.so in $src_dir"
  queue+=("libllama.so")
  # Upstream Linux llama.cpp loads libggml-cpu-*.so dynamically via dlopen() rather than DT_NEEDED.
  local cpu_lib
  for cpu_lib in "$src_dir"/libggml-cpu*.so*; do
    [ -e "$cpu_lib" ] || continue
    queue+=("$(basename "$cpu_lib")")
  done
  : > "$seen_file"

  while [ "${#queue[@]}" -gt 0 ]; do
    local name="${queue[0]}"
    queue=("${queue[@]:1}")
    if grep -Fxq "$name" "$seen_file"; then
      continue
    fi
    printf '%s\n' "$name" >> "$seen_file"

    [ -e "$src_dir/$name" ] || continue
    if [ -L "$src_dir/$name" ]; then
      local link_target
      link_target="$(basename "$(readlink "$src_dir/$name")")"
      ln -s "$link_target" "$dst_dir/$name"
      queue+=("$link_target")
    else
      cp -p "$src_dir/$name" "$dst_dir/$name"
      if command -v readelf >/dev/null 2>&1; then
        local needed
        while IFS= read -r needed; do
          [ -n "$needed" ] || continue
          case "$needed" in
            libllama*.so*|libggml*.so*) queue+=("$needed") ;;
          esac
        done < <(readelf -d "$src_dir/$name" | sed -n 's/.*Shared library: \[\(.*\)\].*/\1/p')
      fi
    fi
  done
}

verify_archive() {
  local archive="$1"
  local sums_file="$2"
  [ -f "$archive" ] || die "archive not found: $archive"
  [ -f "$sums_file" ] || die "SHA256SUMS.txt not found: $sums_file"

  local base_archive expected actual
  base_archive="$(basename "$archive")"
  expected="$(awk -v f="$base_archive" '$2 == f { print $1 }' "$sums_file")"
  [ -n "$expected" ] || die "no checksum line for $base_archive in $sums_file"
  actual="$(sha256_file "$archive")"
  [ "$actual" = "$expected" ] || die "checksum mismatch for $base_archive (expected $expected, got $actual)"

  local tmp
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/llmos-verify.XXXXXX")"
  trap 'if [ -n "${tmp:-}" ] && [ -d "$tmp" ]; then find "$tmp" -mindepth 1 -maxdepth 1 >/dev/null 2>&1; /bin/rm -rf "$tmp"; fi' RETURN

  mkdir -p "$tmp/extract" "$tmp/link"
  tar -xzf "$archive" -C "$tmp/extract"
  [ -x "$tmp/extract/bin/llmos" ] || die "archive missing executable bin/llmos"

  # Verify every @rpath dependency of bundled macOS dylibs resolves inside bin/.
  if [ "$host" = "macos-arm64" ]; then
    [ -e "$tmp/extract/bin/libllama.dylib" ] || die "archive missing bin/libllama.dylib"
    local lib dep dep_name
    for lib in "$tmp/extract/bin"/lib*.dylib; do
      [ -L "$lib" ] && continue
      while IFS= read -r dep; do
        [ -n "$dep" ] || continue
        dep_name="${dep#@rpath/}"
        [ -e "$tmp/extract/bin/$dep_name" ] || die "unresolved @rpath dep '$dep_name' in $(basename "$lib")"
      done < <(otool -L "$lib" | awk 'NR>1 && $1 ~ /^@rpath\// { print $1 }')
    done

    # Probe real dlopen resolution of bin/libllama.dylib with empty DYLD_FALLBACK_LIBRARY_PATH.
    if command -v cc >/dev/null 2>&1; then
      cat > "$tmp/dlprobe.c" <<'EOF'
#include <dlfcn.h>
#include <stdio.h>
int main(int argc, char **argv) {
  if (argc < 2) return 2;
  void *h = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (!h) {
    fprintf(stderr, "dlopen failed: %s\n", dlerror());
    return 1;
  }
  dlclose(h);
  return 0;
}
EOF
      cc -O1 "$tmp/dlprobe.c" -o "$tmp/dlprobe"
      local dl_err
      dl_err="$(env -i PATH=/usr/bin:/bin HOME=/nonexistent DYLD_FALLBACK_LIBRARY_PATH="" \
        "$tmp/dlprobe" "$tmp/extract/bin/libllama.dylib" 2>&1)" || die "isolated dlopen failed: $dl_err"
      [ -z "$dl_err" ] || die "unexpected stderr during dlopen probe: $dl_err"
    fi
  else
    [ -e "$tmp/extract/bin/libllama.so" ] || die "archive missing bin/libllama.so"
    # Probe isolated dlopen + ggml backend discovery through a symlinked executable in bin/.
    if command -v cc >/dev/null 2>&1; then
      cat > "$tmp/dlprobe.c" <<'EOF'
#include <dlfcn.h>
#include <stddef.h>
#include <stdio.h>
typedef void (*log_cb)(int, const char *, void *);
typedef void (*set_log_fn)(log_cb, void *);
typedef void (*void_fn)(void);
typedef size_t (*count_fn)(void);
static void quiet(int lvl, const char *txt, void *ud) { (void)lvl; (void)txt; (void)ud; }
int main(int argc, char **argv) {
  if (argc < 2) return 2;
  void *h = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
  if (!h) {
    fprintf(stderr, "dlopen failed: %s\n", dlerror());
    return 1;
  }
  set_log_fn log_set = (set_log_fn)dlsym(h, "llama_log_set");
  void_fn backend_init = (void_fn)dlsym(h, "llama_backend_init");
  count_fn dev_count = (count_fn)dlsym(h, "ggml_backend_dev_count");
  if (!backend_init) {
    fprintf(stderr, "missing llama_backend_init\n");
    dlclose(h);
    return 1;
  }
  if (log_set) log_set(quiet, NULL);
  backend_init();
  if (dev_count && dev_count() == 0) {
    fprintf(stderr, "no ggml compute backends discovered in archive bin/\n");
    dlclose(h);
    return 1;
  }
  dlclose(h);
  return 0;
}
EOF
      cc -O1 "$tmp/dlprobe.c" -ldl -o "$tmp/extract/bin/.dlprobe"
      ln -s "$tmp/extract/bin/.dlprobe" "$tmp/link/dlprobe"
      local dl_err
      dl_err="$(cd /tmp && env -i PATH=/usr/bin:/bin HOME=/nonexistent LD_LIBRARY_PATH="" \
        "$tmp/link/dlprobe" "$tmp/extract/bin/libllama.so" 2>&1)" || die "isolated Linux dlopen/backend probe failed: $dl_err"
      /bin/rm -f "$tmp/extract/bin/.dlprobe" "$tmp/link/dlprobe"
      [ -z "$dl_err" ] || die "unexpected stderr during Linux dlopen probe: $dl_err"
    fi
  fi

  ln -s "$tmp/extract/bin/llmos" "$tmp/link/llmos"
  local help_out help_err ver_out ver_err
  help_out="$(mktemp "$tmp/help.out.XXXXXX")"
  help_err="$(mktemp "$tmp/help.err.XXXXXX")"
  ver_out="$(mktemp "$tmp/ver.out.XXXXXX")"
  ver_err="$(mktemp "$tmp/ver.err.XXXXXX")"

  env -i PATH=/usr/bin:/bin HOME=/nonexistent DYLD_FALLBACK_LIBRARY_PATH="" LD_LIBRARY_PATH="" \
    "$tmp/link/llmos" --help >"$help_out" 2>"$help_err" || die "symlink --help failed: $(cat "$help_err")"
  [ ! -s "$help_err" ] || die "symlink --help wrote stderr: $(cat "$help_err")"
  [ -s "$help_out" ] || die "symlink --help produced empty stdout"

  env -i PATH=/usr/bin:/bin HOME=/nonexistent DYLD_FALLBACK_LIBRARY_PATH="" LD_LIBRARY_PATH="" \
    "$tmp/link/llmos" --version >"$ver_out" 2>"$ver_err" || die "symlink --version failed: $(cat "$ver_err")"
  [ ! -s "$ver_err" ] || die "symlink --version wrote stderr: $(cat "$ver_err")"
  [ -s "$ver_out" ] || die "symlink --version produced empty stdout"

  printf 'verified: %s (sha256=%s, symlink exec ok, stderr empty)\n' "$base_archive" "$actual"
}

if [ -z "$host" ]; then
  host="$(detect_host)"
fi

if [ -n "$verify_only" ]; then
  sums_path="$(dirname "$verify_only")/SHA256SUMS.txt"
  verify_archive "$verify_only" "$sums_path"
  exit 0
fi

if [ -z "$version" ]; then
  version="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$repo_root/.claude-plugin/plugin.json" | head -n 1)"
  [ -n "$version" ] || die "could not read version from .claude-plugin/plugin.json"
fi

check_blood_version
resolved_llama_dir="$(find_llama_dir)"

mkdir -p "$out_dir"
out_dir="$(cd "$out_dir" && pwd)"

archive_name="llmos-${version}-${host}.tar.gz"
archive_path="$out_dir/$archive_name"
sums_path="$out_dir/SHA256SUMS.txt"

stage="$(mktemp -d "${TMPDIR:-/tmp}/llmos-release.XXXXXX")"
trap 'if [ -n "${stage:-}" ] && [ -d "$stage" ]; then /bin/rm -rf "$stage"; fi' EXIT
mkdir -p "$stage/bin"

printf 'building %s (--release) for %s ...\n' "$entry" "$host"
if [ "$host" = "linux-arm64" ]; then
  (cd "$repo_root/blood" && BLOOD_CPU=generic blood build "$entry" --release -o "$stage/bin/llmos")
else
  (cd "$repo_root/blood" && blood build "$entry" --release -o "$stage/bin/llmos")
fi
chmod 755 "$stage/bin/llmos"

if [ "$do_sign" -eq 1 ] && [ "$host" = "macos-arm64" ] && command -v codesign >/dev/null 2>&1; then
  codesign --force --sign "${CODESIGN_IDENTITY:--}" "$stage/bin/llmos" >/dev/null
fi

printf 'bundling shared libraries from %s ...\n' "$resolved_llama_dir"
if [ "$host" = "macos-arm64" ]; then
  bundle_macos_dylibs "$resolved_llama_dir" "$stage/bin" "$stage/.seen"
else
  bundle_linux_sos "$resolved_llama_dir" "$stage/bin" "$stage/.seen"
fi

resolved_vec_lib="$(find_vec_lib)"
if [ -n "$resolved_vec_lib" ]; then
  vec_name="$(basename "$resolved_vec_lib")"
  printf 'bundling sqlite-vec extension %s ...\n' "$resolved_vec_lib"
  cp -p "$resolved_vec_lib" "$stage/bin/$vec_name"
  if [ "$do_sign" -eq 1 ] && [ "$host" = "macos-arm64" ] && command -v codesign >/dev/null 2>&1; then
    codesign --force --sign "${CODESIGN_IDENTITY:--}" "$stage/bin/$vec_name" >/dev/null
  fi
fi

# Package bin/ cleanly at archive root without macOS xattr metadata noise.
COPYFILE_DISABLE=1 tar -C "$stage" -czf "$archive_path" bin
archive_sha="$(sha256_file "$archive_path")"
printf '%s  %s\n' "$archive_sha" "$archive_name" > "$sums_path"

printf 'wrote %s\n' "$archive_path"
printf 'wrote %s (%s)\n' "$sums_path" "$archive_sha"

if [ "$do_verify" -eq 1 ]; then
  verify_archive "$archive_path" "$sums_path"
fi
