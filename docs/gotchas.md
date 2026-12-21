# Gotchas (verified on the real screen)

## Claude Code dev-channel warning (spike, Claude Code 2.1.332, tmux 3.4, 200x50 pane)

- `claude --dangerously-load-development-channels plugin:tgrouter@inline` shows, in a fresh untrusted folder, the **folder-trust dialog first** ("Quick safety check: Is this a project you created or one you trust?"), default selection `❯ No, exit`. The watcher must never confirm it (Enter would exit). Fixture: `src/cli/fixtures/trust-dialog.txt`. The warning appears only after trust (a trusted folder shows it directly).
- Warning identifying lines (exact, after trim):
  - `WARNING: Loading development channels`
  - `Channels: plugin:tgrouter@inline` (several channels: `Channels: plugin:tgrouter@inline, plugin:other@inline`, accepted by claude)
  - `❯ 1. I am using this for local development` (option 2 is `Exit`)
  - last line: `Enter to confirm · Esc to cancel`
- Confirm key: **Enter** (option 1 is preselected). Esc exits Claude Code entirely (observed: session ended).
- `tmux capture-pane -p -J` returns only the visible screen (50 lines for a 50-row pane, no scrollback while the dialog is up); trailing blank lines are present.
- Fixtures: `dev-channel-warning.txt`, `dev-channel-warning-two.txt` (trailing blanks trimmed), `trust-dialog.txt` (path redacted to `~/spike`).
- With `--plugin-dir`, the startup line `plugin:tgrouter@inline · plugin not installed` is only a notice from the installed-plugins check: the channel works (verified on 2.1.332: an inbound pushed by a fake router reached the session as `← tgrouter · owner: …` and Claude called `reply` through `plugin:tgrouter:tgrouter`).
- After confirming the warning in a trusted folder the next screen is the normal prompt (no further dialog).
- Sessions on the `tmux -L ctg` server inherit the environment of whoever started that server; a changed PATH/venv in a later shell is not seen (documented limitation).

## Permission relay (unverified on real Telegram)

- A permission prompt answered in the terminal leaves its Telegram buttons in place; a later tap still shows «✅ Consentito»/«❌ Negato» although Claude Code ignores the stale verdict (same as the official plugin: Claude Code does not tell the channel the prompt was answered).
- Mirror messages arriving before the chat's topic exists (a prompt typed before the plugin's hello) are dropped.

## Mirror hook and install

- After `packaging/install.sh`, `~/.claude/hooks/telegram-mirror.py` is a symlink into this repo's working tree: switching to a branch with a broken hook breaks the live mirror of every chat, official ones too. Develop hook changes in a separate worktree, or run `python3 -m unittest discover -s hooks` before switching.
- The hook keeps its position files in `~/.claude/hooks/.mirror/` (shared with the old hook). The live hook also needs `hooks/transcript.py` in the same folder: the symlink resolves it via realpath, so a branch without that file breaks relaying.
- `settings_edit.py` treats a hook command written `$HOME/…`, `${HOME}/…` or `~/…` (home spelled out, `~` not inside quotes) as ours, so install never adds a second copy next to a hand-written entry; such entries keep their spelling.
- After a router restart each plugin injects a `router_notice="connected"` channel message; Claude may answer it in a turn, and with the mirror that answer reaches the topic as a ringing final (accepted).

## Typing into a busy Claude Code session (spike, Claude Code 2.1.332, tmux 3.4, haiku, n=1 per case)

- Commands: `tmux -L k07 new-session -d -s k07 -x 200 -y 50 -c <dir> 'claude --model haiku'`; input with `send-keys -l -- '<text>'` then `send-keys Enter`. Long turn: "Run the shell command: sleep 20 && echo done. Then reply OK." (auto mode).
- A prompt typed + Enter mid-turn is QUEUED (not lost, no interrupt): the pane shows `Queued · ctrl+x ctrl+s to send now` and `Press up to edit queued messages`; it is absorbed at the next tool boundary, not run as a separate turn.
- `/context` typed mid-turn is queued too and runs after the turn, output inline (no blocking modal).
- Transcript: `queue-operation {enqueue}` at typing time (no user line); absorbed: `queue-operation {remove, reason:"absorbed_mid_turn"}` + `attachment` of type `queued_command`; not absorbed: `dequeue` at turn end, two `system` local_command lines, then the user line. An idle-typed prompt has `promptSource:"typed"`.
- Not observed: several queued messages, Esc interrupt, skill slash commands, other versions. Consequence: type at any time, but never while a dialog marker is visible (`terminal.ts`).
- Screen fixtures (`src/router/fixtures/pane-{idle,mid,dlg}-{80,200}.txt`, real `claude --model haiku --permission-mode default` panes, paths redacted to `/tmp/x/work`): the mid-turn pane shows `esc to interrupt` (lowercase, status line), not a marker. The Bash permission dialog lives in a box whose solid `─` top line is above `Bash command`; inside it `╌` dashed lines separate the command, and at 80 columns long lines (the "always allow" path) wrap.

## Pinning in a forum topic (spike, test group, grammY 1.48.0, n=1)

- Bot rights (`getChatMember` on the bot id): `{"status":"administrator","can_pin_messages":true,"can_manage_topics":true,"can_delete_messages":true}`.
- Run: `createForumTopic` -> thread 134; `sendMessage {message_thread_id:134}` -> id 135; `pinChatMessage(135, disable_notification:true)` -> ok. `getChat(group).pinned_message` was undefined before the pin, after the topic pin and after a General message. Unpin, messages and topic deleted afterwards.
- Reading: a pin made inside a topic does NOT show as the group's `pinned_message`, so it is stored per topic. `getChat` cannot read a topic pin back (no per-thread getChat): keep the pinned message id in `state.json`.
- Docs (core.telegram.org/bots/api): `pinChatMessage` "add a message to the list of pinned messages in a chat ... the bot must be an administrator with the 'can_pin_messages' right"; `unpinAllForumTopicMessages` "clear the list of pinned messages in a forum topic" (a per-topic list exists); `ChatFullInfo.pinned_message` "The most recent pinned message (by sending date)" (no thread scoping).
- Verdict: per-topic pin proven at API level (indirect); NOT seen on a phone. To check: pin a bot message in a topic of the test group; another topic's pinned bar and General must not show it.

## Claude Code status line JSON (spike, Claude Code 2.1.332, `claude --model haiku`)

- Docs (code.claude.com/docs/en/statusline.md): `cost.total_cost_usd` "Estimated session cost in USD, computed client-side at list price ... Resets to $0 when /clear"; `context_window.total_input_tokens` / `total_output_tokens` "Token counts currently in the context window, from the most recent API response"; runs "when a new assistant message arrives", debounced at 300 ms.
- Keys: `session_id, transcript_path, cwd, model.{id,display_name}, cost.{total_cost_usd,...}, context_window.{total_input_tokens,total_output_tokens,context_window_size,current_usage.*,used_percentage,remaining_percentage}, exceeds_200k_tokens, rate_limits.*`. At session start tokens are 0 and `used_percentage` is null.
- Token totals are NOT cumulative: they equal the last call (47560 in / 17 out, then 48973 / 46). Cumulative tokens must come from the transcripts.
- `total_cost_usd` INCLUDES subagents: a subagent run priced from its transcript at haiku list price = $0.005387 + main call $0.000626 = 0.006013; the status line delta was 0.01979 - 0.01378 = 0.00601. Subagent tokens are not in `context_window.*`.
- `context_window_size` was 1000000 for haiku (not 200000); `used_percentage` = input-only share (5 at ~48k).
- Frequency: one run per assistant message (per API call), plus one at start and duplicates with unchanged data (8 runs for 3 turns): debounce and keep the latest.


## Install, hook and launcher traps
- The live mirror hook `~/.claude/hooks/telegram-mirror.py` is a symlink into this repo's main working tree: whatever branch is checked out there is what every Claude Code chat runs. Official mode is byte-pinned by `hooks/test_mirror.py`, but keep risky hook work on a separate worktree.
- The hook runs with `#!/usr/bin/python3 -I`: `sys.path[0]` is not set, so it inserts its own realpath directory to import its sibling `hooks/transcript.py` (the symlinked hook needs that file next to the real one); the status line script is self-contained and pinned by `packaging/contract.test.ts` instead.
- `python3 -m unittest packaging/test_*.py` fails (`packaging` is not a package and clashes with the PyPI `packaging` module): use `python3 -m unittest discover -s packaging -p 'test_*.py'`.
- Before `switch.sh`, the systemd unit is installed but not enabled; starting it serves the configured bot. `bin/ctg` auto-starts only an enabled unit.
- Pinning a message makes Telegram post a service message in the topic (not seen by the fake Bot API).
- `ctg --name` can differ from the router's topic name when two directories share a basename (tmux index vs lowest free number) or sanitised names collide: a message by topic name may reach the other chat. Peer messages are untrusted by the instructions anyway.

## Telegram and chat-to-chat spikes

- A test state dir holding the same bot token as production is not a test bot: a `getUpdates` from a script races the live router, and the router's own `allowed_updates` (src/router/polling.ts) overrides the script's on its next poll, so updates the router does not request are silently dropped. Send-only calls are harmless; never poll from a script while the service runs. Create a separate test bot with BotFather.
- Topic icon change (`editForumTopic` with `icon_custom_emoji_id`) leaves NO service message (message ids around it consecutive); a topic rename does leave one. `getForumTopicIconStickers`: 112 emoji, ⚡️ and ❓ and ☕️ present, 💤 absent.
- A persistent reply keyboard in a forum topic shows only when the group is opened straight on that topic; switching topic and back hides it (Android client). Use inline buttons instead.
- Inline button `style` (success/danger) colours and `copy_text` buttons render; three buttons on one row cut the «copia» label: one copy button per row. `<blockquote expandable>` collapses.
- `message_reaction` updates are still unproven on a live bot: the router now requests them in `allowed_updates` and handles them; Telegram sends them only if the bot is a group admin and the owner is not anonymous.
- Claude Code native cross-session messaging (2.1.337): see the chat-to-chat section of [architecture](architecture.md) for the transcript fields the mirror reads.
- Chat-to-chat real check (Claude Code 2.1.337, tmux 3.4): `tmux -L c2ctest new-session -d -s alpha -- claude --model haiku --name alpha` (same for beta). Alpha's `SendMessage` to «beta» showed «→ sent to beta — another Claude session on this machine», beta showed «Message from @alpha: ping from alpha»; beta's reply went to `to: uds:$XDG_RUNTIME_DIR/cc-socks/<pid>.sock` (recipient_kind `session`) and alpha showed «Message from @beta». The hook functions run offline on both transcripts gave alpha: in←beta, out→beta; beta: in←alpha, out→«alpha» (uds mapped), peerTurn true for the ping-started turn and false for a typed turn. A fresh scratch folder shows the trust dialog with «No, exit» preselected (Down, Enter to trust). Without the plugin instructions haiku did not answer on its own.

## Desktop helper from a user unit (systemd 255.4-1ubuntu8.19, PyGObject 3.48.2)

The router service is a `systemd --user` unit; a transient unit started by the same manager has the same environment, so it stands in for the service (the service itself was not touched).
- Session bus visible: `systemd-run --user --wait --pipe -q -p Environment=PATH=/usr/bin:/bin busctl --user list` lists `org.freedesktop.portal.Desktop` (xdg-desktop-portal, `user@1000.service`).
- Delay lock held: `systemd-run --user -q --unit=proof-sleepwatch -p RuntimeMaxSec=10 bash -c "sleep 6 | python3 -I helpers/desktop.py sleep-watch"`, then `systemd-inhibit --list` shows `telegram-router … python3 sleep «pre-suspend alert» delay`; after stdin EOF the lock is gone (`systemd-inhibit --list | grep -c telegram-router` → 0).
- Not proven by this: a real portal screenshot without a dialog (check `/schermo` by hand) and a real `PrepareForSleep` round trip (check with `systemctl suspend`).

## Permission dialogs are one at a time, in request order (spike, Claude Code 2.1.337, tmux 3.4)

`tmux -S /tmp/pw/sock new -d -s pwspike -x 100 -y 40 -- claude --model haiku --permission-mode default` in a scratch folder (trust dialog: Down, Enter), prompt «Run `date > a.txt` and `uname > b.txt` in parallel with two Bash tool calls in the same message.» (`touch` is auto-allowed, and a session started in auto mode asks nothing). Fixtures: `src/router/fixtures/permwatch/`.
- Only the FIRST call's dialog is on screen (`dialog-first.txt`: «Bash command / Write current date to a.txt / date > a.txt / Do you want to proceed? / 1. Yes … 4. No / Esc to cancel · Tab to amend»); the second command is not shown until the first is answered.
- Answered with Enter (Yes): within 1 s the pane showed the second dialog (`dialog-second.txt`, same shape, «uname > b.txt»), in call order. No empty screen in between, so «dialog replaced by a different text» counts as the previous one answered.
- Answered with `4` (No): the screen shows «Interrupted · What should Claude do instead?» and the empty input box (`after-deny.txt`); the unanswered second call was dropped («Ran 1 shell command, did not run 1 other call»). `a.txt` existed, `b.txt` did not. After a deny the next dialog does NOT appear: the pending ones are cancelled too.
- Identification: the dialog text has the tool's title («Bash command») and the command, not the tool's internal name; `findDialog` always returns text (also for an idle pane), so presence is decided with `hasMarker` («Do you want to proceed?» / «Esc to cancel»).
- Result: the oldest pending request owns the visible dialog; the architecture's fallback (mark all pending when no dialog is visible) is not needed for Yes answers; after a No, the remaining requests are cancelled in Claude Code, which permwatch sees as «dialog gone» for the oldest only (permwatch then marks the head answered and the others «annullata nel terminale»).

## SubagentStart / SubagentStop payloads and Escape (spike, Claude Code 2.1.337, tmux 3.4)

`tmux -S /tmp/sa/sock new-session -d -s sp bash`, then in it `claude --model haiku --setting-sources project --settings <scratch>/settings.json --allowedTools Agent,Task,Bash` in a scratch folder (trust dialog: Down, Enter); the temporary settings file registered a logger (keys and non-text fields only) for `SubagentStart`, `SubagentStop`, `Stop`, `UserPromptSubmit`, `PostToolUse`. No channel, no `~/.claude/settings.json` edit.
- `SubagentStart` keys: `agent_id`, `agent_type` («general-purpose»), `cwd`, `hook_event_name`, `prompt_id`, `scratchpad_dir`, `session_id`, `transcript_path` (the MAIN transcript). No description: it must come from the pending `Agent` tool_use in the main transcript.
- `SubagentStop` keys: the same plus `agent_transcript_path`, `background_tasks`, `effort`, `permission_mode`, `session_crons`, `stop_hook_active`. Same `agent_id` as the start (10 of 10 pairs matched), at the agent's natural end (just after its `SubagentHandback` PostToolUse).
- Extra `SubagentStop` events with an `agent_id` that never had a start and `agent_type` `""` follow every `Stop` (about 1 s later, one per turn): internal helper agents. The router must ignore a stop whose id is unknown.
- An id can start again (a finished agent resumed by the main chat with `SendMessage`): start, stop, start, stop with the same id; the map handles it (set on start, delete on stop).
- On 2.1.337 EVERY `Agent` call is backgrounded («Backgrounded agent» in the pane, `PostToolUse` for `Agent` fires 0 s after the start, `run_in_background:false` ignored, also with `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`): a truly foreground agent could not be reproduced. The main `Stop` fires while the agent still runs (`Stop.background_tasks` has 1 entry), so remaining ids at the final are background agents, as the spec says.
- Escape during an agent (main turn busy with its own Bash calls, agent mid-work): the pane shows «Interrupted · What should Claude do instead?»; NO `Stop` hook fires for the interrupted turn; the agent keeps running (25 of 25 Bash calls done) and its `SubagentStop` arrives at its natural end, 25 s after the Escape. So stop is reliable for the paired agent; Escape does not end a background agent.
- Not proven: Escape on a truly foreground agent (not reproducible here). If such an agent is killed without a stop, its id stays in the map until the next `agent_stop`... which never comes: kept guards are the 2 h stale limit and chat end; the final does not clear ids (they are background agents).

## Bun, tmux and test traps

- `python3 -m unittest packaging/test_x.py` fails: the folder name `packaging` clashes with the stdlib/pip `packaging` package, so the module path resolves to the wrong one. Use `python3 -m unittest discover -s packaging -p 'test_x.py'` (the project's own commands already do).
- `Bun.spawn` ignores a `PATH` changed at runtime in the same process (`process.env.PATH = …`): it keeps the PATH from process start. Tests that fake a binary must pass its absolute path, not rely on a PATH edit.
- `runBounded` settles on the deadline, not on EOF: a command that exits 0 while a grandchild still holds its stdout counts as a timeout (kept as is, `pc.run` rejecting on a non-zero exit is harmless because callers catch to «»).
- A `tmux capture-pane` can catch Claude Code (or a fake pane) mid-redraw: blank, or the box rules without the `❯` line, for one capture. It looked like «dialogo aperto» on a freshly opened chat (the spike on 2.1.337 at 80 and 200 columns could not reproduce it with a settled screen). Any pane predicate that refuses on «no box and no marker» must re-capture briefly first.
- Status-line `cost.total_cost_usd` (Claude Code 2.1.339, spike, `claude --model haiku --settings <statusLine dumping stdin>` in detached tmux): per session it only grows (samples 0 → 0.0001231 → 0.0087621 → 0.01215387); `/clear` starts a new `session_id` and drops it to 0 (0 → 0.0042115); `claude --resume <id>` in a new process starts from the old value (first sample 0.01215387, before any prompt) and continues (0.01260159). A fresh session's first sample is 0. So `costs.ts` treats the first sample of a claudePid as a baseline; a sample with a new `session_id` is a `/clear` (the new value counts, or baseline if it is higher than the last); a drop with the same `session_id` is a stale or out-of-order sample and is ignored; without a `session_id` (old hook) a drop is a `/clear`.

## End paths of a chat in the router

- `Registry.end` is reached by: `bye` message (`EndReason` «bye»); plugin socket closed and not back within the 60 s grace (`disconnected` -> `startGrace` -> «timeout»; a dead claude takes its plugin down, so this is how a crash or a killed terminal shows); `restore` at router start finding the claude pid gone (`isAlive` false -> «dead»). Router shutdown (`reg.stop()`) only clears timers: no `onEnd`, chats stay open in `state.json`. There is NO periodic liveness check while the socket is open. The plugin sends `bye` on every clean exit, so any end that is not «bye» («timeout», «dead») is «caduta»; with «bye» the `status.ts` state gives «finita» (idle) or «interrotta» (working, waiting, stuck), no state «chiusa».

## CI, test and upload traps

- **Boot time on CI**: `costs.ts` drops pid records older than boot (`now − os.uptime()`). A CI runner boots minutes before the run, so fixed-date test records looked older than boot and were pruned. Tests with fixed dates inject `bootMs`.
- **Invariant tests outside the touched files**: `router.test.ts` (menu count, `setMyCommands`) and `ring.test.ts` (every send call site passes a ring flag) break when a new command or send site is added anywhere. Add both to the targeted command of any change that adds a command or a send.
- **Upload limit (spike, curl 8.5.0, real bot, document to General, deleted after)**: `sendDocument` of 51 380 224 bytes (49 MiB) → `{"ok": true}`; of 52 428 801 bytes (50 MiB + 1) → `{"ok": false, "error_code": 413, "description": "Request Entity Too Large"}`. The real cap lies between the two, so `UPLOAD_MAX_BYTES = 50_000_000` is safe. The 20 MiB `getFile` download limit is still from the docs only.
- **Bun `readLines()` splits on U+2028/U+2029** (Bun in this repo's lockfile): `printf '{"a":"x\xe2\x80\xa8y"}\n{"b":1}\n' > u.jsonl` then `for await (const l of fh.readLines())` yields 3 lines, not 2. Claude Code transcripts hold raw U+2028 inside JSON strings: split on 0x0A bytes yourself (`export.ts` `lines`).

## Durable outbox traps

- **autoRetry sits in front of the outbox**: `bot.ts` `autoRetry` (`maxDelaySeconds: 120`, 5 attempts) absorbs a 429 with `retry_after` ≤ 120 s inside the call, so the outbox pause only sees longer waits or the 6th 429. While autoRetry sleeps, that paced-queue slot is held: every topic waits behind it. Tests of the outbox 429 path use an api without autoRetry or a `retry_after` > 120. 5xx is different: the outbox's own `Api` (`createOutboxApi`) rethrows it at once (only 429 is retried inside the call), so a 5xx backs off that topic in the outbox instead of holding the shared slot ~90 s; `bot.api` callers still get autoRetry's 5xx retries.
- **Transport errors are retried now, not failed**: a network error, 5xx or 401 on an outbox item backs off that topic and retries until the 24 h expiry. A `reply` call that used to return ok:false at once now returns «queued…» after `ackMs` and is delivered later; tests asserting a failure on a transport error must expect a retry (security.test.ts changed this way). Only other 4xx are `rejected`.
- **In-doubt duplicates are by design**: an item journaled without a `done` record is resent on replay. A crash between Telegram's answer and the `done` write posts that message twice; a test that kills the router mid-send must accept one duplicate of the in-flight item and none of the others.
- **Close test outboxes**: `src/test/outbox-kit.ts` `testOutbox()` starts a real journaling outbox in a temp dir; call `stopOutboxes()` in `afterEach`, or its sync timer and open fd outlive the test (fd leak, temp dir not deletable on Windows).
- **`doc` paths are re-read at send time**: an outbox `doc` item stores the path, not the bytes; `readSendable` runs again when the item is sent (also after a restart). A file deleted or swapped for a refused target in between is dropped as `rejected` (logged with the refusal code, never the path).
- **`TELEGRAM_ROUTER_API_ROOT`** (test/dev only, never in README or `/help`): points grammY and the inbox downloader at a fake Bot API server (`${root}/bot<token>/<method>`, `${root}/file/bot<token>/<path>`). Not validated, not used by `setup.ts`.
- **Stopping with a backlog**: `router.stop()` waits ≤ 5 s for the backlog, then `outbox.stop()` waits ≤ 2 s for calls in flight; whatever is left replays at the next start. A test that stops the router while the fake API hangs takes up to 7 s unless it injects `stopWaitMs` or drains first.

## Message formatting traps

- **`<pre>` inside `<blockquote>` is refused**: the Bot API formatting rules forbid entities inside each other except bold, italic, underline, strikethrough and spoiler, so a collapsed code block makes the whole message fail (plain fallback loses the formatting). Long code is therefore never collapsed; only prose and plain quotes are.
- **One message per question costs 2 × open calls per move**: a move sends the open questions again and deletes the old copies, against 20 messages/min per group. Only open questions move, sends before deletes, ≤ 1 move / 20 s per form; answered questions stay in place.
- **A test that only greps for `parse_mode` cannot catch HTML sent as plain text**: the string is right and the call is wrong. `src/router/look-parse-mode.test.ts` drives the real router with a fake Bot API and checks the field on the wire.
- **Hook input may contain `\x00`, `\x01` and lone surrogates**: they crashed the hook's render and froze that session's mirror (the final never arrived). `clean()` strips them and `render()` never raises (escaped plain pieces on any error); covered by `hooks/test_mirror_net.py`.
- **`python3 -m unittest hooks.test_x -k` does not work** (`hooks/` is not a package): use `python3 -m unittest discover -s hooks -k <name>`.
- **Goldens are the review surface**: a change of any message's text shows as a diff in `src/router/fixtures/golden/` or `hooks/fixtures/`; rewrite them only with `UPDATE_GOLDEN=1` and read the diff, never to make a red test green.

## Switch to native questions

- **`ask` is gone**: Claude asks with Claude Code's AskUserQuestion; the hook's `question`/`question_end` open and close the Telegram form and the router presses the answers into the terminal. An older `forms.json` entry without `toolUseId` loads and is closed «domande annullate» at once (its answers could no longer be delivered). `forms.json` still carries `pending: []` so a rollback to the previous reader parses it.
- **Tests that open forms go through the hook**: `src/test/native-ask.ts` (`openQuestion`) sends a `question` message; with no terminal to press into, the last answer ends in the «non riesco a rispondere» warning, so tests that used to expect an `1a 2b` channel line were removed with `ask`.
- **Chats opened before the upgrade still list `ask`**: their plugin process loaded the old tool list; a call is dropped by the router as an unknown tool and times out with no hint. Reopen the `ctg` chats after updating.
- **Native dialogs and `paneState`**: the AskUserQuestion footer is lower-case («esc to cancel»), so the old markers missed it; `paneState`/`hasMarker` now also ask `parseDialog`. `/stop` on a native dialog therefore sends Escape and cancels it, like any dialog.

## Outbox writes and import cycles

- **`outbox.put` starts the api call synchronously.** Anything that must be on disk before a Telegram write (e.g. `perm-open.json` before a verdict edit) must be flushed before `put`, not in a microtask.
- **`src/router/import-cycles.test.ts` counts `import type` too.** Moving code next to a module whose types it uses can create a cycle (`forms-native` ↔ `forms-out`); that is why settle/drop live in `forms-queued.ts`.

## Journal restart is streamed (Bun 1.4.5)

- `openJournal` reads `journal.jsonl` in 1 MB chunks (lines split on bytes, so a multibyte char crossing a chunk is safe) and hands each valid record to `onRecord`; `rewrite` writes tmp in ~1 MB batches, fsync, rename, dir fsync. Nothing holds the whole file as a string or array any more; the outbox keeps only live items.
- Proof: `bun scripts/bench-journal.ts` (80 MB synthetic journal of 2 KB puts, three in four with a `done`; child process, peak = `VmHWM`): before streaming 312 MB, streamed 128 MB (load + compaction about 0.5 s, journal 80 MB to 20 MB).
- The remaining peak is the live items themselves plus Bun's base (~60 MB): that is the floor.

## Dialog layout

- **Claude Code 2.1.347 draws the prompt box's top rule under an AskUserQuestion footer, and a `│ ` gutter before the question.** In a `--name` chat the rule ends with the session name (`──── name ─`). `parseDialog` must tolerate both; the symptom is `press.failed reason=no_dialog` on a dialog that is plainly on screen. Fixtures: `src/router/fixtures/dialog/` at 80 and 200 columns.
- **Claude Code 2.1.352/2.1.353 pads the AskUserQuestion dialog to its tallest question.** In a `--name` chat a shorter question has 2 blank lines between the footer and the bottom rule, the review screen 3, the tallest question 0. `parseDialog` popped blanks then rules, so it returned null and press failed `no_dialog` after the first answer; it now pops both in any order. Unnamed chats have no bottom rule, so they were fine. Fixtures: `P-*-190`.
- **AskUserQuestion navigation facts (Claude Code 2.1.353).** `Left` goes to the previous question from a question or from the review; at question 1 it changes nothing. Earlier answers stay (single: trailing ` ✔`; multi: checked boxes) and every tab stays `✔`, so later tabs can be `✔` while an earlier question is on screen. A digit on an already answered single question replaces the answer and moves to the NEXT tab; Enter on a multi's `Next` goes to the next tab; the review lists the final answers. In free-text edit mode `Left` only moves the text cursor, and on the multi `Next` row the footer has no `←/→ to switch`. A submitted free text shows as `3. hello ✔`. On a multi-select, `Down` passing the unchecked free-text row draws the edit footer (`enter to confirm · ctrl+g to edit in VS Code`) though nothing is typed (fixtures `P-multi-other-120`, `P-multi-next-120`): a digit there would be typed as text, so the presser sends `Down` or `Up`, never a digit.
- **Waiting hook facts (Claude Code 2.1.353).** `PermissionRequest` (matcher `AskUserQuestion`) runs while the dialog is visible and usable; stdin has no `tool_use_id`. Stdout `{hookSpecificOutput:{hookEventName:"PermissionRequest",decision:{behavior:"allow",updatedInput:{<tool_input>,answers:{<raw question>:<raw label>}}}}}` closes the dialog and Claude gets the answers (multi-select labels joined with `, `, free text as typed); `{behavior:"deny",message,interrupt:true}` acts like Esc. Empty stdout + exit 0, or the hook timeout, leaves the dialog alone. Esc, the timeout and the end of the chat SIGTERM the hook, an answer given in the TERMINAL does not (the router sends `question_close` on `question_end`). PreToolUse (our `question`) arrives before PermissionRequest starts. Works in permission modes auto, default and plan. The transcript of a terminal answer has a top-level `toolUseResult` {questions, answers, annotations}.
