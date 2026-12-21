import { GrammyError } from "grammy";
import type { PluginMessage } from "../shared/protocol.ts";
import type { RouterCtx } from "./context.ts";
import { type Events, SILENT } from "./events.ts";
import { errorFields, log } from "./log.ts";
import { head, ICON, notice, plain } from "./look.ts";
import { SESSION_UUID, type Session } from "./registry.ts";
import type { RouterState } from "./state.ts";
import { EDIT_GONE, NOT_MODIFIED } from "./tg-errors.ts";
import type { SendInTopic } from "./topic-send.ts";

type StatsMsg = Extract<PluginMessage, { type: "stats" }>;
// text = last rendered text written to Telegram in `thread`; latest = newest values; at = last write.
type Entry = {
  text: string;
  thread?: number;
  id?: number; // the message of `thread`, kept in memory for a thread without a topic record
  latest: string;
  model?: string; // last status-line model id, for the ✓ of /modello
  at: number;
  warned: boolean;
  pinLogged: boolean;
  timer?: ReturnType<typeof setTimeout>;
  chain: Promise<void>;
};

const WARN_AT = 80;
const CONTEXT_WARN = notice(ICON.warn, "Contesto", "all'80%: valuta /compact");
const HTML = {
  parse_mode: "HTML",
  link_preview_options: { is_disabled: true },
} as const;

// Same rule as hooks/tgrouter-statusline.py: half-up rounding, M from 999.95k.
const half = (x: number) => Math.floor(x + 0.5);
const tokens = (n: number) =>
  n < 1000
    ? String(n)
    : half(n / 100) / 10 >= 1000
      ? `${(half(n / 1e5) / 10).toFixed(1)}M`
      : `${(half(n / 100) / 10).toFixed(1)}k`;

// Round the shortest decimal repr half-up (like Python's Decimal(repr(c))), not the binary float: 1.005 -> 1.01.
export const usd = (c: number) => {
  const [mant, exp] = String(c).split("e");
  return `$${(half(Number(`${mant}e${Number(exp ?? 0) + 2}`)) / 100).toFixed(2)}`;
};
export const pct = (p: number) => `${half(p)}%`;
export { tokens };

/** The pin (F-36): one line, `📊 Sessione · $0.40 · 12.3k token · 41% contesto`. */
export const renderStats = (m: StatsMsg) =>
  head(
    ICON.stats,
    "Sessione",
    `${usd(m.costUsd)} · ${tokens(m.tokens)} token · ${m.contextPct === null ? "—" : pct(m.contextPct)} contesto`,
  );

/** One pinned stats message per topic; its id lives in the topic record of state.json. */
export function createStats(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId" | "outbox">,
  opts: {
    state: RouterState;
    save: () => void;
    sendInTopic: SendInTopic;
    editMs?: number;
    posted?: (threadId: number) => void; // the pin makes Telegram post a service message in the topic
    maxDeferMs?: number;
    events: Events; // R-101 feed
    onCost?: (s: Session, costUsd: number, sessionId?: string) => void; // spending accumulation (costs.ts)
  },
) {
  const editMs = opts.editMs ?? 10_000;
  const { events } = opts;
  // Budget (shared 20/min queue): one edit per editMs per session = 6/min each; while the queue is busy the
  // edit waits (latest values win) for at most maxDeferMs since the last write, then goes anyway.
  const maxDeferMs = opts.maxDeferMs ?? 60_000;
  const entries = new Map<number, Entry>();

  async function write(s: Session, e: Entry, text: string) {
    await opts.sendInTopic(s, async (threadId) => {
      if (e.text === text && e.thread === threadId) return;
      e.at = Date.now();
      // the record's id belongs to this thread (Topics drops it when the thread is recreated)
      const rec = opts.state.topics.find((t) => t.threadId === threadId);
      const done = () => {
        e.text = text;
        e.thread = threadId;
      };
      const id =
        rec?.statsMessageId ?? (e.thread === threadId ? e.id : undefined);
      if (id !== undefined) {
        try {
          await ctx.queue.push(() =>
            ctx.api.editMessageText(ctx.groupChatId, id, text, HTML),
          );
          return done();
        } catch (err) {
          const api = err instanceof GrammyError ? err : null;
          if (api && NOT_MODIFIED.test(api.description)) return done();
          if (!(api && EDIT_GONE.test(api.description))) throw err;
        }
      }
      const m = await ctx.queue.push(() =>
        ctx.api.sendMessage(ctx.groupChatId, text, {
          ...HTML,
          message_thread_id: threadId,
          ...SILENT,
        }),
      );
      done();
      e.id = m.message_id;
      if (rec) {
        rec.statsMessageId = m.message_id;
        opts.save();
      }
      try {
        await ctx.queue.push(() =>
          ctx.api.pinChatMessage(ctx.groupChatId, m.message_id, {
            ...SILENT,
          }),
        );
      } catch (err) {
        if (!e.pinLogged) log("router.stats_pin_failed", errorFields(err));
        e.pinLogged = true;
      }
      opts.posted?.(threadId);
    });
  }

  // Per-session order; failures are logged (ids only) and the next stats retries.
  const run = (s: Session, e: Entry, job: () => Promise<unknown>) => {
    e.chain = e.chain.then(job).then(
      () => {},
      (err) =>
        log("router.stats_error", { pid: s.claudePid, ...errorFields(err) }),
    );
  };

  function flush(s: Session, e: Entry, force = false) {
    clearTimeout(e.timer);
    e.timer = undefined;
    if (!force && ctx.queue.size > 0 && Date.now() - e.at < maxDeferMs) {
      e.timer = setTimeout(() => flush(s, e), Math.min(editMs, 1000));
      e.timer.unref?.();
      return;
    }
    run(s, e, () => write(s, e, e.latest));
  }

  return {
    handle(s: Session, msg: StatsMsg) {
      let e = entries.get(s.claudePid);
      const first = !e;
      if (!e) {
        e = {
          text: "",
          latest: "",
          at: 0,
          warned: false,
          pinLogged: false,
          chain: Promise.resolve(),
        };
        entries.set(s.claudePid, e);
      }
      e.latest = renderStats(msg);
      opts.onCost?.(s, msg.costUsd, msg.sessionId);
      if (msg.sessionId && SESSION_UUID.test(msg.sessionId))
        s.statusSessionId = msg.sessionId;
      if (msg.model) e.model = msg.model;
      if (
        msg.contextPct !== null &&
        half(msg.contextPct) >= WARN_AT &&
        !e.warned
      ) {
        e.warned = true;
        events.emit("context_warning", s);
        if (s.threadId !== null)
          ctx.outbox.put({
            pid: s.claudePid,
            thread: s.threadId,
            kind: "notice",
            op: { m: "send", text: plain(CONTEXT_WARN), html: CONTEXT_WARN },
            silent: !events.rings("context_warning", s),
          });
      }
      if (e.timer) return; // the trailing edit sends the latest values
      const wait = first ? 0 : Math.max(0, editMs - (Date.now() - e.at));
      if (wait === 0) flush(s, e);
      else {
        e.timer = setTimeout(() => flush(s, e), wait);
        e.timer.unref?.();
      }
    },
    model: (s: Session) => entries.get(s.claudePid)?.model,
    drop(s: Session) {
      const e = entries.get(s.claudePid);
      if (e?.timer) flush(s, e, true); // the last update still reaches the message
      entries.delete(s.claudePid);
    },
    stop() {
      for (const e of entries.values()) clearTimeout(e.timer);
      entries.clear();
    },
  };
}
