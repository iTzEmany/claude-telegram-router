<div align="center">

# claude-telegram-router

**Run several Claude Code chats at once. Follow and steer each one from its own Telegram topic.**

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Platform: Linux](https://img.shields.io/badge/platform-Linux-informational)
![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-black)
![Claude Code channel](https://img.shields.io/badge/Claude%20Code-channel%20plugin-d97757)

[Quick start](#quick-start) · [What you can do](#what-you-can-do) · [How it works](#how-it-works) · [Security](#security) · [Docs](#documentation)

<img src="docs/assets/hero.png" width="900" alt="Three phone screens: a Telegram group with one topic per Claude Code chat, a permission request with Allow and Deny buttons, and two questions answered with buttons.">

<sub>Illustration with made-up data. The bot speaks Italian.</sub>

</div>

## Why

Telegram gives a bot's messages to one reader at a time. The official Claude Code Telegram plugin is that reader, so with one bot only the last chat you started hears you.

Here one small local service reads the bot and hands every chat its own forum topic in a private group. You start a chat with `ctg` instead of `claude`, its topic appears, and what you write there reaches that chat only.

## What you can do

- **Follow the work.** Claude's text appears in the topic as it is written, and the final answer rings.
- **Answer questions.** When Claude asks with its question dialog, you get buttons on the phone. Your choice is entered in the terminal for you.
- **Approve or deny tools.** Permission requests arrive with ✅ Consenti and ❌ Nega. Only an explicit tap approves anything.
- **Send anything.** Text, photos, documents, and voice messages transcribed by a command of your choice on your own machine.
- **Run slash commands.** Type `/compact`, `/model` or one of your own skills in the topic, as if you were at the keyboard.
- **Check on the PC.** Terminal screen, desktop screenshot, uncommitted diff, a file from the project, CPU, RAM, disk and battery.
- **Watch the spending.** A pinned message shows cost, tokens and context for each chat. Optional caps warn you per chat and per day.
- **Get some quiet.** Mute one chat, or silence everything for a few hours. Permission requests still ring.

<details>
<summary><b>All bot commands</b></summary>

<br>

Command names and replies are in Italian.

| Command | What it does |
|---|---|
| `/sessions` | Chats that are open now and those that ended today |
| `/nome <name>` | Name this chat; without a name, remove it |
| `/stop` | Interrupt Claude, like pressing Esc |
| `/domande` | Send the open questions again |
| `/annulla` | Withdraw the open questions |
| `/riepilogo` | What happened while you were away |
| `/mute` | Mute or unmute this chat's answers |
| `/silenzio <30m\|8h\|fino 7:30\|off>` | Silence every chat for a while |
| `/terminale` | The chat's terminal screen |
| `/schermo` | Screenshot of the PC |
| `/pc` | CPU, RAM, disks, battery |
| `/file <path>` | Send a file, or list a folder |
| `/diff` | Uncommitted changes in the chat's project |
| `/export` | The chat's transcript as a Markdown file |
| `/modello`, `/effort`, `/compatta` | Change model, change effort, compact the conversation |
| `/costi` | Spending today, yesterday and over 7 days |
| `/inbox` | Space used by received files, and empty it |
| `/risorse` | Shared test devices in use (needs a separate lock script, not included) |
| `/riavvia` | Restart the router, after a confirmation |
| `/help` | The list, in Telegram |

The menu also lists `/pilot`, `/kickoff`, `/refactor` and `/ideas`. They start Claude Code skills with those names, which live in [claude-code-setup](https://github.com/iTzEmany/claude-code-setup). Without them, ignore those entries.

</details>

## Quick start

You need **Linux** with a systemd user session, [Bun](https://bun.sh), tmux, Python 3 and [Claude Code](https://code.claude.com/docs). The screenshot and the tray icon also need `python3-gi`.

Claude Code must be signed in with claude.ai or an Anthropic Console API key: [channels](https://code.claude.com/docs/en/channels) do not work through Bedrock, Google Cloud or Microsoft Foundry. On Team and Enterprise plans an owner has to enable them first.

**1. Prepare Telegram.** Create a bot with [@BotFather](https://t.me/BotFather). Create a private group with topics turned on, then add the bot as an admin that can manage topics, delete messages and pin messages.

**2. Get the code and save the token.**

```bash
git clone https://github.com/iTzEmany/claude-telegram-router.git
cd claude-telegram-router
bun install --frozen-lockfile

mkdir -p ~/.claude/channels/telegram
(umask 077; read -rsp 'Bot token: ' t; echo "TELEGRAM_BOT_TOKEN=$t" > ~/.claude/channels/telegram/.env)
```

**3. Connect the group and install.**

```bash
bin/telegram-router setup      # then send /setup in the group and answer "s" (yes)
[ -f ~/.claude/settings.json ] || echo '{}' > ~/.claude/settings.json
bash packaging/install.sh      # hooks, status line, command and service, with backups
echo "alias ctg='$PWD/bin/ctg' # telegram-router" >> ~/.bashrc
bash packaging/switch.sh       # turns the service on
```

If you already have a `ctg` alias for the official plugin, skip the `echo` line: `switch.sh` replaces that alias and keeps the old one for rollback.

**4. Open a new shell and start a chat** from any project folder:

```bash
ctg
```

A topic named after the project appears in the group. The [installation guide](docs/install.md) covers configuration, voice messages, rollback, uninstalling and common problems.

> [!NOTE]
> `install.sh` edits `~/.claude/settings.json` and `switch.sh` edits `~/.bashrc`. Both back up what they change in `~/.claude/backups/telegram-router/`. `packaging/uninstall.sh` undoes it.

## How it works

```mermaid
flowchart LR
  subgraph PC["Your PC"]
    A["ctg · api-server"] <--> R
    B["ctg · web-shop"] <--> R
    C["ctg · data-import"] <--> R
    R["Router<br>(systemd user service)"]
  end
  R <-->|Bot API| T["Private Telegram group"]
  T --- T1["topic api-server"]
  T --- T2["topic web-shop"]
  T --- T3["topic data-import"]
```

- **`ctg`** starts Claude Code in its own tmux session, with a small channel plugin.
- **The plugin** passes messages between that chat and the router over a local unix socket.
- **The router** is the only part that talks to Telegram. It decides which topic a message belongs to, so a chat cannot write in another chat's topic.
- **A hook** copies Claude's text and questions to the router, without waiting for a tool call.

If the router stops, your chats keep working in the terminal. Messages already queued for Telegram are kept on disk.

## Security

This bot can type into your terminal, so treat access to it like access to your PC. **Turn on two-step verification for your Telegram account.**

- Only your user id, in your group, is served. Everyone else is ignored without a reply.
- In `ctg` chats only the router reads the token, and it is removed from logs. Message text is never logged. The hook reads the token itself only in chats that still use the official Telegram plugin.
- No network port is opened. The local socket is readable by your user only.
- `/file` sends files from the chat's project and from folders you list. It refuses keys, `.env` files, credentials and browser data.
- Messages and files pass through Telegram, and bot chats are **not** end-to-end encrypted.

Text starting with `>` is typed as is, including `> !command`, which runs a shell command. Set `"allowRawInput": false` in `router.json` to turn that off.

## Good to know

- The bot, the setup and some launcher messages are in **Italian** only.
- It is tested on Ubuntu, for one user on one PC. macOS and Windows are not supported.
- Claude Code channels are a research preview, and `ctg` loads this plugin with `--dangerously-load-development-channels`. That flag skips Anthropic's list of approved channels, so read the code before you trust it.
- A Claude Code update can change the dialogs this project reads. When it does not recognize one, it says so instead of guessing.
- It is a personal project, shared as it is, with no promise of support.

## Documentation

| | |
|---|---|
| [Installation](docs/install.md) | Full setup, options, rollback, troubleshooting |
| [Architecture](docs/architecture.md) | Components, message flows, protocol |
| [Stack](docs/stack.md) | Libraries, versions and why |
| [Coding standards](docs/coding-standards.md) | Rules a change has to follow |
| [Gotchas](docs/gotchas.md) | Traps found in Telegram, tmux and Claude Code |

## Development

```bash
bun test                              # router, plugin and command line
python3 -m unittest discover -s hooks # hook
python3 -m unittest discover -s helpers
python3 -m unittest discover -s packaging -p 'test_*.py'
bunx biome check . && bunx tsc --noEmit
```

The tests use a fake Telegram, so they need no token and no network. To try the router by hand, use a **second bot** and a separate `TELEGRAM_ROUTER_STATE_DIR`.

## License

[Apache-2.0](LICENSE), © 2026 Emanuele Lionetti. Parts come from Anthropic's official Telegram plugin for Claude Code, also Apache-2.0: see [NOTICE](NOTICE). This project is not affiliated with Anthropic or Telegram.
