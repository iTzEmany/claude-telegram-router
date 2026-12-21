import { GrammyError } from "grammy";
import { escapeHtml, visibleLength } from "../shared/text.ts";
import type { RouterCtx } from "./context.ts";
import { stateRow } from "./digest.ts";
import { type Events, SILENT } from "./events.ts";
import { errorFields, log } from "./log.ts";
import { head, ICON } from "./look.ts";
import { quietHhmm } from "./quiet.ts";
import type { Session } from "./registry.ts";
import type { RouterState } from "./state.ts";
import {
  EDIT_GONE,
  GONE_PATTERNS,
  NOT_MODIFIED,
  TOPIC_NOT_MODIFIED,
} from "./tg-errors.ts";

type ChatState = "working" | "waiting" | "idle";
// D-123: the topic icon and the dashboard line follow these emoji (the icon id is looked up by emoji).
const EMOJI: Record<ChatState, string> = {
  working: "⚡",
  waiting: "❓",
  idle: "☕",
};
export const REMINDER_TEXT = "⏰ ti aspetto da 15 min";
const VS16 = /\uFE0F/g; // Telegram lists its icon emoji with a variation selector (⚡️ ☕️)
const plain = (e: string) => e.replace(VS16, "");
const DASH_LIMIT = 4096;
const BUSY_RETRY_MS = 1000; // icon and dashboard edits wait this long while the paced queue has a backlog
const ICONS_RETRY_MS = 10 * 60_000;
const REFRESH_MS = 60_000; // «aspetta da Nm» and «bloccata da Nm» move with the clock
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
const backoff = (n: number) =>
  Math.min(RETRY_BASE_MS * 2 ** Math.max(0, n - 1), RETRY_MAX_MS);
const MAX_ICON_FAILS = 5;

type Timer = ReturnType<typeof setTimeout>;
type Entry = {
  s: Session;
  working: boolean;
  holds: Set<string>; // open forms and pending permissions: any of them = waiting
  st: ChatState;
  applied?: ChatState; // what the topic icon shows; unknown until the first edit succeeds (new and restored topics are not assumed ☕)
  fails: number; // consecutive failed icon edits (backoff)
  stuckSince?: number; // R-72: set by stuck.ts while an alert is open
  waitingSince: number;
  iconTimer?: Timer; // debounce of the icon edit; lives until it fires or the session is dropped
  reminder?: Timer; // 15 min after entering waiting; cleared on leaving waiting or on drop
  reminded: boolean;
};

/**
 * Per-chat state (R-58), the pinned dashboard in General (R-59), the 15-minute reminder (R-60) and the `/mute` flag (R-42).
 * `timer` and `now` are injectable so tests drive a fake clock.
 */
export function createStatus(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId" | "outbox">,
  opts: {
    state: RouterState;
    save: () => void;
    now?: () => number;
    timer?: { set(fn: () => void, ms: number): Timer; clear(t: Timer): void };
    debounceMs?: number; // ⚡ / ❓ settle time
    idleMs?: number; // ☕ settle time: the longest, it is the least useful edit
    dashboardMs?: number;
    reminderMs?: number;
    events: Events; // R-101 feed
    quietUntil?: () => number | undefined; // dashboard line (R-99)
  },
) {
  const now = opts.now ?? Date.now;
  const { events } = opts;
  const timer = opts.timer ?? {
    set: (fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    },
    clear: clearTimeout,
  };
  const debounceMs = opts.debounceMs ?? 3000;
  const idleMs = opts.idleMs ?? 60_000;
  const dashboardMs = opts.dashboardMs ?? 10_000;
  const reminderMs = opts.reminderMs ?? 15 * 60_000;
  const entries = new Map<number, Entry>();
  const muted = new Set<number>(); // pids; memory only, gone with the chat
  const icons = new Map<ChatState, string>();
  let iconsReady: Promise<void> = Promise.resolve();
  let iconsLoaded = false;
  let iconsAt = Number.NEGATIVE_INFINITY; // last attempt

  /** Resolve the custom-emoji ids once; a failure or a missing emoji leaves icons unchanged. */
  function init(): Promise<void> {
    iconsAt = now();
    iconsReady = ctx.api.getForumTopicIconStickers().then(
      (list) => {
        iconsLoaded = true;
        for (const st of Object.keys(EMOJI) as ChatState[]) {
          const f = list.find((x) => plain(x.emoji ?? "") === plain(EMOJI[st]));
          if (f?.custom_emoji_id) icons.set(st, f.custom_emoji_id);
        }
      },
      (e) => log("router.status_icons_error", errorFields(e)),
    );
    return iconsReady;
  }

  const entry = (s: Session): Entry => {
    let e = entries.get(s.claudePid);
    if (e) e.s = s; // /resume keeps the pid with a new session object
    if (!e) {
      e = {
        s,
        working: false,
        holds: new Set(),
        st: "idle",
        fails: 0,
        waitingSince: 0,
        reminded: false,
      };
      entries.set(s.claudePid, e);
      const created = e;
      created.iconTimer = timer.set(() => void applyIcon(created), idleMs); // set the icon explicitly: nothing is assumed
      dashDirty();
    }
    return e;
  };

  // ---- icon ----
  async function applyIcon(e: Entry) {
    e.iconTimer = undefined;
    const want = e.st;
    if (want === e.applied || e.s.threadId === null) return;
    if (ctx.queue.size > 0) {
      // real messages come first: try again when the queue is empty (latest wanted icon only)
      e.iconTimer = timer.set(() => void applyIcon(e), BUSY_RETRY_MS);
      return;
    }
    await iconsReady;
    const id = icons.get(want);
    if (!id) return;
    const threadId = e.s.threadId;
    try {
      await ctx.queue.push(() =>
        ctx.api.editForumTopic(ctx.groupChatId, threadId, {
          icon_custom_emoji_id: id,
        }),
      );
      e.applied = want;
      e.fails = 0;
    } catch (err) {
      const api = err instanceof GrammyError ? err : null;
      if (api && TOPIC_NOT_MODIFIED.test(api.description)) {
        e.applied = want; // already showing it
        e.fails = 0;
        return;
      }
      log("router.status_icon_error", {
        pid: e.s.claudePid,
        ...errorFields(err),
      });
      // gone topic or too many failures: give up until the next state change
      if (api && GONE_PATTERNS.some((p) => p.test(api.description))) return;
      // re-arm with a backoff (a newer change replaces the timer; a dropped chat is not retried)
      if (
        entries.get(e.s.claudePid) === e &&
        !e.iconTimer &&
        !stopped &&
        e.fails + 1 < MAX_ICON_FAILS
      )
        e.iconTimer = timer.set(() => void applyIcon(e), backoff(++e.fails));
    }
  }

  // ---- reminder ----
  function remind(e: Entry) {
    e.reminder = undefined;
    if (e.st !== "waiting" || e.reminded) return;
    e.reminded = true;
    const { rings } = events.emit("reminder", e.s);
    if (e.s.threadId === null) return;
    // rings even when muted (D-124); a durable notice (outbox)
    ctx.outbox.put({
      pid: e.s.claudePid,
      thread: e.s.threadId,
      kind: "notice",
      op: { m: "send", text: REMINDER_TEXT },
      silent: !rings,
    });
  }

  // ---- dashboard ----
  let dashTimer: Timer | undefined; // trailing flush; lives until it fires or stop()
  let dashAt = now(); // last write; the first one waits a full dashboardMs after start
  let dashText = "";
  let dashBusy: Promise<void> = Promise.resolve();
  let pinLogged = false;
  let stopped = false;
  let dashFails = 0;
  let refreshTimer: Timer | undefined;

  // While a chat waits or is stuck the minutes on its line must move: dirty the dashboard every minute.
  function armRefresh() {
    if (refreshTimer || stopped) return;
    if (
      ![...entries.values()].some(
        (e) => e.st === "waiting" || e.stuckSince !== undefined,
      )
    )
      return;
    refreshTimer = timer.set(() => {
      refreshTimer = undefined;
      dashDirty();
      armRefresh();
    }, REFRESH_MS);
  }

  const render = () => {
    const t = now();
    const q = opts.quietUntil?.();
    const quiet =
      q !== undefined && q > t
        ? `\n${ICON.quiet} silenzio fino alle ${quietHhmm(q)}`
        : "";
    if (entries.size === 0)
      return `${head(ICON.sessions, "Chat attive")}\nnessuna chat attiva${quiet}`;
    const rows = [...entries.values()].map((e) => {
      const wait =
        e.st === "waiting"
          ? `da ${Math.max(1, Math.floor((t - e.waitingSince) / 60_000))}m`
          : "";
      // a stuck chat shows only the stuck state word, never «al lavoro» next to it (F-28)
      if (e.stuckSince !== undefined)
        return stateRow(
          "stuck",
          escapeHtml(e.s.topicName ?? "chat"),
          `da ${Math.max(1, Math.floor((t - e.stuckSince) / 60_000))}m`,
        );
      return stateRow(e.st, escapeHtml(e.s.topicName ?? "chat"), wait);
    });
    // the cap is on visible text: whole rows are dropped, never a cut through a tag
    let out = head(ICON.sessions, "Chat attive");
    const tail = quiet;
    for (const r of rows) {
      if (visibleLength(`${out}\n${r}…${tail}`) > DASH_LIMIT) {
        out += "\n…";
        break;
      }
      out += `\n${r}`;
    }
    return out + tail;
  };

  function dashFire() {
    dashTimer = undefined;
    if (ctx.queue.size > 0) {
      dashTimer = timer.set(dashFire, BUSY_RETRY_MS); // never ahead of real messages
      return;
    }
    dashBusy = dashBusy
      .then(async () => {
        await writeDash();
        dashFails = 0;
      })
      .catch((err) => {
        log("router.status_dashboard_error", errorFields(err));
        // re-arm with a backoff instead of waiting for another change
        if (!dashTimer && !stopped)
          dashTimer = timer.set(dashFire, backoff(++dashFails));
      });
  }
  function dashDirty() {
    if (dashTimer || stopped) return;
    dashTimer = timer.set(
      dashFire,
      Math.max(0, dashboardMs - (now() - dashAt)),
    );
  }

  async function createDash(text: string) {
    const m = await ctx.queue.push(() =>
      ctx.api.sendMessage(ctx.groupChatId, text, {
        ...SILENT,
        parse_mode: "HTML",
      }),
    );
    opts.state.dashboardMessageId = m.message_id;
    opts.save();
    try {
      await ctx.queue.push(() =>
        ctx.api.pinChatMessage(ctx.groupChatId, m.message_id, {
          ...SILENT,
        }),
      );
    } catch (err) {
      if (!pinLogged)
        log("router.status_dashboard_pin_failed", errorFields(err));
      pinLogged = true;
    }
  }

  async function writeDash() {
    const text = render();
    if (text === dashText) return;
    if (entries.size === 0 && opts.state.dashboardMessageId === undefined)
      return; // nothing to show and nothing to update
    dashAt = now();
    const id = opts.state.dashboardMessageId;
    if (id !== undefined) {
      try {
        await ctx.queue.push(() =>
          ctx.api.editMessageText(ctx.groupChatId, id, text, {
            parse_mode: "HTML",
          }),
        );
        dashText = text;
        return;
      } catch (err) {
        const api = err instanceof GrammyError ? err : null;
        if (api && NOT_MODIFIED.test(api.description)) {
          dashText = text;
          return;
        }
        if (!(api && EDIT_GONE.test(api.description))) throw err;
      }
    }
    await createDash(text); // first time, or the message vanished: one new post + pin
    dashText = text;
  }

  // ---- state machine ----
  function recompute(e: Entry) {
    const st: ChatState =
      e.holds.size > 0 ? "waiting" : e.working ? "working" : "idle";
    if (st === e.st) return;
    const was = e.st;
    e.st = st;
    e.fails = 0; // a new wanted icon gets a fresh set of attempts
    if (st === "waiting") {
      e.waitingSince = now();
      if (!e.reminded && !e.reminder)
        e.reminder = timer.set(() => remind(e), reminderMs);
    } else if (was === "waiting") {
      if (e.reminder) timer.clear(e.reminder);
      e.reminder = undefined;
      e.reminded = false;
    }
    if (e.iconTimer) timer.clear(e.iconTimer);
    e.iconTimer = timer.set(
      () => void applyIcon(e),
      st === "idle" ? idleMs : debounceMs,
    );
    if (!iconsLoaded && now() - iconsAt >= ICONS_RETRY_MS) void init();
    dashDirty();
    armRefresh();
  }

  return {
    init,
    /** mirror: a turn is running / has ended. */
    working(s: Session) {
      const e = entry(s);
      e.working = true;
      recompute(e);
    },
    idle(s: Session) {
      const e = entry(s);
      e.working = false;
      recompute(e);
    },
    /** forms and permissions: `key` identifies one open form or pending permission; any holds = waiting. */
    hold(s: Session, key: string) {
      const e = entry(s);
      e.holds.add(key);
      recompute(e);
    },
    release(s: Session, key: string) {
      const e = entries.get(s.claudePid);
      if (!e?.holds.delete(key)) return;
      recompute(e);
    },
    /** A final or a terminal prompt means every pending permission was answered (a pending one blocks the turn). */
    releasePerms(s: Session) {
      const e = entries.get(s.claudePid);
      if (!e) return;
      for (const k of [...e.holds]) if (k.startsWith("p:")) e.holds.delete(k);
      recompute(e);
    },
    /** A turn is running (mirror: prompt seen, no final yet), whatever the typing indicator does. */
    running: (s: Session) => entries.get(s.claudePid)?.working ?? false,
    /** True while the chat has an open form or pending permission. */
    waiting: (s: Session) => (entries.get(s.claudePid)?.holds.size ?? 0) > 0,
    /** R-72: stuck.ts reports the start of an open alert (undefined = none). */
    stuck(s: Session, since: number | undefined) {
      const e = entries.get(s.claudePid);
      if (!e || e.stuckSince === since) return;
      e.stuckSince = since;
      dashDirty();
      armRefresh();
    },
    /** Ensure the dashboard is written once (after init, with chats restored). */
    refresh: dashDirty,
    /** `/mute`: toggles; returns true when now muted. */
    toggleMute(s: Session): boolean {
      if (muted.delete(s.claudePid)) return false;
      muted.add(s.claudePid);
      return true;
    },
    // The one place that decides whether a mirror final stays silent for mute.
    isMuted: (s: Pick<Session, "claudePid">) => muted.has(s.claudePid),
    /** Current state for the R-101 digest; undefined for a chat not tracked. */
    stateOf(pid: number): ChatState | "stuck" | undefined {
      const e = entries.get(pid);
      return e && (e.stuckSince !== undefined ? "stuck" : e.st);
    },
    /** Session ended: forget it (the topic closes, so no ☕ edit). */
    drop(s: Session) {
      const e = entries.get(s.claudePid);
      if (e) {
        if (e.iconTimer) timer.clear(e.iconTimer);
        if (e.reminder) timer.clear(e.reminder);
        entries.delete(s.claudePid);
        dashDirty();
      }
      muted.delete(s.claudePid);
    },
    stop() {
      stopped = true;
      for (const e of entries.values()) {
        if (e.iconTimer) timer.clear(e.iconTimer);
        if (e.reminder) timer.clear(e.reminder);
      }
      if (dashTimer) timer.clear(dashTimer);
      if (refreshTimer) timer.clear(refreshTimer);
      entries.clear();
    },
    /** tests: resolves when the queued dashboard write has finished. */
    settled: () => dashBusy,
  };
}
