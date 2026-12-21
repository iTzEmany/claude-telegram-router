#!/usr/bin/env bash
telegram_line() { # like channel_attivo(): an ancestor's command line has --channels
  local p=$PPID
  while [ "${p:-0}" -gt 1 ]; do
    tr '\0' ' ' <"/proc/$p/cmdline" 2>/dev/null | grep -q -- '--channels' && { echo "📡 Telegram: attivo"; return; }
    p=$(sed 's/.*) //' "/proc/$p/stat" 2>/dev/null | cut -d' ' -f2)
  done
  echo "📡 Telegram: non collegato (session started without ctg)"
}

case ${1:-} in
start) telegram_line ;;
esac
