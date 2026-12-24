#!/usr/bin/env bash
# SHA-256 verified atomic staging installer for native llmOS releases.
#
# Installs:
#   ~/.local/share/llmos/<version>/bin/llmos (+ bundled libllama/libggml* libs)
#   ~/.local/share/llmos/current -> ~/.local/share/llmos/<version>
#   ~/.local/bin/llmos -> ~/.local/share/llmos/<version>/bin/llmos
#
# Safety contract (matching cli/scripts/install.ts):
#   - Verifies SHA-256 strictly against SHA256SUMS.txt before extracting.
#   - Stages and smoke-tests (--help, --version) before swapping anything.
#   - Refuses to overwrite ~/.local/bin/llmos or ~/.local/share/llmos/current
#     unless absent or a symlink pointing inside ~/.local/share/llmos/.
#   - On any error, deletes staging and leaves any prior install untouched.
#
# Usage:
#   scripts/install-native.sh [OPTIONS]
#
# Options:
#   --version VER     Version to install (default: .claude-plugin/plugin.json or latest)
#   --from-dir DIR    Offline/CI source directory containing tarball + SHA256SUMS.txt
#   --repo OWNER/REPO GitHub repository for release downloads (default: kpeez/llmos-tools)
#   --host HOST       Override host label (macos-arm64 | linux-x86_64 | linux-arm64)
#   -h, --help        Print this help

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
version=""
from_dir=""
repo="kpeez/llmos-tools"
host=""

usage() {
  sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
  printf 'install-native: %s\n' "$*" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) version="${2:-}"; shift 2 ;;
    --from-dir) from_dir="${2:-}"; shift 2 ;;
    --repo) repo="${2:-}"; shift 2 ;;
    --host) host="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

[ -n "${HOME:-}" ] || die "HOME is not set"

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

data_root="$HOME/.local/share/llmos"
bin_dir="$HOME/.local/bin"
current_link="$data_root/current"
bin_link="$bin_dir/llmos"

# Replace a file or symlink destination without dereferencing a symlink to a directory.
mv_replace_link() {
  local src="$1"
  local dst="$2"
  case "$(uname -s)" in
    Darwin|*BSD*) mv -hf "$src" "$dst" ;;
    *) mv -Tf "$src" "$dst" ;;
  esac
}

# Lexically normalize an absolute path (collapses '//', '.', and '..') without external tools.
normalize_abs_path() {
  local path="$1"
  local old_ifs="$IFS"
  IFS='/'
  local parts=()
  local count=0
  local seg
  for seg in $path; do
    if [ -z "$seg" ] || [ "$seg" = "." ]; then
      continue
    elif [ "$seg" = ".." ]; then
      if [ "$count" -gt 0 ]; then
        count=$((count - 1))
        unset 'parts[$count]'
      fi
    else
      parts[$count]="$seg"
      count=$((count + 1))
    fi
  done
  IFS="$old_ifs"
  if [ "$count" -eq 0 ]; then
    printf '/\n'
  else
    local out=""
    local i=0
    while [ "$i" -lt "$count" ]; do
      out="$out/${parts[$i]}"
      i=$((i + 1))
    done
    printf '%s\n' "$out"
  fi
}

# Resolve a link target relative to the link's parent directory and normalize '..' / '.'.
resolve_link_abs() {
  local link="$1"
  local raw parent combined
  raw="$(readlink "$link")"
  parent="$(cd "$(dirname "$link")" && pwd -P)"
  case "$raw" in
    /*) combined="$raw" ;;
    *) combined="$parent/$raw" ;;
  esac
  normalize_abs_path "$combined"
}

# True iff path does not exist, OR is a symlink whose normalized target stays inside $data_root/.
is_replaceable() {
  local path="$1"
  if [ ! -e "$path" ] && [ ! -L "$path" ]; then
    return 0
  fi
  if [ ! -L "$path" ]; then
    return 1
  fi
  local raw root_norm root_phys points
  raw="$(readlink "$path")"
  # Refuse any symlink target carrying '..' traversal segments outright.
  case "/$raw/" in
    */../*) return 1 ;;
  esac
  root_norm="$(normalize_abs_path "$data_root")"
  if [ -d "$data_root" ]; then
    root_phys="$(cd "$data_root" && pwd -P)"
  else
    root_phys="$root_norm"
  fi
  points="$(resolve_link_abs "$path")"
  case "$points" in
    "$root_norm"/*|"$root_phys"/*) return 0 ;;
    *) return 1 ;;
  esac
}

conflicts=()
if ! is_replaceable "$bin_link"; then
  conflicts+=("$bin_link")
fi
if ! is_replaceable "$current_link"; then
  conflicts+=("$current_link")
fi
if [ "${#conflicts[@]}" -gt 0 ]; then
  die "refusing to replace ${conflicts[*]}: not a link to an llmOS install. Move or remove them (after checking what they are), then run this again."
fi

if [ -z "$host" ]; then
  host="$(detect_host)"
fi

if [ -z "$version" ]; then
  if [ -f "$script_dir/../.claude-plugin/plugin.json" ]; then
    version="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$script_dir/../.claude-plugin/plugin.json" | head -n 1)"
  fi
  [ -n "$version" ] || die "pass --version VER (could not infer version)"
fi

# Reject path traversal or shell metacharacters in version and host labels.
case "$version" in
  ""|*/*|*..*|*[!A-Za-z0-9._+-]*) die "invalid version: $version" ;;
esac
case "$host" in
  macos-arm64|linux-x86_64|linux-arm64) ;;
  *) die "unsupported host label: $host" ;;
esac

archive_name="llmos-${version}-${host}.tar.gz"
target_dir="$data_root/$version"
mkdir -p "$data_root"
work="$(mktemp -d "$data_root/.install.XXXXXX")"
staging="$target_dir.new-$$"

cleanup() {
  if [ -n "${staging:-}" ] && [ -d "$staging" ]; then
    /bin/rm -rf "$staging"
  fi
  if [ -n "${work:-}" ] && [ -d "$work" ]; then
    /bin/rm -rf "$work"
  fi
}
trap cleanup EXIT

archive_path="$work/$archive_name"
sums_path="$work/SHA256SUMS.txt"

if [ -n "$from_dir" ]; then
  [ -d "$from_dir" ] || die "--from-dir does not exist: $from_dir"
  [ -f "$from_dir/$archive_name" ] || die "missing archive $from_dir/$archive_name"
  [ -f "$from_dir/SHA256SUMS.txt" ] || die "missing checksums $from_dir/SHA256SUMS.txt"
  cp "$from_dir/$archive_name" "$archive_path"
  cp "$from_dir/SHA256SUMS.txt" "$sums_path"
else
  command -v curl >/dev/null 2>&1 || die "curl is required to download release archives"
  base_url="https://github.com/${repo}/releases/download/v${version}"
  curl -fsSL "$base_url/$archive_name" -o "$archive_path"
  curl -fsSL "$base_url/SHA256SUMS.txt" -o "$sums_path"
fi

# Strictly require exactly one checksum line for $archive_name.
match_count="$(awk -v f="$archive_name" '$2 == f { c++ } END { print c+0 }' "$sums_path")"
if [ "$match_count" -ne 1 ]; then
  die "expected exactly 1 checksum entry for $archive_name in SHA256SUMS.txt, found $match_count"
fi
expected_sha="$(awk -v f="$archive_name" '$2 == f { print $1 }' "$sums_path")"
case "$expected_sha" in
  *[!0-9a-fA-F]*|"") die "invalid SHA-256 value in SHA256SUMS.txt for $archive_name" ;;
esac
[ "${#expected_sha}" -eq 64 ] || die "invalid SHA-256 length in SHA256SUMS.txt for $archive_name"
actual_sha="$(sha256_file "$archive_path")"
if [ "$actual_sha" != "$expected_sha" ]; then
  die "SHA-256 mismatch for $archive_name (expected $expected_sha, got $actual_sha); nothing was changed"
fi

# Validate every archive entry BEFORE extracting:
#   - allow only regular files (-), directories (d), and symlinks (l) (no hardlinks/devices/FIFOs)
#   - allow only paths under bin/ (no leading '/', no '..' segments)
#   - allow only sibling filename symlink targets (no '/', no '..')
bad_entry="$(tar -tvzf "$archive_path" | awk '
  {
    mode = $1
    kind = substr(mode, 1, 1)
    if (kind != "-" && kind != "d" && kind != "l") {
      print "unsupported entry type: " $0
      exit 1
    }
    line = $0
    if (kind == "l") {
      idx = index(line, " -> ")
      if (idx == 0) {
        print "malformed symlink entry: " line
        exit 1
      }
      target = substr(line, idx + 4)
      if (target == "" || target ~ /^\// || target ~ /\// || target ~ /(^|\/)\.\.(\/|$)/) {
        print "unsafe symlink target: " target
        exit 1
      }
      prefix = substr(line, 1, idx - 1)
      n = split(prefix, toks, /[[:space:]]+/)
      name = toks[n]
    } else {
      name = $NF
    }
    sub(/^\.\//, "", name)
    if (name ~ /^\// || name ~ /(^|\/)\.\.(\/|$)/) {
      print "unsafe path: " name
      exit 1
    }
    if (name != "bin" && name != "bin/" && name !~ /^bin\//) {
      print "path outside bin/: " name
      exit 1
    }
  }
' 2>&1)" || die "refusing unsafe archive entry: $bad_entry"
if [ -n "$bad_entry" ]; then
  die "refusing unsafe archive entry: $bad_entry"
fi

mkdir -p "$staging"
tar -xzf "$archive_path" -C "$staging"
[ -x "$staging/bin/llmos" ] || die "archive missing executable bin/llmos; nothing was changed"
# Defense-in-depth: confirm no extracted symlink escapes its directory.
while IFS= read -r sym; do
  [ -n "$sym" ] || continue
  target_val="$(readlink "$sym")"
  case "$target_val" in
    /*|*/*|*..*|"") die "refusing unsafe symlink inside archive: $sym -> $target_val" ;;
  esac
done < <(find "$staging" -type l)

# Smoke-test staged binary before swapping anything into place.
if ! env -i PATH=/usr/bin:/bin HOME=/nonexistent DYLD_FALLBACK_LIBRARY_PATH="" LD_LIBRARY_PATH="" \
  "$staging/bin/llmos" --help >/dev/null 2>&1; then
  die "staged bin/llmos --help failed; nothing was changed"
fi
if ! env -i PATH=/usr/bin:/bin HOME=/nonexistent DYLD_FALLBACK_LIBRARY_PATH="" LD_LIBRARY_PATH="" \
  "$staging/bin/llmos" --version >/dev/null 2>&1; then
  die "staged bin/llmos --version failed; nothing was changed"
fi

# Atomic directory swap preserving any prior version until the new one is in place.
previous="$target_dir.old-$$"
if [ -e "$target_dir" ]; then
  mv "$target_dir" "$previous"
fi
if ! mv "$staging" "$target_dir"; then
  if [ -e "$previous" ]; then
    mv "$previous" "$target_dir"
  fi
  die "failed to move staging directory into $target_dir"
fi
if [ -e "$previous" ]; then
  /bin/rm -rf "$previous"
fi

# Atomic symlink swaps without dereferencing destination directory symlinks.
mkdir -p "$bin_dir"
pending_bin="$bin_link.new-$$"
ln -s "$target_dir/bin/llmos" "$pending_bin"
mv_replace_link "$pending_bin" "$bin_link"

pending_cur="$current_link.new-$$"
ln -s "$target_dir" "$pending_cur"
mv_replace_link "$pending_cur" "$current_link"

printf 'installed llmOS %s in %s\n' "$version" "$target_dir"
printf 'linked llmos in %s\n' "$bin_dir"
printf '%s now points at %s\n' "$current_link" "$target_dir"
printf 'next: run llmos doctor\n'
