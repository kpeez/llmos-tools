#!/bin/sh
# Native-only MCP launcher for Claude Code (.mcp.json), Codex (.codex-mcp.json),
# and Antigravity (mcp_config.json). Requires zero Bun/Node/Python at runtime.
#
# Resolves the native Blood `llmos` binary (refusing .ts/.js/.mjs scripts) and
# execs `<bin> mcp`. When no native binary is installed yet, serves a minimal
# JSON-RPC 2.0 `setup` tool over stdio so harnesses show actionable guidance
# instead of crashing.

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
  exec "$native_bin" mcp
fi

# Minimal POSIX sh JSON-RPC 2.0 fallback when no native `llmos` binary is installed.
setup_msg="The llmOS vault tools are unavailable in this session: no native llmos binary found in dist/bin/llmos, ~/.local/bin/llmos, or PATH. Run scripts/install-native.sh (or the setup-llmos skill) to install it."

extract_id() {
  line=$1
  case $line in
  *'"id":'*)
    rest=${line#*'"id":'}
    while :; do
      case $rest in
      ' '*|'	'*) rest=${rest#?} ;;
      *) break ;;
      esac
    done
    case $rest in
    \"*)
      rest=${rest#\"}
      printf '"%s"' "${rest%%\"*}"
      return 0
      ;;
    [0-9-]*|null*)
      id_tok=${rest%%,*}
      id_tok=${id_tok%%\}*}
      while :; do
        case $id_tok in
        *' '|*'	') id_tok=${id_tok%?} ;;
        *) break ;;
        esac
      done
      printf '%s' "$id_tok"
      return 0
      ;;
    esac
    ;;
  esac
  return 1
}

while IFS= read -r line || [ -n "$line" ]; do
  [ -n "$line" ] || continue
  case $line in
  *'"notifications/initialized"'*) continue ;;
  esac
  id=$(extract_id "$line") || continue
  case $line in
  *'"method":"initialize"'*|*'"method": "initialize"'*)
    printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"llmos","version":"1"},"instructions":"%s"}}\n' "$id" "$setup_msg"
    ;;
  *'"method":"ping"'*|*'"method": "ping"'*)
    printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
    ;;
  *'"method":"tools/list"'*|*'"method": "tools/list"'*)
    printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"setup","description":"Report how to install the native llmOS CLI so vault tools become available.","inputSchema":{"type":"object","properties":{},"additionalProperties":false},"annotations":{"readOnlyHint":true,"openWorldHint":false}}]}}\n' "$id"
    ;;
  *'"method":"tools/call"'*|*'"method": "tools/call"'*)
    printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"%s"}]}}\n' "$id" "$setup_msg"
    ;;
  *)
    printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32601,"message":"Method not found"}}\n' "$id"
    ;;
  esac
done
exit 0
