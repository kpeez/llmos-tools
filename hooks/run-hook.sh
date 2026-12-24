#!/bin/sh
# Resolve bun across GUI PATH gaps and fast-exit in POSIX sh when a PreToolUse,
# PostToolUse, or Antigravity PreInvocation call cannot touch a vault note or
# guarded shell command.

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
  for candidate in "${LLMOS_HOOK_BIN:-}" "${LLMOS_BIN:-}" "$root/dist/bin/llmos"; do
    if [ -n "$candidate" ] && [ -f "$candidate" ] && [ -x "$candidate" ]; then
      is_script_target "$candidate" && continue
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

if native_bin=$(resolve_native_bin); then
  exec "$native_bin" hook "$event"
fi

# --- BEGIN BUN FALLBACK (delete in PR-7 when dist/*.js bundles are removed) ---

resolve_bun() {
  if command -v bun >/dev/null 2>&1; then
    bun_cmd=$(command -v bun)
    case $bun_cmd in
    */mise/shims/bun)
      if [ -x "${HOME:-}/.local/share/mise/installs/bun/latest/bin/bun" ]; then
        printf '%s\n' "$HOME/.local/share/mise/installs/bun/latest/bin/bun"
        return 0
      fi
      ;;
    esac
    printf '%s\n' "$bun_cmd"
    return 0
  fi
  for candidate in \
    "${HOME:-}/.bun/bin/bun" \
    "${HOME:-}/.local/share/mise/installs/bun/latest/bin/bun" \
    "${HOME:-}/.local/share/mise/shims/bun" \
    /opt/homebrew/bin/bun \
    /usr/local/bin/bun
  do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  printf '%s\n' bun
}

case $event in
pre-tool-use|guard-bash|pre-invocation) bundle="$root/dist/pre-tool-use.js" ;;
*) bundle="$root/dist/hooks.js" ;;
esac

case $event in
session-start|stop)
  bun_bin=$(resolve_bun)
  exec "$bun_bin" --no-env-file --config=/dev/null "$bundle" "$event"
  ;;
pre-invocation)
  queue_dir=${XDG_STATE_HOME:-${HOME:-}/.local/state}/llmos/agy-context
  has_queued=0
  if [ -d "$queue_dir" ]; then
    for entry in "$queue_dir"/*; do
      if [ -f "$entry" ]; then
        has_queued=1
        break
      fi
    done
  fi
  if [ "$has_queued" -eq 0 ]; then
    printf '{}\n'
    exit 0
  fi
  bun_bin=$(resolve_bun)
  exec "$bun_bin" --no-env-file --config=/dev/null "$bundle" "$event"
  ;;
pre-tool-use|post-tool-use|guard-bash) ;;
*)
  bun_bin=$(resolve_bun)
  exec "$bun_bin" --no-env-file --config=/dev/null "$bundle" "$event"
  ;;
esac

payload=
while IFS= read -r line || [ -n "$line" ]; do
  payload="$payload$line
"
done

is_agy=0
if [ -n "${ANTIGRAVITY_CLI:-}" ]; then
  is_agy=1
else
  case $payload in
  *'"hookEventName"'*)
    case $payload in
    *'"conversationId"'*|*'"workspacePaths"'*|*'"toolCall"'*) is_agy=1 ;;
    esac
    ;;
  esac
fi

fast_exit() {
  if [ "$is_agy" -eq 1 ]; then
    case $event in
    pre-tool-use|guard-bash) printf '{"decision":"allow"}\n' ;;
    *) printf '{}\n' ;;
    esac
  fi
  exit 0
}

run_bun() {
  bun_bin=$(resolve_bun)
  printf '%s' "$payload" | "$bun_bin" --no-env-file --config=/dev/null "$bundle" "$event"
  exit $?
}

case $payload in
*\{*) ;;
*) fast_exit ;;
esac

case $payload in
*\\[uU][0-9a-fA-F]*) run_bun ;;
esac

check_no_symlink() {
  cur=$1
  while [ -n "$cur" ]; do
    [ -L "$cur" ] && return 1
    cur=${cur%/*}
  done
  return 0
}

is_clean_abs_path() {
  case $1 in
  /*) ;;
  *) return 1 ;;
  esac
  case "$1/" in
  *\\*|*/../*|*/./*) return 1 ;;
  esac
  check_no_symlink "$1"
}

resolve_clean_vroot() {
  vroot=${LLMOS_ROOT:-}
  if [ -z "$vroot" ]; then
    cfg="${HOME:-}/.config/llmos/config.json"
    [ -f "$cfg" ] || return 1
    while IFS= read -r cfg_line || [ -n "$cfg_line" ]; do
      case $cfg_line in
      *'"vault_root"'*)
        after=${cfg_line#*'"vault_root"'}
        after=${after#*:}
        after=${after#*'"'}
        vroot=${after%%'"'*}
        break
        ;;
      esac
    done < "$cfg"
  fi
  case $vroot in
  "~") vroot=${HOME:-} ;;
  "~/"*) vroot="${HOME:-}/${vroot#~/}" ;;
  esac
  while [ "${#vroot}" -gt 1 ] && [ "${vroot%/}" != "$vroot" ]; do
    vroot=${vroot%/}
  done
  is_clean_abs_path "$vroot" || return 1
  return 0
}

has_json_key() {
  case $payload in
  *[{,[:space:]]\""$1"\"*)
    rest_chk=${payload#*[{,[:space:]]\""$1"\"}
    rest_chk=${rest_chk#"${rest_chk%%[![:space:]]*}"}
    case $rest_chk in
    :*) return 0 ;;
    esac
    ;;
  esac
  return 1
}

extract_json_string() {
  extracted_val=
  has_dup_key=0
  case $payload in
  *[{,[:space:]]\""$1"\"*)
    rest_ext=${payload#*[{,[:space:]]\""$1"\"}
    rest_ext=${rest_ext#"${rest_ext%%[![:space:]]*}"}
    case $rest_ext in
    :*)
      rest_ext=${rest_ext#:}
      rest_ext=${rest_ext#"${rest_ext%%[![:space:]]*}"}
      case $rest_ext in
      \"*)
        rest_ext=${rest_ext#\"}
        extracted_val=${rest_ext%%\"*}
        tail_ext=${rest_ext#*\"}
        case $tail_ext in
        *[{,[:space:]]\""$1"\"*) has_dup_key=1 ;;
        esac
        return 0
        ;;
      esac
      ;;
    esac
    ;;
  esac
  return 1
}

cmd_part=
cmd_exact=
has_cmd=0
if has_json_key CommandLine; then
  has_cmd=1
  cmd_part=${payload#*[{,[:space:]]'"CommandLine"'}
  if extract_json_string CommandLine && [ "$has_dup_key" -eq 0 ]; then
    case $extracted_val in
    *\\*) ;;
    *) cmd_exact=$extracted_val ;;
    esac
  fi
elif has_json_key command; then
  has_cmd=1
  cmd_part=${payload#*[{,[:space:]]'"command"'}
  if extract_json_string command && [ "$has_dup_key" -eq 0 ]; then
    case $extracted_val in
    *\\*) ;;
    *) cmd_exact=$extracted_val ;;
    esac
  fi
fi
cmd_check=${cmd_exact:-${cmd_part%%'"permission_mode"'*}}

if [ "$event" = "guard-bash" ]; then
  [ "$has_cmd" -eq 1 ] || fast_exit
  case $cmd_check in
  *o[b\\\']* | *r[m\\\']* | *m[v\\\']* | *f[i\\\']*) run_bun ;;
  *) fast_exit ;;
  esac
fi

target_val=
target_count=0
for key in file_path path notebook_path Path TargetFile SearchDirectory Directory AbsolutePath; do
  if extract_json_string "$key"; then
    target_count=$((target_count + 1))
    target_val=$extracted_val
    [ "$has_dup_key" -eq 1 ] && target_count=$((target_count + 1))
  elif has_json_key "$key"; then
    # Non-string value: ignore, matching `typeof value === "string"` in targetPaths.
    :
  fi
done

if [ "$event" = "post-tool-use" ]; then
  if [ -z "${LLMOS_ROOT:-}" ] && [ ! -f "${HOME:-}/.config/llmos/config.json" ]; then
    fast_exit
  fi
  if [ "$has_cmd" -eq 0 ]; then
    [ "$target_count" -eq 0 ] && fast_exit
    if [ "$target_count" -eq 1 ] && is_clean_abs_path "$target_val"; then
      case $target_val in
      *.[mM][dD])
        if resolve_clean_vroot; then
          case $target_val in
          "$vroot"|"$vroot"/*) run_bun ;;
          *) fast_exit ;;
          esac
        fi
        run_bun
        ;;
      *) fast_exit ;;
      esac
    fi
    run_bun
  fi
  case $payload in
  *.[mM][dD]*) run_bun ;;
  *) fast_exit ;;
  esac
fi

# pre-tool-use: check MCP write tools first.
case $payload in
*llmos*daily_append_thought* | *llmos*file_inbox* | *llmos*set_property* | \
*daily_append_thought*llmos* | *file_inbox*llmos* | *set_property*llmos*)
  if [ -n "${LLMOS_ROOT:-}" ] || [ -f "${HOME:-}/.config/llmos/config.json" ]; then
    run_bun
  fi
  fast_exit
  ;;
esac

tool_name=
for tkey in tool_name name; do
  if extract_json_string "$tkey" && [ -n "$extracted_val" ]; then
    if [ "$has_dup_key" -eq 1 ]; then
      run_bun
    fi
    tool_name=$extracted_val
    break
  fi
done

if [ "$has_cmd" -eq 1 ]; then
  if [ "$tool_name" = "apply_patch" ]; then
    if [ -z "${LLMOS_ROOT:-}" ] && [ ! -f "${HOME:-}/.config/llmos/config.json" ]; then
      fast_exit
    fi
    case $payload in
    *.[mM][dD]* | *.[bB][aA][sS][eE]* | *.[cC][aA][nN][vV][aA][sS]*) run_bun ;;
    *) fast_exit ;;
    esac
  fi
  case $cmd_check in
  *o[b\\\']* | *r[m\\\']* | *m[v\\\']* | *f[i\\\']*) run_bun ;;
  esac
  if [ -n "${LLMOS_ROOT:-}" ] || [ -f "${HOME:-}/.config/llmos/config.json" ]; then
    if [ -n "$cmd_exact" ]; then
      cmd_str=$cmd_exact
    else
      cmd_str=${cmd_part#*:}
      cmd_str=${cmd_str#*\"}
    fi
    first_word=${cmd_str%%[[:space:]\"]*}
    case $first_word in
    *[\'\\]*) run_bun ;;
    esac
    case $cmd_check in
    *[*][*][*]*File:* | *llmos* | *cat[[:space:]\\\'\"]* | *head[[:space:]\\\'\"]* | \
    *tail[[:space:]\\\'\"]* | *sed[[:space:]\\\'\"]* | *rg[[:space:]\\\'\"]* | *grep[[:space:]\\\'\"]*)
      run_bun
      ;;
    esac
  fi
  [ "$target_count" -eq 0 ] && fast_exit
fi

if [ -z "${LLMOS_ROOT:-}" ] && [ ! -f "${HOME:-}/.config/llmos/config.json" ]; then
  fast_exit
fi
[ "$target_count" -eq 0 ] && fast_exit
if [ "$target_count" -eq 1 ] && is_clean_abs_path "$target_val"; then
  is_dir_tool=0
  case $tool_name in
  Grep|Glob|LS|grep_search|find_by_name) is_dir_tool=1 ;;
  esac
  if [ "$is_dir_tool" -eq 0 ]; then
    case $target_val in
    *.[mM][dD] | *.[bB][aA][sS][eE] | *.[cC][aA][nN][vV][aA][sS]) ;;
    *) fast_exit ;;
    esac
  fi
  if resolve_clean_vroot; then
    case $target_val in
    "$vroot"|"$vroot"/*) run_bun ;;
    *) fast_exit ;;
    esac
  fi
fi
run_bun
# --- END BUN FALLBACK ---
