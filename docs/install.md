# Install guide

For Linux. Commands are run from the repository root unless noted. The bot's messages and the setup prompts are in Italian.

## Prerequisites

- Linux with a systemd user session (`systemctl --user` works).
- [Bun](https://bun.sh), tmux, Python 3 at `/usr/bin/python3`, git, and Claude Code (`claude`) on your `PATH`. The service looks for `bun` in `~/.bun/bin`, `/usr/local/bin`, `/usr/bin` and `/bin` only. Tested versions are in [stack](stack.md) and [gotchas](gotchas.md).
- A Telegram account.
- Optional: `python3-gi` for `/schermo` (screenshot, through the desktop portal) and the pre-suspend alert; `python3-gi` plus `gir1.2-ayatanaappindicator3-0.1` for the tray indicator.

```bash
sudo apt install python3-gi gir1.2-ayatanaappindicator3-0.1   # optional, Debian/Ubuntu
```

## 1. Get the code

Everything runs from the checkout, so clone it where it can stay. The path must not contain spaces, `%`, quotes, `$`, backslashes, `&`, `;` or backquotes.

```bash
git clone https://github.com/iTzEmany/claude-telegram-router.git ~/claude-telegram-router
cd ~/claude-telegram-router
bun install --frozen-lockfile
```

## 2. Create the bot and the group

1. In Telegram, talk to [@BotFather](https://t.me/BotFather), send `/newbot` and keep the token. Use a bot that nothing else is polling.
2. Create a private group with only you in it, and enable **Topics** in its settings (this makes it a supergroup).
3. Add the bot as an administrator with the rights to manage topics, delete messages and pin messages. In your own admin settings, leave "Remain anonymous" off.

If the bot does not see plain messages in topics, turn its privacy mode off in BotFather.

## 3. Store the token

Replace `PASTE_TOKEN_HERE` in the second command. The router refuses a token file that others can read.

```bash
mkdir -p ~/.claude/channels/telegram
(umask 077; echo 'TELEGRAM_BOT_TOKEN=PASTE_TOKEN_HERE' > ~/.claude/channels/telegram/.env)
chmod 600 ~/.claude/channels/telegram/.env
```

(To keep the token out of your shell history, create the file with an editor instead.)

## 4. Configure

```bash
bin/telegram-router setup
```

Within 5 minutes, send `/setup` in the group's General topic. Then answer `s` (yes) to confirm the owner and the group shown. Setup writes `access.json` (your user id, the only one the bot listens to) and `router.json` next to the token. Running it again keeps your other `router.json` settings.

## 5. Install

`install.sh` edits `~/.claude/settings.json` only if it exists:

```bash
[ -f ~/.claude/settings.json ] || { mkdir -p ~/.claude && echo '{}' > ~/.claude/settings.json; }
bash packaging/install.sh
```

It checks everything first, backs up each file it changes under `~/.claude/backups/telegram-router/`, and can be run again. It:

- links `~/.claude/hooks/telegram-mirror.py` and `~/.local/bin/telegram-router` to the checkout;
- adds hooks to `settings.json` for `UserPromptSubmit`, `SubagentStart`, `SubagentStop`, `PreToolUse` and `PermissionRequest` (the last two only for `AskUserQuestion`), `Stop` and `PostToolUse` (they send Claude's replies to Telegram; the hook does nothing in chats not started with this channel or the official Telegram plugin);
- adds a `statusLine` (cost, tokens, context). A `statusLine` of your own is left alone, and the line to add by hand is printed;
- installs the systemd user unit, without enabling it, and prepares the tray and launcher `.desktop` files.

A warning that `~/.claude/scripts/context.sh` was not found is expected: that file is an optional personal script.

## 6. The `ctg` alias and the service

`ctg` is the command that starts a Claude Code chat connected to the router. **If you never used the official Telegram plugin, add the alias yourself first.** `switch.sh` refuses to run without an `alias ctg=` line. The trailing `# telegram-router` is required: it is how the scripts recognise their line.

```bash
echo "alias ctg='$PWD/bin/ctg' # telegram-router" >> ~/.bashrc
```

Then enable and start the router (this also installs the tray and launcher entries), and open a new shell:

```bash
bash packaging/switch.sh
source ~/.bashrc
```

`switch.sh` uses `~/.claude/channels/telegram` and `~/.bashrc`. With another shell, run `systemctl --user enable --now telegram-router` yourself and define the alias in your shell's own file.

### Coming from the official Telegram plugin

Do not add the alias. Close every chat that uses the official plugin (it would compete for the bot's updates). If `~/.bashrc` has exactly one active `alias ctg=` line, containing `plugin:telegram@claude-plugins-official` and not chained with `;`, `&&` or `|`, `switch.sh` comments it out and adds the new one; otherwise it stops and says what to edit. The token and `access.json` in `~/.claude/channels/telegram` are reused; you still run `setup` to create `router.json`.

## 7. Check

```bash
systemctl --user is-active telegram-router
journalctl --user -u telegram-router -n 20 --no-pager
telegram-router status
```

(If `~/.local/bin` is not on your `PATH`, use `bin/telegram-router`.) Then run `ctg` in a project and check that:

- the chat opens its own topic in the group (arguments of `ctg` are passed to `claude`);
- a message sent in the topic reaches the chat;
- Claude's answer appears in the topic and rings when the turn ends;
- permission buttons work;
- a question Claude asks (AskUserQuestion) can be answered from the topic;
- `/sessions` lists the open chats;
- the pinned stats message updates after a turn.

`ctg` runs inside tmux (`tmux -L ctg`): `Ctrl-b d` detaches and leaves the chat running.

## `router.json`

In `~/.claude/channels/telegram/router.json`. Restart after editing: `systemctl --user restart telegram-router`.

| Key | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `groupChatId` | written by setup | negative integer (required) | the group the bot serves |
| `allowRawInput` | `true` | boolean | allow `> text` lines to be typed into the terminal |
| `transcribeCmd` | `~/.local/share/trascrivi/trascrivi.sh` | non-empty string, `~` expanded | voice transcription command |
| `presenceMinutes` | `5` | integer 0–60 | after a prompt typed in the terminal, that chat's final messages are silent for this long (0 = off) |
| `costCapChatUsd` | none | positive number | spending warning per chat, list price |
| `costCapDayUsd` | none | positive number | spending warning per day, list price |
| `inboxMaxMB` | `500` | integer 10–10000 | size cap of the received files |
| `fileRoots` | `[]` | absolute paths or `~/…` | extra folders `/file` may read |

`TELEGRAM_ROUTER_STATE_DIR` (absolute path) moves the state folder for the CLI and the router. The service and `switch.sh` use the default.

## Voice messages (optional)

No transcriber is included. `transcribeCmd` is an executable run as `<command> <audio-file>` (no shell, one at a time):

- print the text on standard output and exit 0;
- a non-zero exit, empty output or more than 120 seconds counts as a failure; the chat then receives the path of the audio file instead of the text.

Audio over 20 MB is not downloaded.

## Rollback

Close the `ctg` chats, then:

```bash
bash packaging/rollback.sh
```

It removes the `ctg` alias added above (or restores the official plugin's one), stops the tray, removes the `.desktop` copies, and disables and stops the service. Open a new shell afterwards. Safe to run twice.

## Uninstall

```bash
bash packaging/uninstall.sh
```

It does what rollback does and also removes the unit, the links, the status line and the `settings.json` entries that `install.sh` added. If you had your own `telegram-mirror.py` (a file or a link) before installing, it is put back, and the `Stop` and `PostToolUse` entries you already had for it stay. A link that no longer resolves is not put back. The token and state in `~/.claude/channels/telegram` and the backups stay.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `setup` says the router is running | `systemctl --user stop telegram-router`, then rerun |
| `setup` receives no `/setup` | send it in General, not anonymously; the bot must be in the group; nothing else may be polling the bot |
| `is accessible by others` | `chmod 600` on the `.env` file |
| 409 errors in the log | another program polls the same bot (often an open official-plugin chat): close it |
| Replies never arrive in the topic | the `Stop` and `PostToolUse` hooks in `~/.claude/settings.json` must run `telegram-mirror.py`; `bash packaging/install.sh` adds missing ones |
| The service does not start | `journalctl --user -u telegram-router -n 50`; `bun` must be in one of the unit's `PATH` folders |
| `ctg` asks to confirm a development-channel warning | confirm it by hand; `bun` was not found by `ctg` or the warning was not recognised |
| `switch.sh` refuses | it prints the missing precondition and changes nothing |
| No tray icon | install the optional packages above; on GNOME an AppIndicator extension is needed |
