#!/bin/sh
# Native-only hook wrapper for Claude Code, Codex, and Antigravity.
# Resolves the native Blood `llmos` binary (refusing .ts/.js/.mjs scripts) and
# execs `<bin> hook <event>`. Fails open when no native binary is installed.

event=${1:-}
[ -n "$event" ] || exit 0
root=${0%/*}/..

is_script_target() {
  p=$1
  case $p in
  *.ts|*.js|*.mjs) return 0 ;;
  esac
  hops=0
  while [ -L "$p" ] && [ "$hops" -lt 8 ]; do
    t=$(readlink "$p" 2>/dev/null) || break
    case $t in
    *.ts|*.js|*.mjs) return 0 ;;
    /*) p=$t ;;
    *) p="${p%/*}/$t" ;;
    esac
    hops=$((hops + 1))
  done
  return 1
}

resolve_native_bin() {
  for candidate in \
    "${LLMOS_HOOK_BIN:-}" \
    "${LLMOS_BIN:-}" \
    "$root/dist/bin/llmos" \
    "${HOME:-}/.local/bin/llmos"
  do
    if [ -n "$candidate" ] && [ -f "$candidate" ] && [ -x "$candidate" ]; then
      is_script_target "$candidate" && continue
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  if command -v llmos >/dev/null 2>&1; then
    found=$(command -v llmos)
    if [ -f "$found" ] && [ -x "$found" ] && ! is_script_target "$found"; then
      printf '%s\n' "$found"
      return 0
    fi
  fi
  return 1
}

if native_bin=$(resolve_native_bin); then
  exec "$native_bin" hook "$event"
fi

# Fail open when no native binary is installed; emit valid JSON for Antigravity.
if [ -n "${ANTIGRAVITY_CLI:-}" ]; then
  case $event in
  pre-tool-use|guard-bash) printf '{"decision":"allow"}\n' ;;
  *) printf '{}\n' ;;
  esac
fi
exit 0
