# claude-telegram-router

One Telegram bot for all Claude Code chats open at once: a local router service (sole `getUpdates` consumer) gives each `ctg` chat its own forum topic in a private group, through a per-chat channel plugin (`tgrouter`) that talks to the router over a unix socket.

## Commands

- install: `bun install --frozen-lockfile`
- run router (dev, separate test bot): `TELEGRAM_ROUTER_STATE_DIR=$HOME/.claude/channels/telegram-test bun run router`
- targeted tests: `bun test <paths>` · hook: `python3 -m unittest discover -s hooks`
- static: `bunx biome check . && bunx tsc --noEmit` · fast checks: `scripts/fast-checks.sh`
- full suite: `bun test && python3 -m unittest discover -s hooks && python3 -m unittest discover -s helpers && python3 -m unittest discover -s packaging -p 'test_*.py'`
- build: none (Bun runs TypeScript directly)

## Documents

- [Install](docs/install.md), [architecture](docs/architecture.md), [stack](docs/stack.md), [coding standards](docs/coding-standards.md), [gotchas](docs/gotchas.md)
- Reference (read only): the official Claude Code Telegram plugin, `claude-plugins-official/telegram` 0.0.7 `server.ts` (Apache-2.0)

## Invariants

- Only the router talks to Telegram and reads the token; plugin and CLI never see it, and the hook reads it only in chats on the official plugin.
- A session acts only in its own topic: the router attaches the `threadId` from its registry, never from plugin arguments.
- Chat-to-chat text goes only through Claude Code's native cross-session messaging (`ctg --name <topic>`); the router never relays text between sessions, it only shows the copies the hook reports.
- Reactions, keys and buttons never approve a permission request; only «✅ Consenti» and «✅ Consenti tutti (N) in questa chat» (explicit, N visible, only requests pending at the tap) do.
- Only updates from the allowlisted user (`access.json` `allowFrom`) in the configured group are processed; everything else is dropped silently.
- The plugin never blocks Claude Code: every router call times out in ≤ 2 s; no router = degraded mode with a clear error.
- Typed input: single line, `Bun.spawn` argument array (never a shell), `tmux send-keys -l --`, never while a dialog/modal marker is visible on the pane; sole exception: keys for an AskUserQuestion dialog, one per pane verified by `parseDialog` against that chat's open native form.
- Never log the token (redact it from every error, grammY HTTP errors included) or message text; socket mode 0600 in `$XDG_RUNTIME_DIR`; no listening network port.
- `state.json` writes are atomic (tmp + fsync + rename).
- Whether a router message rings is decided only by `ring.ts`; permission requests always ring.
- The mirror tells chats on the official plugin (`plugin:telegram@claude-plugins-official`) from ours (`plugin:tgrouter@inline`): the rollback to the official plugin keeps working.
- Files derived from the official `server.ts` keep its Apache-2.0 notice and mark changes.
- `/file` sends only real paths inside the chat project or `router.json` `fileRoots`, never secrets (case-insensitive: `.env*`, `*.pem`, `*.key`, `id_*`, `*credentials*`, `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, `.config/gh`, `.netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.git-credentials`, `.bash_history`, `.zsh_history`, `.password-store`, `.gitconfig`, `.git/config`, `*.p12`, `*.pfx`, `*.kdbx`, `token*.json`, `~/.claude.json`, anything under `~/.claude/`, `~/.local/share/keyrings`, `~/.mozilla`, `~/.config/google-chrome`, `~/.config/chromium`, `~/.config/BraveSoftware`; hard-linked files refused; a root that holds `$HOME` refuses every dot-component except `.github` (its folder listing hides them)), all checked on the open fd, cap 50 MB; the chat's project folder is a root only when it equals the cwd of its claude process (`/proc/<pid>/cwd`), else only `fileRoots` apply; fs and spawn errors are logged by code only; pane captures, screenshots and `/file` paths are never logged.

## Project rules

- Develop with a separate test bot and group, never the one a running service uses: two `getUpdates` consumers fight over updates.
- Never put `telegram` in a plugin or test channel name (the mirror hook would treat those chats as official-plugin ones).
- Risk areas (stricter review): token and logs; typing into the terminal; routing and isolation; installation into `~/.claude`.
- Commits and documents in English, Conventional Commits.
- Tests create temporary directories only through `tmpDir()` (`src/test/setup.ts`).
- Test Claude Code sessions with `--model haiku`, in detached tmux, killed by name afterwards.
- The installed hook, status line and plugin run from the checkout: if you use the router while developing, work in a separate worktree.
