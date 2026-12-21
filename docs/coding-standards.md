# Coding standards

Every line applies to every diff. A bug class seen twice becomes a line here (or a check in `scripts/fast-checks.sh` if a grep finds it).

IDs such as D-12 or R-34, and phase numbers, in comments refer to the author's private design log; the comment is meant to stand on its own.

## Recurring bug classes

- Secret in output: a token reaches a log, error message, exception text or process argument; grammY `HttpError` messages can embed the request URL — redact before logging.
- Message text in logs: log event names and ids, never `text`/`caption`/transcriptions.
- Shell injection: `Bun.spawn`/`spawnSync` with a string command or `sh -c`; always an argument array, `--` before user text in `tmux send-keys -l`.
- Unbounded wait: a plugin → router call without a timeout (≤ 2 s) or a retry loop without backoff; Claude Code must never block.
- Wrong topic: a `message_thread_id` taken from tool arguments or the hook instead of the router registry.
- Non-atomic state write: `writeFile` directly on `state.json`; use tmp + fsync + rename.
- Socket permissions: `listen` without `umask(0o177)`, or a stale socket unlinked without first checking that no router answers.
- NDJSON framing: assuming one `data` event = one message; buffer and split on `\n`, handle partial lines and `drain`.
- Telegram limits ignored: text > 4096 chars, callback data > 64 bytes, topic name > 128 chars, sends without the paced queue.
- Unvalidated input at a boundary: socket messages and Telegram updates parsed without the zod schema.
- Silent catch: `catch {}` that drops an error the user should see (degraded mode must say so).
- Cross-language formatting: a number format shown by both a hook and the router is checked by one contract test feeding the same table to both, including binary-inexact halves (1.005, 0.145).
- Replace by posting first: post the new message, switch the stored id once it has landed, then delete the old one; never delete and then re-post.
- Pending per-session work: every debounced or coalesced state says what happens at turn end, session end and router stop, with a test for each.
- Shared queue budget: a new periodic writer into topics (edits included) states its worst-case calls per minute and backs off while the paced queue is not empty.
- Child processes: short-lived ones run only through `runCapture`/`runBounded` (`src/shared/proc.ts`), or `spawnSync` with a `timeout`; long-lived watchers are exempt and say so in a `// long-lived` comment (`scripts/fast-checks.sh` greps for it).
- Test leak: a test that changes process-global state (`process.env`, module-level caches or in-flight maps, `spyOn` on process/console/Bun, `mock.module`, umask, cwd) must restore it; Bun runs every test file in one process, so file order decides who sees the leak (seen with env in topics tests and stderr spies read by log tests).
- Non-exhaustive dispatch: socket messages and Telegram updates switch on `type` with a `never` default; no "anything else is a tool" fallthrough.
- New Telegram update type: added to `allowed_updates` and routed through the owner + group gate before any handler.
- Copied helper: reuse the exported probe or test helper (`routerAnswers`, `waitFor`, the fake Bot API) instead of a local copy.
- Self-reported identity: `claudePid`, `projectDir` and the tmux pane in a hello are only format-checked; verify them against the OS before acting on a terminal, and never trust inherited env such as `CLAUDE_PID`.
- Length cut: cut user or Claude text only with the shared `cut` (`src/shared/text.ts`, UTF-16 units, never between a surrogate pair); no raw `.slice(0, n)`. zod `.max()` counts code points; Telegram limits are checked in UTF-16 at send time.
- Blocking an update handler: grammY runs updates one at a time; a `message`/`callback_query` handler never awaits `queue.push`, a download or a subprocess. Fire and forget (`void`, error logged) or chain per topic; only `answerCallbackQuery` may be awaited.
- Producer-side caps: every field with a zod `.max()` is clamped by its producer (plugin, hook, CLI) before sending, with a test at the limit; the router drops an invalid line whole, so the message is lost.
- Process identity by argv: match a marker against whole argv elements (also `--flag=value` and comma lists), never a substring of the joined cmdline; nearest ancestor first.
- Stale session after await: after any await, re-check `registry.isLive(s)` before sending to a session or storing an entry for it.
- Silent step under `||`: bash turns off `set -e` inside a function called from `||`, `&&`, `if` or `!`; multi-step functions in packaging/ chain steps with `&&` and end with `|| return 1` (backup, activate).
- Path outside HOME: every path from the environment or a tool (`XDG_*`, `xdg-user-dir`) goes through `under_home` before a script writes, deletes or derives a backup path from it.
- Reading another program's file (transcripts, lock files): name the source of the format; split lines on LF bytes only; cap the size before reading; open with lstat + O_NOFOLLOW|O_NONBLOCK + fstat (regular file, one link, our uid); one fixture case per input the original program accepts.
- Cross-language copy: a rule that also lives outside TypeScript (socket path, state dir, NDJSON messages in bin/ctg, tray.py, hooks) is pinned by a test comparing it with src/shared (`packaging/contract.test.ts`).
- Ring flag on every send: `ring.test.ts` scans the text after each `sendMessage`/`sendDocument`/`sendPhoto` call for `SILENT`, `silent(`, `notify`, `ringFlag`, `...flag` or `...ex`; pass the options inline (`...silent()`), never through a plain object variable the scan cannot see.
- User-facing strings: when a fix changes a user-facing string or callback grammar, grep docs/architecture.md for the old text.
- Self-re-arming timer: it names its owner (drop/stop) and a maximum lifetime.
- Ownership by marker: a file we install into HOME is ours by a fixed marker or a manifest entry, never by being byte-equal to today's render.

## Environment assumptions

- Linux (Ubuntu 24.04), Bun 1.4.x, tmux 3.4, python3 stdlib only for the hook, systemd user session.
- Tray (optional): system packages `python3-gi` and `gir1.2-ayatanaappindicator3-0.1` (switch.sh warns when missing).
- `$XDG_RUNTIME_DIR` set (fallback `/run/user/$UID`); state dir from `TELEGRAM_ROUTER_STATE_DIR`.
- Times in UTC internally; user-facing text in Italian.
- No network except `api.telegram.org` from the router; tests use the in-process fake Bot API.
- Hook state files under `.mirror/` are bounded, pruned by age and written tmp + rename; a best-effort send never marks the work done.
- No extra whole-transcript parse per hook run.
- A path that bypasses an entry point lists the guards it skips (form capture, ownership, queue backoff) and has one test per skip.
- An edit built from shared state while an earlier write is queued goes through the chain or is skipped while busy.
- Every delete or eviction of an entity that owns external state goes through one release path.
- Remote state is set explicitly at creation and after a restart, never assumed.
- A failed best-effort write re-arms itself with a backoff.
- Errors from fs or spawn are logged by code only (`codeFields`), never by message (messages carry paths).
- Tests never depend on file permissions or the uid (chmod is a no-op as root): inject the failure, or skip when uid 0 and restore in `finally`.
- Refusal reasons are typed values, not matched from error text.
- Anything that holds the paced queue states its worst-case duration and what `priority` items do meanwhile.
- Periodic reads of external sources have a timeout.
- A deferred action re-checks that the entity it was armed for is still current.
- Decide on state read after the last await, or set it before the await.
- Pane predicates match a fixed region of the screen, never the whole capture.
- A cross-cutting dependency (ring, digest, ownership, turn-end subscribers) is required in production constructors: no permissive default, facades included (no `?? plainRing`, no `turnEnded?`).
- A new event kind is counted at every sender, with one test per sender.
- A late binding (a `let` assigned later, a getter view, a closure over a later `const`) names its cycle in the comment above the late `let`s; before assignment it throws or is unreachable, never a silent no-op.
- A text built by `look.ts` or containing tags goes out with `parse_mode: "HTML"` at that call; its plain fallback is `plain(html)`, never the raw HTML (`scripts/fast-checks.sh` greps for it).
- Untrusted text shown to the owner is cut raw with a visible «…» (`cut(…, "…")`), then escaped; budgets count visible length.
- A persisted-file change that keeps the version literal keeps writing every field the previous reader requires, and a test parses the new output with the previous schema copied literally.
