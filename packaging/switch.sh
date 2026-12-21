#!/usr/bin/env bash
# The switch-over (D-76): point the `ctg` alias in ~/.bashrc at bin/ctg, then enable the router unit.
# Preflight first (exit 1, nothing changed); .bashrc is backed up with a manifest and put back if enable fails; idempotent.
# Undo: rollback.sh.
set -euo pipefail
# shellcheck source=packaging/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

die() { echo "error: $*" >&2; exit 1; }
STATE="$C/channels/telegram"

# ---- preflight (existence checks only: the token file is never read)
[ -f "$STATE/router.json" ] || die "$STATE/router.json missing: run 'telegram-router setup' against the real state dir first"
[ -e "$STATE/.env" ] || die "$STATE/.env missing: the bot token is not configured"
command -v systemctl >/dev/null || die "systemctl not found"
systemctl --user show-environment >/dev/null 2>&1 || die "systemctl --user is not available in this session"
[ -f "$UNIT" ] || die "$UNIT missing: run packaging/install.sh first"
grep -qxF "ExecStart=$REPO/bin/telegram-router run" "$UNIT" || die "$UNIT does not start $REPO/bin/telegram-router: run packaging/install.sh from this checkout"
case $REPO in *"'"*) die "repo path contains a single quote: add the alias by hand" ;; esac
can_create "$BKROOT" || die "cannot create or write $BKROOT"
[ "$(readlink "$HOOK" 2>/dev/null)" = "$REPO/hooks/telegram-mirror.py" ] || echo "warning: $HOOK is not linked to this checkout: run packaging/install.sh" >&2
[ "$(readlink "$BIN" 2>/dev/null)" = "$REPO/bin/telegram-router" ] || echo "warning: $BIN is not linked to this checkout: run packaging/install.sh" >&2
[ -f "$BASHRC" ] || die "$BASHRC not found: add this line by hand: $NEW_ALIAS"
if ! bashrc_switched; then
  act=$(grep -nE "$ACTIVE_RE" "$BASHRC" || true)
  [ -n "$act" ] || die "no 'alias ctg=' line in $BASHRC: add this line by hand: $NEW_ALIAS"
  [ "$(printf '%s\n' "$act" | wc -l)" -eq 1 ] || die "more than one active 'alias ctg=' line in $BASHRC, edit by hand and leave only the official one:
$act"
  printf '%s\n' "$act" | grep -q 'plugin:telegram@claude-plugins-official' || die "the active ctg line is not the official one, edit by hand: $act"
  ! printf '%s\n' "$act" | grep -qE ';|&&|\|' || die "the official ctg line is chained with other commands, edit it by hand to this alias: $NEW_ALIAS
$act"
  bashrc_writable || die "$BASHRC is not writable"
fi

# ---- changes: .bashrc first, enable last (a failed enable puts .bashrc back)
swapped=0
if bashrc_switched; then
  echo "ctg alias already switched"
else
  backup "$BASHRC"
  bashrc_edit fwd
  note "bashrc switched"
  swapped=1
  echo "switched ctg alias in $BASHRC (backup in $BK)"
fi
if ! systemctl --user enable --now telegram-router; then
  if [ "$swapped" = 1 ]; then
    bashrc_restore "$BK/.bashrc" && echo "restored $BASHRC from $BK" >&2 ||
      echo "error: could not restore $BASHRC: copy $BK/.bashrc back by hand" >&2
  fi
  die "could not enable telegram-router: the router is not running, ctg still uses the official plugin. Check 'systemctl --user status telegram-router', then rerun packaging/switch.sh"
fi
echo "done: open a new shell (or 'source ~/.bashrc') so 'ctg' uses the router"

# ---- tray, app-grid entry and desktop launcher (D-105): best effort, never fails the switch
activate() { # $1 staged file, $2 destination, $3 "x" for the desktop copy (executable, trusted)
  local tmp
  if cmp -s "$1" "$2" && { [ -z "${3:-}" ] || [ -x "$2" ]; }; then :
  else
    if [ -e "$2" ] || [ -L "$2" ]; then
      { [ -f "$2" ] || [ -L "$2" ]; } && [ ! -d "$2" ] || { echo "$2 is not a regular file" >&2; return 1; }
      ours_desktop "$2" || backup "$2" || { echo "could not back up $2" >&2; return 1; }
    fi
    mkdir -p "$(dirname "$2")" && tmp=$(mktemp "$(dirname "$2")/.desk.XXXXXX") || return 1
    TMPS+=("$tmp")
    cp "$1" "$tmp" && chmod "$([ -n "${3:-}" ] && echo 755 || echo 644)" "$tmp" && mv -f "$tmp" "$2" || return 1
    start_backup
    note "desktop ${2#"$HOME"/}"
    echo "installed $2"
  fi
  if [ -n "${3:-}" ] && command -v gio >/dev/null; then gio set "$2" metadata::trusted true 2>/dev/null || true; fi
}
# the tray needs system GTK bindings: warn only
"${TRAY_PY:-/usr/bin/python3}" -c 'import gi; gi.require_version("AyatanaAppIndicator3","0.1"); from gi.repository import AyatanaAppIndicator3' >/dev/null 2>&1 ||
  echo "warning: tray non disponibile: installa python3-gi e gir1.2-ayatanaappindicator3-0.1 (apt install)" >&2
if [ -f "$STAGE/telegram-router-tray.desktop" ] && [ -f "$STAGE/telegram-router.desktop" ]; then
  activate "$STAGE/telegram-router-tray.desktop" "$AUTOSTART" || echo "warning: NOT installed: $AUTOSTART (left as is)" >&2
  activate "$STAGE/telegram-router.desktop" "$APPENTRY" || echo "warning: NOT installed: $APPENTRY (left as is)" >&2
  dd=$(desktop_dir)
  if [ -n "$dd" ] && [ -d "$dd" ]; then
    activate "$STAGE/telegram-router.desktop" "$dd/telegram-router.desktop" x || echo "warning: NOT installed: the desktop launcher (left as is)" >&2
  else
    echo "note: no desktop directory, launcher not placed on the desktop"
  fi
  if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then # single instance: a second start is harmless
    setsid -f /usr/bin/python3 "$REPO/packaging/tray.py" >/dev/null 2>&1 || echo "warning: could not start the tray" >&2
  fi
else
  echo "warning: staged tray entries missing: run packaging/install.sh, then rerun switch.sh" >&2
fi
