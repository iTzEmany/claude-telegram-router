# Shared by install.sh, uninstall.sh, switch.sh and rollback.sh (sourced). Never touches anything outside $HOME.
[ -n "${HOME:-}" ] || { echo "refusing: HOME is unset" >&2; exit 1; }
HOME=$(realpath -- "$HOME" 2>/dev/null) && [ -d "$HOME" ] && [ "$HOME" != "/" ] || { echo "refusing: HOME is not a real directory other than /" >&2; exit 1; }
export HOME
PKG=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
REPO=$(dirname "$PKG")
C="$HOME/.claude"
BKROOT="$C/backups/telegram-router"
HOOK="$C/hooks/telegram-mirror.py"
SETTINGS="$C/settings.json"
CTX="$C/scripts/context.sh"
BIN="$HOME/.local/bin/telegram-router"
UNIT="$HOME/.config/systemd/user/telegram-router.service"
BASHRC="$HOME/.bashrc"
under_home() { # normalised $1 if it is strictly below $HOME (no .., no trailing slash, not $HOME itself)
  local p
  p=$(realpath -m -- "${1:-}" 2>/dev/null) || return 1
  case $p in "$HOME"/*) echo "$p" ;; *) return 1 ;; esac
}
xdg() { under_home "${1:-}" || echo "$2"; } # an XDG dir outside $HOME is ignored
DATA=$(xdg "${XDG_DATA_HOME:-}" "$HOME/.local/share")
STAGE="$DATA/telegram-router" # rendered .desktop files, not active until switch.sh copies them
AUTOSTART="$(xdg "${XDG_CONFIG_HOME:-}" "$HOME/.config")/autostart/telegram-router-tray.desktop"
APPENTRY="$DATA/applications/telegram-router.desktop"
MARK='# telegram-router'
LINE='  l=$("$HOME/.local/bin/telegram-router" status --line 2>/dev/null) && [ -n "$l" ] && { echo "$l"; return; } '"$MARK"
HEADER_RE='^telegram_line\(\) \{[[:space:]]*(#.*)?$' # a one-line `telegram_line() { ...; }` does not match

TMPS=()
trap '[ ${#TMPS[@]} -eq 0 ] || rm -f "${TMPS[@]}"' EXIT

SL_CMD="$REPO/hooks/tgrouter-statusline.py"
statusline_py() { python3 -I "$PKG/settings_edit.py" "sl-$1" "$SETTINGS" "$SL_CMD"; } # $1: check | add | remove
agents_py() { python3 -I "$PKG/settings_edit.py" "ag-$1" "$SETTINGS" "$HOOK" "${@:2}"; } # SubagentStart/SubagentStop/PreToolUse/PermissionRequest/Stop/PostToolUse entries: check | add | remove [HOOKS_CREATED [KEEP_EVENT...]]
settings_py() { python3 -I "$PKG/settings_edit.py" "$1" "$SETTINGS" "$HOOK" "${@:2}"; }

# Edits context.sh in place (follows a symlink): tmp next to the real file, same mode, atomic rename. $1: add | remove
ctx_edit() {
  local real tmp
  real=$(readlink -f "$CTX")
  tmp=$(mktemp "$(dirname "$real")/.ctx.XXXXXX")
  TMPS+=("$tmp")
  chmod --reference="$real" "$tmp"
  if [ "$1" = add ]; then
    L=$LINE awk '{print} !d && /^telegram_line\(\) \{/ {print ENVIRON["L"]; d=1}' "$real" >"$tmp"
  else
    L=$LINE awk '$0 == ENVIRON["L"] {next} {print}' "$real" >"$tmp"
  fi
  mv "$tmp" "$real"
}
ctx_has_marker() { grep -q -- "$MARK\$" "$CTX"; }

# ---- backup dir + manifest (created on the first change of a run)
BK=""
note() { echo "$*" >>"$BK/manifest.txt"; }
start_backup() {
  [ -n "$BK" ] && return 0
  BK="$BKROOT/$(date -u +%Y%m%dT%H%M%SZ)-$$"
  mkdir -p "$BK"
}
backup() { # $1 logical path under $HOME; copies the content it resolves to (never a symlink)
  start_backup
  local rel=${1#"$HOME"/}
  mkdir -p "$BK/$(dirname "$rel")" && cp -pL "$1" "$BK/$rel" || return 1
  note "changed $rel"
}

can_create() { # the nearest existing ancestor of $1 is a writable directory
  local d=$1
  while [ ! -e "$d" ] && [ ! -L "$d" ]; do d=$(dirname "$d"); done
  [ -d "$d" ] && [ -w "$d" ]
}
# ExecStart of a unit written by install.sh (any checkout): .../bin/telegram-router run
UNIT_OURS_RE='^ExecStart=.*/bin/telegram-router run$'
unit_is_ours() { grep -Eq "$UNIT_OURS_RE" "$1" 2>/dev/null; }

# ---- ~/.bashrc ctg alias: official line <-> "commented official + ours" (R-36). Our line is told by its tag, not its path.
TAG_OFF="$MARK: official"
NEW_ALIAS="alias ctg='$REPO/bin/ctg' $MARK"
ACTIVE_RE='^[[:space:]]*alias[[:space:]]+ctg='
OURS_RE="$ACTIVE_RE.* $MARK\$"
bashrc_switched() { grep -Eq "$OURS_RE" "$BASHRC"; }
bashrc_writable() { local real; real=$(readlink -f "$BASHRC"); [ -w "$real" ] && [ -w "$(dirname "$real")" ]; }
# $1: fwd (official -> commented official + ours) | back (undo). In place, follows a symlink, atomic.
bashrc_edit() {
  local real tmp
  real=$(readlink -f "$BASHRC")
  tmp=$(mktemp "$(dirname "$real")/.bashrc.XXXXXX")
  TMPS+=("$tmp")
  chmod --reference="$real" "$tmp"
  if [ "$1" = fwd ]; then
    N=$NEW_ALIAS T=$TAG_OFF A=$ACTIVE_RE awk '!d && $0 ~ ENVIRON["A"] && /plugin:telegram@claude-plugins-official/ {print "# " $0 " " ENVIRON["T"]; print ENVIRON["N"]; d=1; next} {print}' "$real" >"$tmp"
  else
    O=$OURS_RE T=$TAG_OFF awk '$0 ~ ENVIRON["O"] {next}
      /^# alias ctg=/ && (sfx = " " ENVIRON["T"]) && substr($0, length($0) - length(sfx) + 1) == sfx {sub(/^# /, ""); $0 = substr($0, 1, length($0) - length(sfx))}
      {print}' "$real" >"$tmp"
  fi
  # awk always ends the last line with a newline: keep a missing one missing (byte-identical restore)
  [ -z "$(tail -c1 "$real")" ] || truncate -s -1 "$tmp"
  mv "$tmp" "$real"
}
# put the backed-up content ($1) back into .bashrc (atomic, keeps a symlink)
bashrc_restore() {
  local real tmp
  real=$(readlink -f "$BASHRC")
  tmp=$(mktemp "$(dirname "$real")/.bashrc.XXXXXX")
  TMPS+=("$tmp")
  cp -p "$1" "$tmp" && mv "$tmp" "$real"
}

# ---- tray autostart entry, app-grid entry and desktop launcher (D-105): staged by install.sh, activated by switch.sh
desktop_dir() { # empty when unknown or outside $HOME
  local d
  d=$(xdg-user-dir DESKTOP 2>/dev/null) || d=
  [ -n "$d" ] || d="$HOME/Desktop"
  under_home "$d" || true
}
desk_entries() { # the active copies: autostart, app grid, desktop (last one only if the dir is known)
  local d
  echo "$AUTOSTART"; echo "$APPENTRY"
  d=$(desktop_dir)
  [ -z "$d" ] || echo "$d/telegram-router.desktop"
}
# ours = carries the fixed marker line of our templates (never "byte-equal to today's render": the checkout may have moved)
DESK_MARK='X-Telegram-Router-Managed=true'
ours_desktop() { grep -qxF -- "$DESK_MARK" "$1" 2>/dev/null; }
restore() { # $1 relative path, $2 destination; newest backup holding a regular file
  local b f
  [ -e "$2" ] || [ -L "$2" ] && return 1 # never copy through whatever is there now
  for b in $(ls -r "$BKROOT" 2>/dev/null); do
    f="$BKROOT/$b/$1"
    if [ -f "$f" ] && [ ! -L "$f" ] && ! ours_desktop "$f"; then cp -p "$f" "$2" && { echo "restored $2 from $b"; return 0; }; fi
  done
  return 1
}
stop_tray() { # over D-Bus (Gtk.Application action "quit"), best effort
  command -v gdbus >/dev/null || return 0
  timeout 3 gdbus call --session --dest local.telegram_router.Tray --object-path /local/telegram_router/Tray \
    --method org.gtk.Actions.Activate quit '[]' '{}' >/dev/null 2>&1 || true
}
remove_desktop() { # stop the tray, delete our active copies, put back what they replaced
  local f
  DESK_FAIL=0
  stop_tray
  while read -r f; do
    { [ -f "$f" ] && ours_desktop "$f"; } || continue
    if rm "$f"; then echo "removed $f"; restore "${f#"$HOME"/}" "$f" || true
    else echo "warning: could not remove $f: remove it by hand" >&2; DESK_FAIL=1; fi
  done < <(desk_entries)
  rmdir "$(dirname "$AUTOSTART")" "$(dirname "$APPENTRY")" 2>/dev/null || true # only if we left them empty
}
