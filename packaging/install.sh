#!/usr/bin/env bash
# Installs the telegram-router pieces under $HOME (hook symlink, settings entry, context.sh line, CLI symlink).
# Everything is checked first (exit 1, nothing changed); each touched file is backed up; idempotent. Undo: uninstall.sh.
set -euo pipefail
# shellcheck source=packaging/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

die() { echo "error: $*" >&2; exit 1; }

# ---- preflight: no write below this block until every check passed
case $REPO in *[[:space:]%\'\"\$\\\&\;\`]*) die "repo path '$REPO' contains a space, %, quote, \$, backslash, & ; or backquote: unsafe in the unit and the alias, move the checkout" ;; esac
{ [ ! -e "$UNIT" ] && [ ! -L "$UNIT" ]; } || [ -f "$UNIT" ] || die "$UNIT exists and is not a regular file"
for d in "$C/hooks" "$HOME/.local/bin" "$BKROOT"; do can_create "$d" || die "cannot create or write $d"; done
can_create "$(dirname "$UNIT")" || die "cannot create or write $(dirname "$UNIT")"
UNIT_TEXT=$(<"$PKG/telegram-router.service")
UNIT_TEXT=${UNIT_TEXT//@REPO@/"$REPO"}
can_create "$STAGE" || die "cannot create or write $STAGE"
for f in telegram-router-tray.desktop telegram-router.desktop; do
  { [ ! -e "$STAGE/$f" ] && [ ! -L "$STAGE/$f" ]; } || [ -f "$STAGE/$f" ] || die "$STAGE/$f exists and is not a regular file"
done
do_settings=0 do_ctx=0 do_sl=0 do_ag=0
if [ -f "$SETTINGS" ]; then
  st=$(settings_py check) || exit 1 # settings_edit.py printed the reason
  if [ "$st" = add ]; then
    real=$(readlink -f "$SETTINGS")
    [ -w "$real" ] && [ -w "$(dirname "$real")" ] || die "$SETTINGS is not writable"
    do_settings=1
  fi
  ag=$(agents_py check) || exit 1
  if [ "$ag" = add ]; then
    real=$(readlink -f "$SETTINGS")
    [ -w "$real" ] && [ -w "$(dirname "$real")" ] || die "$SETTINGS is not writable"
    do_ag=1
  fi
  sl=$(statusline_py check) || exit 1
  case $sl in
    add) do_sl=1 ;;
    stale) do_sl=1; echo "note: replacing the statusLine of a moved checkout in $SETTINGS" >&2 ;;
    foreign)
      echo "warning: $SETTINGS already has a statusLine that is not ours: left as is. For the router stats add by hand:" >&2
      echo "  \"statusLine\": {\"type\": \"command\", \"command\": \"$SL_CMD\"}" >&2 ;;
  esac
else
  echo "warning: $SETTINGS not found, skipped" >&2
fi
if [ -f "$CTX" ]; then
  if ctx_has_marker; then :
  elif grep -Eq "$HEADER_RE" "$CTX"; then
    real=$(readlink -f "$CTX")
    [ -w "$real" ] && [ -w "$(dirname "$real")" ] || die "$CTX is not writable"
    do_ctx=1
  else
    echo "warning: multi-line telegram_line() header not found in $CTX, skipped" >&2
  fi
else
  echo "warning: $CTX not found, skipped" >&2
fi

# ---- changes
changed=0
link() { # $1 target, $2 link path
  [ "$(readlink "$2" 2>/dev/null)" = "$1" ] && return 0
  mkdir -p "$(dirname "$2")"
  if [ -L "$2" ]; then
    start_backup
    note "replaced-symlink ${2#"$HOME"/} -> $(readlink "$2")"
  elif [ -e "$2" ]; then
    backup "$2"
  fi
  ln -sfn "$1" "$2"
  changed=1
  echo "linked $2"
}

link "$REPO/hooks/telegram-mirror.py" "$HOOK"

if [ "$do_settings" = 1 ]; then
  backup "$SETTINGS"
  res=$(settings_py add) || die "settings edit failed (backup in $BK)"
  note "settings entry=1 ${res#added }"
  changed=1
  echo "added UserPromptSubmit hook to settings.json"
fi

if [ "$do_ag" = 1 ]; then
  [ "$do_settings" = 1 ] || backup "$SETTINGS"
  res=$(agents_py add) || die "SubagentStart/SubagentStop/PreToolUse/PermissionRequest/Stop/PostToolUse edit failed (backup in $BK)"
  note "settings-agents ${res#added }"
  changed=1
  echo "added SubagentStart/SubagentStop/PreToolUse/PermissionRequest(AskUserQuestion)/Stop/PostToolUse hooks to settings.json"
fi

if [ "$do_sl" = 1 ]; then
  { [ "$do_settings" = 1 ] || [ "$do_ag" = 1 ]; } || backup "$SETTINGS"  # one backup per run: the hook edit above already made it
  case $(statusline_py add) in added | replaced) ;; *) false ;; esac || die "statusLine edit failed (backup in $BK)"
  note "statusline 1"
  changed=1
  echo "added statusLine to settings.json"
fi

if [ "$do_ctx" = 1 ]; then
  backup "$CTX"
  ctx_edit add
  note "ctxline $LINE"
  changed=1
  echo "patched context.sh"
fi

link "$REPO/bin/telegram-router" "$BIN"

# The unit is installed but never enabled or started: enabling is the switch (switch.sh).
if [ "$(cat "$UNIT" 2>/dev/null)" != "$UNIT_TEXT" ]; then
  [ -e "$UNIT" ] && backup "$UNIT"
  mkdir -p "$(dirname "$UNIT")"
  tmp=$(mktemp "$(dirname "$UNIT")/.unit.XXXXXX")
  TMPS+=("$tmp")
  printf '%s\n' "$UNIT_TEXT" >"$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$UNIT"
  start_backup
  note "unit $UNIT"
  changed=1
  echo "installed $UNIT"
  if command -v systemctl >/dev/null; then systemctl --user daemon-reload || echo "warning: systemctl --user daemon-reload failed" >&2
  else echo "warning: systemctl not found: run daemon-reload by hand" >&2; fi
fi

# The tray and launcher entries are only staged here: switch.sh activates them.
for f in telegram-router-tray.desktop telegram-router.desktop; do
  text=$(<"$PKG/$f")
  text=${text//@REPO@/"$REPO"}
  [ "$(cat "$STAGE/$f" 2>/dev/null)" != "$text" ] || continue
  if [ -e "$STAGE/$f" ] && ! ours_desktop "$STAGE/$f"; then backup "$STAGE/$f" || die "could not back up $STAGE/$f, left as is"; fi
  mkdir -p "$STAGE"
  tmp=$(mktemp "$STAGE/.desk.XXXXXX")
  TMPS+=("$tmp")
  printf '%s\n' "$text" >"$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$STAGE/$f"
  start_backup
  note "staged $STAGE/$f"
  changed=1
  echo "staged $STAGE/$f"
done

[ "$changed" = 1 ] && echo "done${BK:+, backup in $BK}" || echo "nothing to do"
