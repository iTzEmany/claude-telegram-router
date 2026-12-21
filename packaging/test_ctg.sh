#!/usr/bin/env bash
# Pure-helper tests for bin/ctg (no real tmux).
set -euo pipefail
cd "$(dirname "$0")/.."
taken=""
tmux() { case " $taken " in *" ${*: -1} "*) return 0 ;; *) return 1 ;; esac; }
bun() { echo "bun must not run" >&2; exit 1; }
CTG_SOURCE_ONLY=1 source bin/ctg
fail=0
eq() { [ "$1" = "$2" ] || { echo "FAIL: got '$1', want '$2'" >&2; fail=1; }; }
eq "$(ctg_project_name /x/my.proj:x)" "my_proj_x"
eq "$(ctg_project_name /x/ok-Name_1)" "ok-Name_1"
eq "$(ctg_session_name p)" "ctg-p-1"
taken="=ctg-p-1 =ctg-p-2"
eq "$(ctg_session_name p)" "ctg-p-3"
eq "$(ctg_topic_name /x/my.proj:x ctg-my_proj_x-1)" "my.proj:x"
eq "$(ctg_topic_name '/x/my proj' ctg-my_proj-3)" "my proj 3"
eq "$(ctg_topic_name / ctg-chat-1)" "chat"
long=$(printf 'a%.0s' $(seq 130))
eq "$(ctg_topic_name "/x/$long" ctg-a-12 | wc -m)" 128

# ctg_ensure_router
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
export XDG_RUNTIME_DIR=$d
sock=$d/telegram-router.sock
calls=""
mk=1
en=0
systemctl() { [ "$2" != is-enabled ] || return $((1 - en)); calls="$calls $*"; [ "$mk" = 1 ] && python3 -c "import socket;socket.socket(socket.AF_UNIX).bind('$sock')"; return 0; }
python3 -c "import socket;socket.socket(socket.AF_UNIX).bind('$sock')"
ctg_ensure_router; eq "$?:$calls" "0:"
rm -f "$sock"
ctg_ensure_router; eq "$?:$calls" "0:" # not enabled: never started, no error
en=1
ctg_ensure_router; eq "$?:$calls" "0: --user start telegram-router"
rm -f "$sock"; mk=0
SECONDS=0
err=$(ctg_ensure_router 2>&1) && rc=0 || rc=$?
eq "$rc" 1
case "$err" in "ctg: il router Telegram non è attivo"*) ;; *) echo "FAIL: error '$err'" >&2; fail=1 ;; esac
[ "$SECONDS" -le 7 ] || { echo "FAIL: too slow" >&2; fail=1; }
[ "$fail" = 0 ] && echo "test_ctg ok"
exit "$fail"
