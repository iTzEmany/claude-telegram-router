#!/usr/bin/env bash
# Removes exactly what install.sh recorded (manifest.txt in the backup dirs); restores backed-up files.
# Never stops halfway: every item is tried, failures are listed at the end (exit 1).
set -uo pipefail
# shellcheck source=packaging/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

failed=()
err() { echo "error: $1" >&2; failed+=("$2"); }
ours() { case "$(readlink "$1" 2>/dev/null)" in "$REPO"/*) return 0 ;; *) return 1 ;; esac; }
latest_fact() { # newest manifest line starting with "$1 ", without the key
  local b l
  for b in $(ls -r "$BKROOT" 2>/dev/null); do
    l=$(grep -h "^$1 " "$BKROOT/$b/manifest.txt" 2>/dev/null | tail -1)
    [ -n "$l" ] && { echo "${l#"$1 "}"; return 0; }
  done
  return 1
}
restore_unit() { # newest backed-up unit that is not one of ours (a re-install may have backed up ours)
  local b f
  for b in $(ls -r "$BKROOT" 2>/dev/null); do
    f="$BKROOT/$b/.config/systemd/user/telegram-router.service"
    if [ -f "$f" ] && [ ! -L "$f" ] && ! unit_is_ours "$f"; then cp -p "$f" "$UNIT" && { echo "restored $UNIT from $b"; return 0; }; fi
  done
  return 1
}

if [ -f "$BASHRC" ] && bashrc_switched; then
  if { backup "$BASHRC" && bashrc_edit back; }; then echo "restored the official ctg alias"; else err "could not edit $BASHRC" bashrc; fi
fi

if [ -f "$UNIT" ] && unit_is_ours "$UNIT"; then
  command -v systemctl >/dev/null && { systemctl --user disable --now telegram-router || echo "warning: could not disable the unit" >&2; }
  if rm "$UNIT"; then
    echo "removed $UNIT"
    restore_unit || true
    command -v systemctl >/dev/null && { systemctl --user daemon-reload || true; }
  else err "could not remove $UNIT" unit; fi
fi

remove_desktop
[ "$DESK_FAIL" = 0 ] || err "could not remove a tray or launcher .desktop copy" desktop-copies
for f in telegram-router-tray.desktop telegram-router.desktop; do
  if [ -f "$STAGE/$f" ] && ours_desktop "$STAGE/$f"; then
    rm "$STAGE/$f" && echo "removed $STAGE/$f" && { restore "${STAGE#"$HOME"/}/$f" "$STAGE/$f" || true; } || err "could not remove $STAGE/$f" "stage-$f"
  fi
done
rmdir "$STAGE" 2>/dev/null || true

# the original hook: a backed-up file, or the link install.sh replaced (never a link into a checkout of ours), newest first
restore_hook() {
  local b f t
  { [ -e "$HOOK" ] || [ -L "$HOOK" ]; } && return 1
  for b in $(ls -r "$BKROOT" 2>/dev/null); do
    f="$BKROOT/$b/.claude/hooks/telegram-mirror.py"
    if [ -f "$f" ] && [ ! -L "$f" ]; then
      cp -p "$f" "$HOOK" && { echo "restored $HOOK from $b"; return 0; }
    fi
    t=$(sed -n 's|^replaced-symlink \.claude/hooks/telegram-mirror\.py -> ||p' "$BKROOT/$b/manifest.txt" 2>/dev/null | tail -1)
    if [ -n "$t" ] && (cd "$C/hooks" && [ -e "$t" ] && [ ! -f "$(dirname "$(readlink -f "$t")")/../packaging/settings_edit.py" ]); then
      ln -s "$t" "$HOOK" && { echo "restored the link $HOOK -> $t"; return 0; }
    fi
  done
  return 1
}

# before the settings edits: what is left at $HOOK decides which mirror entries stay
if [ -L "$HOOK" ] && ours "$HOOK"; then
  if rm "$HOOK"; then
    echo "removed $HOOK"
    restore_hook || echo "warning: no backup of the original hook: $HOOK is gone" >&2
  else err "could not remove $HOOK" hook; fi
fi
# before the UserPromptSubmit entry: the install that created hooks removes it last
if [ -f "$SETTINGS" ] && fact=$(latest_fact settings-agents); then
  read -r hooks _ <<<"$fact"
  keep=() # a hook file still there (the original, restored): leave the Stop/PostToolUse entries no install added
  if [ -e "$HOOK" ]; then
    for ev in Stop PostToolUse; do
      grep -qsE "^settings-agents .*mirror=(.*,)?$ev(,|$)" "$BKROOT"/*/manifest.txt || keep+=("$ev")
    done
  fi
  if backup "$SETTINGS" && [ "$(agents_py remove "${hooks#hooks=}" "${keep[@]}")" = removed ]; then echo "removed SubagentStart/SubagentStop/PreToolUse/PermissionRequest/Stop/PostToolUse hooks from settings.json"
    sed -i 's/^settings-agents /removed-settings-agents /' "$BKROOT"/*/manifest.txt # a later install cycle must not act on them
  else err "could not edit $SETTINGS" settings-agents; fi
fi

if [ -f "$SETTINGS" ]; then
  if fact=$(latest_fact settings); then
    read -r _ ups hooks <<<"$fact"
    if out=$(settings_py remove 1 "${ups#ups=}" "${hooks#hooks=}"); then [ -z "$out" ] || echo "removed settings.json entry"
    else err "could not edit $SETTINGS" settings.json; fi
  elif [ "$(settings_py check 2>/dev/null)" = have ]; then
    echo "warning: settings.json has our hook command but no install record: left as is" >&2
  fi
fi

if [ -f "$SETTINGS" ] && [ "$(statusline_py check 2>/dev/null)" = have ]; then
  if backup "$SETTINGS" && [ "$(statusline_py remove)" = removed ]; then echo "removed statusLine from settings.json"
  else err "could not edit $SETTINGS" statusline; fi
fi

if [ -f "$CTX" ] && grep -qxF -- "$LINE" "$CTX"; then
  if ctx_edit remove; then echo "restored context.sh"; else err "could not edit $CTX" context.sh; fi
fi

if [ -L "$BIN" ] && ours "$BIN"; then
  if rm "$BIN"; then echo "removed $BIN"; restore .local/bin/telegram-router "$BIN" || true
  else err "could not remove $BIN" cli-link; fi
fi

[ ${#failed[@]} -eq 0 ] || { echo "uninstall incomplete, failed: ${failed[*]}" >&2; exit 1; }
