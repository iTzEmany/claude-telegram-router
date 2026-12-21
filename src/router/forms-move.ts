import type { buttonKit } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import type { Events } from "./events.ts";
import type { Form, Q } from "./forms-native.ts";
import type { Out } from "./forms-out.ts";
import { open_ } from "./forms-render.ts";
import { tapAdd, tapDel } from "./forms-store.ts";
import { errorFields, log } from "./log.ts";
import type { Session } from "./registry.ts";

const FAILS_MAX = 5; // a move that keeps failing with an unposted question gives up after this many tries
const DELETE_LIMIT_MS = 48 * 3_600_000; // Bot API deleteMessage: only messages younger than 48 h
const MOVE_GAP_MS = 20_000; // minimum time between two moves of one form
const MOVE_DEFER_MAX_MS = 60_000; // a move waits for an idle queue at most this long
const BUMP_MS = 1500; // debounce: a burst of posts moves the form once

/** Moving the open questions to the bottom of their topic; what forms.ts hands over is its state and a few callbacks. */
export function createMove(h: {
  ctx: Pick<RouterCtx, "queue" | "groupChatId">;
  d: {
    isLive: (s: Session) => boolean;
    bumpMs?: number;
    moveGapMs?: number;
  };
  events: Events;
  out: Out;
  forms: Map<string, Form>;
  now: () => number;
  stopped: () => boolean;
  persist: () => boolean;
  renderQ: (f: Form, qi: number) => string;
  markupQ: (
    f: Form,
    qi: number,
  ) => ReturnType<ReturnType<typeof buttonKit>["keyboard"]>;
  refreshQ: (f: Form, qi: number, why?: string) => void;
  end: (f: Form, why: string, only?: number[]) => void;
  commit: (f: Form, changed: number[]) => boolean;
  record: (f: Form, qi: number, delivered: string, shown: string) => void;
  lastOpen: (f: Form) => number;
}) {
  const { ctx, d, events, out, forms, now, persist, renderQ, markupQ } = h;
  const { refreshQ, end, commit, record, lastOpen } = h;

  // Keep the open questions the last messages of their topic, in order 1..N: post the new copies first (silent
  // except the last, current choices), and only when all landed switch the mids and delete the old ones. A failed
  // send changes nothing (copies already sent are deleted): the old messages keep working and the next post
  // retries. Past 48 h a message cannot be deleted, so one silent reminder line links to the first open question
  // and that line moves instead. The same path posts a new form (no mids yet) and appended questions (`direct`).
  // Cost (shared 20/min queue): at most one scheduled move per form per MOVE_GAP_MS, each move = 2 calls per open
  // question (3 when a delete fails and the keyboard is cleared).
  async function bump(f: Form, direct = false) {
    if (!forms.has(f.id) || f.moving || h.stopped() || f.unbound) return; // the end of a move reschedules when a post arrived meanwhile
    const open = open_(f);
    if (open.length === 0) return;
    if (open.some((i) => f.qs[i]?.seq !== undefined)) return; // a queued post settles first (see createQueued in forms-queued.ts)
    clearTimeout(f.timer);
    f.timer = undefined;
    // shared budget: wait while the paced queue is busy, bounded so the questions still end up last
    if (!direct) {
      f.deferFrom ??= now();
      if (ctx.queue.size > 0 && now() - f.deferFrom < MOVE_DEFER_MAX_MS)
        return schedule(f);
    }
    f.deferFrom = undefined;
    f.moving = true;
    if (!direct) f.last = now(); // the gap counts scheduled moves; a first post or a re-post for a new form does not use it up
    const s = f.session;
    const sent: { qi: number; mid: number }[] = [];
    const ping = f.notify === true; // a form opened meanwhile sets it again
    f.notify = false;
    let done = false; // a move that landed: questions appended meanwhile are posted next
    try {
      const initial = open.every((i) => f.qs[i]?.mid === undefined);
      const unposted = open.filter((i) => f.qs[i]?.mid === undefined);
      // past 48 h the old messages cannot move: one reminder line links to them; a question appended meanwhile
      // is posted below it on its own
      const stale =
        !initial &&
        (f.rem !== undefined ||
          open.some(
            (i) =>
              f.qs[i]?.mid !== undefined &&
              now() - (f.qs[i]?.at ?? 0) >= DELETE_LIMIT_MS,
          ));
      const asReminder = stale && unposted.length === 0;
      const toSend = stale ? unposted : open;
      const sig = (i: number) =>
        renderQ(f, i) + JSON.stringify(markupQ(f, i)) + (f.qs[i]?.answer ?? "");
      const seen = open.map(sig);
      let seq0 = f.seq;
      const ring = (last: boolean) => last && ping && events.rings("form", s);
      if (asReminder) {
        const n = open.length;
        // t.me/c/<chat id without -100>/<topic id>/<message id>: https://core.telegram.org/api/links#message-links
        const link = `https://t.me/c/${String(ctx.groupChatId).replace(/^-100/, "")}/${s.threadId}/${f.qs[open[0] as number]?.mid}`;
        const text = `<a href="${link}">❓ ${n} ${n === 1 ? "domanda aperta" : "domande aperte"} ↑</a>`;
        const r = await out.post(s, text, undefined, !ring(true)).done;
        if (!r.ok || r.mid === undefined)
          throw new Error(`post ${r.ok ? "" : r.why}`);
        seq0 = f.seq; // posts counted from here on landed after this one
        const m = { message_id: r.mid };
        if (!forms.has(f.id)) return void out.del(s, m.message_id);
        // a reminder past 48 h cannot be deleted: it stays (rare: needs 48 h without any post in the topic)
        if (f.rem && now() - f.rem.at < DELETE_LIMIT_MS)
          void out.del(s, f.rem.mid);
        f.rem = { mid: m.message_id, at: now() };
        persist();
        done = true;
        if (f.seq !== seq0) schedule(f);
        return;
      }
      for (const [k, qi] of toSend.entries()) {
        if (!forms.has(f.id)) break; // ended while the first copies were in flight: no more sends
        const q = f.qs[qi] as Q;
        const p = out.post(
          s,
          renderQ(f, qi),
          markupQ(f, qi),
          !ring(k === toSend.length - 1),
        );
        q.seq = p.seq; // survives a restart: the outbox replays the post (a first post, or the copy of a move)
        persist();
        const r = await p.done;
        q.seq = undefined;
        if (!r.ok || r.mid === undefined)
          throw new Error(`post ${r.ok ? "" : r.why}`);
        if (q.mid !== undefined && forms.has(f.id)) {
          q.copy = r.mid; // tracked until the switch: a restart must not leave it live and untracked
          persist();
        }
        if (k === 0) seq0 = f.seq; // posts counted from here on landed after this one
        if (q.mid === undefined && forms.has(f.id)) {
          // a first post is the question's message from now on, and saved: a restart must not post it again
          q.mid = r.mid;
          q.at = now();
          persist();
          continue;
        }
        sent.push({ qi, mid: r.mid });
        tapAdd(q, r.mid); // taps on this copy count from now on
      }
      if (!forms.has(f.id)) {
        // completed, ended or dropped meanwhile: an old message already shows the final text, a new one gets it
        for (const { qi, mid } of sent) {
          const q = f.qs[qi] as Q;
          if (q.mid !== undefined) void out.del(s, mid);
          else {
            q.mid = mid;
            q.at = now();
            refreshQ(f, qi, f.ended ?? "domande annullate");
          }
        }
        return;
      }
      const olds = new Set<number>(); // a v1 form: all its questions share one old message
      for (const { qi, mid } of sent) {
        const q = f.qs[qi] as Q;
        if (q.mid !== undefined) {
          olds.add(q.mid);
          q.mids = new Set(); // a leftover id of an earlier failed move is dropped
          tapAdd(q, q.mid); // a tap on it before its delete lands still counts
        }
        tapDel(q, mid);
        q.copy = undefined;
        q.mid = mid;
        q.at = now();
      }
      f.fails = undefined;
      if (f.rem && !stale) {
        if (now() - f.rem.at < DELETE_LIMIT_MS) void out.del(s, f.rem.mid);
        f.rem = undefined; // the questions are below any reminder now
      }
      persist();
      done = true;
      if (!d.isLive(s)) for (const m of sent) out.clear(s, m.mid);
      for (const old of olds) {
        if (!(await out.del(s, old))) out.clear(s, old);
        for (const q of f.qs) tapDel(q, old);
      }
      // an answer or toggle landed on an old message while the copies were in flight
      open.forEach((qi, k) => {
        if (forms.has(f.id) && sig(qi) !== seen[k]) refreshQ(f, qi);
      });
      if (f.seq !== seq0) schedule(f);
    } catch (e) {
      if (f.qs.some((q) => q.seq !== undefined)) {
        for (const q of f.qs) q.seq = undefined; // a post that never landed is not queued any more
        persist();
      }
      for (const m of sent) void out.del(s, m.mid);
      f.notify ||= ping; // the post that failed still has to ring
      if (h.stopped()) return;
      log(
        f.ended === undefined && open.every((i) => f.qs[i]?.mid === undefined)
          ? "router.form_error"
          : "router.form_bump_failed",
        { pid: s.claudePid, ...errorFields(e) },
      );
      if (f.ended !== undefined || !forms.has(f.id)) return;
      if (
        open.every((i) => f.qs[i]?.mid === undefined) &&
        f.qs.some((x) => x.answer !== undefined)
      )
        giveUp(f, open); // answers already given must still reach Claude
      else if (open.every((i) => f.qs[i]?.mid === undefined)) {
        end(f, "domande annullate"); // the dialog is still open in the terminal: Claude is never told
      } else if (open.some((i) => f.qs[i]?.mid === undefined)) {
        f.fails = (f.fails ?? 0) + 1;
        if (f.fails <= FAILS_MAX)
          schedule(f); // an appended question is still unposted: try again
        else giveUp(f, open);
      }
    } finally {
      f.moving = false;
      for (const m of sent) {
        const q = f.qs[m.qi] as Q;
        tapDel(q, m.mid);
      }
      if (
        done &&
        forms.has(f.id) &&
        open_(f).some((i) => f.qs[i]?.mid === undefined)
      )
        void bump(f, true);
    }
  }

  // Moves kept failing: the questions that never got a message are withdrawn, Claude is told, the rest goes on.
  function giveUp(f: Form, open: number[]) {
    const lost = open.filter((i) => f.qs[i]?.mid === undefined);
    for (const i of lost) {
      (f.qs[i] as Q).gone = true;
      record(f, i, ": non inviata", "✖ non inviata");
    }
    f.fails = undefined;
    const mid = f.qs.find((x) => x.mid !== undefined)?.mid;
    if (f.qs.every((x) => x.gone)) end(f, "non inviata", lost);
    else if (f.qs.every((x) => x.answer !== undefined) && mid) commit(f, lost);
    else {
      const last = lastOpen(f); // «Ritira tutto» moves to the new last open question
      if (lost.some((i) => i > last)) refreshQ(f, last);
      persist();
    }
  }

  function schedule(f: Form) {
    clearTimeout(f.timer);
    const wait = Math.max(
      d.bumpMs ?? BUMP_MS,
      f.last + (d.moveGapMs ?? MOVE_GAP_MS) - now(),
    );
    f.timer = setTimeout(() => void bump(f), wait);
    f.timer.unref?.();
  }

  return { bump, schedule };
}
