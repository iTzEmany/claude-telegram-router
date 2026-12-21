#!/usr/bin/env bash
# Completion criterion (R-36): on a fixture .bashrc, switch changes exactly one active ctg line, rollback restores it
# byte for byte and disables the unit. Temp HOME and a fake systemctl only.
set -euo pipefail
here=$(dirname "$(readlink -f "$0")")
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export HOME="$T/home"
mkdir -p "$HOME/.claude/channels/telegram" "$T/bin"
printf '#!/bin/sh\necho "$*" >>"%s/calls"\n' "$T" >"$T/bin/systemctl"
chmod +x "$T/bin/systemctl"
export PATH="$T/bin:$PATH"
: >"$HOME/.claude/channels/telegram/router.json"
: >"$HOME/.claude/channels/telegram/.env"
cat >"$HOME/.bashrc" <<'RC'
export A=1
alias ctg='claude --settings '"'"'{"enabledPlugins":{"telegram@claude-plugins-official":true}}'"'"' --channels plugin:telegram@claude-plugins-official'
alias ll='ls -l'
RC
cp "$HOME/.bashrc" "$T/orig"
fail=0
ok() { [ "$1" = "$2" ] || { echo "FAIL: $3 (got '$1', want '$2')" >&2; fail=1; }; }
active() { grep -c '^alias ctg=' "$HOME/.bashrc" || true; }

bash "$here/install.sh" >/dev/null
bash "$here/switch.sh" >/dev/null
ok "$(active)" 1 "one active ctg line after switch"
ok "$(diff "$T/orig" "$HOME/.bashrc" | grep -c '^>')" 2 "two lines added (commented official + ours)"
ok "$(diff "$T/orig" "$HOME/.bashrc" | grep -c '^<')" 1 "one line replaced"
grep -qF -- "# telegram-router: official" "$HOME/.bashrc" || { echo "FAIL: official line not kept commented" >&2; fail=1; }
grep -qx "alias ctg='$(dirname "$here")/bin/ctg' # telegram-router" "$HOME/.bashrc" || { echo "FAIL: our alias missing" >&2; fail=1; }
bash "$here/rollback.sh" >/dev/null
cmp -s "$T/orig" "$HOME/.bashrc" || { echo "FAIL: rollback not byte-identical" >&2; fail=1; }
grep -qx -- '--user disable --now telegram-router' "$T/calls" || { echo "FAIL: rollback did not disable --now" >&2; fail=1; }
[ "$fail" = 0 ] && echo "test_ctg_lines ok"
exit "$fail"
