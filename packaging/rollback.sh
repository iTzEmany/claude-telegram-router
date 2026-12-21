#!/usr/bin/env bash
# One-command rollback of switch.sh: put the official `ctg` alias back, then disable and stop the router (disable, or the
# unit would restart at login and fight the official plugin). Idempotent. The hook serves both modes.
set -euo pipefail
# shellcheck source=packaging/lib.sh
. "$(dirname "$(readlink -f "$0")")/lib.sh"

die() { echo "error: $*" >&2; exit 1; }
HERE="bash $PKG/rollback.sh"
sw=0
[ -f "$BASHRC" ] && bashrc_switched && sw=1
if [ "$sw" = 1 ]; then
  can_create "$BKROOT" || die "cannot create or write $BKROOT: nothing changed. Fix the permissions and rerun: $HERE"
  bashrc_writable || die "$BASHRC is not writable: nothing changed. Fix it and rerun: $HERE"
  backup "$BASHRC"
  if ! bashrc_edit back; then
    die "could not edit $BASHRC: unchanged (backup in $BK), the router is still enabled. Rerun: $HERE"
  fi
  note "bashrc rolled back"
  echo "restored the official ctg alias in $BASHRC (backup in $BK)"
fi
remove_desktop
if ! command -v systemctl >/dev/null; then
  die "systemctl not found: .bashrc is restored, the router may still run. Stop it by hand: systemctl --user disable --now telegram-router"
fi
systemctl --user disable --now telegram-router || die ".bashrc is restored but the router is still enabled or running. Fix with: systemctl --user disable --now telegram-router"
echo "apri una nuova shell (o \`source ~/.bashrc\`)"
[ "$DESK_FAIL" = 0 ] || die "a tray or launcher .desktop copy could not be removed (see the warnings above)"
