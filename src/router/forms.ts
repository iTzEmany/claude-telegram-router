import type { CallbackQuery } from "grammy/types";
import type { WireQuestions } from "../shared/protocol.ts";
import { bound, buttonKit, INACTIVE } from "./buttons.ts";
import type { Conn } from "./conn.ts";
import type { RouterCtx } from "./context.ts";
import { type Events, SILENT } from "./events.ts";
import { createMove } from "./forms-move.ts";
import {
  createNative,
  type Form,
  type NativeDeps,
  type Q,
} from "./forms-native.ts";
import { createOpen } from "./forms-open.ts";
import { createOut } from "./forms-out.ts";
import { createQueued } from "./forms-queued.ts";
import { lastOpen, letter, markupQ, open_, renderQ } from "./forms-render.ts";
import {
  loadForms,
  markApplied,
  ownsMid,
  snapshot,
  writeForms,
} from "./forms-store.ts";
import {
  createWithdraw,
  OTHER_TTL_MS,
  type Other,
  type Waiting,
} from "./forms-withdraw.ts";
import { errorFields, log } from "./log.ts";
import { ICON, notice } from "./look.ts";
import type { Session } from "./registry.ts";
import { dialogTextOk, MAX_CHARS } from "./terminal.ts";
import type { SendInTopic } from "./topic-send.ts";

// Native AskUserQuestion forms: one Telegram message per question, each with its own buttons: `f:<formId>:<q>:<n|i|x|d|c>` (option, other, skip, confirm),
// legacy one-message forms (`f:<formId>:c` confirm all, `f:<formId>:w` withdraw the form) still work; `f:<formId>:s` skips the reason.
// formId carries a per-boot random prefix, so buttons of a form closed before a restart never match a new one.
// Open forms and answers not yet delivered survive a restart in `forms.json` (same ids); a restored form is
// "unbound" (stub session) until its chat (same claudePid) says hello: option taps and Conferma apply meanwhile.
// Question and answer text is never logged.

const MAX_DONE = 500;
const REBIND_MS = 24 * 3_600_000; // a restored form whose chat does not come back within this is dropped
const SWEEP_MS = 3_600_000; // how often unbound forms past REBIND_MS are dropped
const BUSY = "invio in corso, riprova tra poco";
const HTML = { parse_mode: "HTML" } as const;

export function createForms(
  ctx: Pick<
    RouterCtx,
    "api" | "queue" | "groupChatId" | "ownership" | "chains" | "outbox"
  >,
  d: NativeDeps & {
    isLive: (s: Session) => boolean;
    touch: (s: Session) => void;
    sendInTopic: SendInTopic;
    /** The api without the «a message was posted» hook: the form's own posts must not trigger a bump. */
    rawApi?: RouterCtx["api"];
    bumpMs?: number;
    moveGapMs?: number;
    now?: () => number;
    events: Events; // R-101 feed
    /** `<state>/forms.json`; absent = memory only. */
    file?: string;
    /** At load: a form whose claude process is gone is dropped. */
    isAlive?: (pid: number) => boolean;
  },
) {
  const { events } = d;
  const { keyboard, answer, clearKeyboard } = buttonKit(ctx);
  const bootId = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  const forms = new Map<string, Form>();
  const other = new Map<Session, Other>(); // pending «Altro» per topic; q = -1: the reason of a withdrawn form
  const waiting = new Map<string, Waiting>(); // withdrawn forms by id, until the reason is in
  const done = new Map<string, string>(); // ids of closed forms -> what a late tap says
  const now = () => (d.now ?? Date.now)();
  const api = d.rawApi ?? ctx.api;
  const out = createOut(ctx);
  const native = createNative({
    ctx,
    d,
    events,
    api,
    out,
    forms,
    keyboard,
    clearKeyboard,
    newId: () => opener.newId(),
    open_,
    renderQ,
    refreshQ,
    end,
    startWithdraw: (...a) => wd.startWithdraw(...a),
    bump: (f, direct) => bump(f, direct),
    persist,
    stopped: () => stopped,
  });
  const {
    pressNative,
    rebindPress,
    withdrawNative,
    typeReason,
    domande,
    repost,
    openFromWaiter,
  } = native;
  let stopped = false;
  let saveFailed = false;
  const applied = new Set<string>(); // callback query ids already applied (Telegram re-delivers unconfirmed updates)
  const stale = (since: number | undefined) =>
    since !== undefined && now() - since > REBIND_MS;

  // Every state change rewrites the whole file (small: <= MAX_FORMS forms). A failed write keeps the forms in memory.
  // True = the file matches memory (or there is no file).
  function persist(): boolean {
    if (!d.file) return true;
    if (stopped) return false;
    const pend = (f: Form) => {
      const p = other.get(f.session);
      return p?.form === f ? p.q : undefined;
    };
    saveFailed = !writeForms(
      d.file,
      snapshot(forms.values(), pend, applied),
      saveFailed,
    );
    return !saveFailed;
  }

  // Restored forms whose chat did not come back within REBIND_MS.
  function sweep() {
    let n = 0;
    for (const f of [...forms.values()])
      if (f.unbound && stale(f.since)) {
        n++;
        end(f, "domande annullate");
      }
    if (n > 0) {
      log("router.forms_dropped", { n });
      persist();
    }
  }

  function load() {
    if (!d.file) return;
    const r = loadForms(d.file, { isAlive: d.isAlive, stale, now });
    if (!r) return;
    const legacy: Form[] = []; // pre-Phase-36 `ask` forms: their answers can no longer be delivered
    let hinted = false; // the file still says «Altro» pending: rewrite it without
    for (const f of r.forms) {
      forms.set(f.id, f);
      if (f.toolUseId === undefined) {
        legacy.push(f); // ended once everything is loaded: end() persists
        continue;
      }
      f.qs.forEach((q, i) => {
        if (!q.hint) return;
        hinted = true;
        refreshQ(f, i);
      });
    }
    // dropped forms: their queued posts must not land (one in doubt is closed by a ref edit, wherever it lands)
    for (const o of r.orphans)
      if (!ctx.outbox.cancel(o.seq, o.session.claudePid))
        out.edit(o.session, { ref: o.seq }, "❓ domande annullate");
    for (const f of r.forms)
      for (const q of f.qs) {
        if (q.copy === undefined) continue;
        if (q.mid !== undefined) void out.del(f.session, q.mid); // the move landed before the restart
        q.mid = q.copy;
        q.at = now();
        q.copy = undefined;
        hinted = true; // rewrite the file
      }
    for (const f of r.forms)
      for (const q of f.qs) if (q.seq !== undefined) queued.settle(f, q, q.seq);
    for (const id of r.applied) applied.add(id);
    for (const f of legacy) end(f, "domande annullate");
    if (r.dropped > 0) log("router.forms_dropped", { n: r.dropped });
    if (r.dropped > 0 || hinted) persist();
  }

  // Edit one question message: an answered one (or one with `why`) loses its keyboard.
  function refreshQ(f: Form, qi: number, why?: string) {
    const q = f.qs[qi];
    const mid = q?.mid;
    if (!q || mid === undefined) return;
    // a v1 message is shared by several questions: editing it would show one question and drop the others' buttons
    const sharing = f.qs.some((o, i) => i !== qi && o.mid === mid);
    if (sharing) {
      if (
        f.qs.some(
          (o, i) =>
            i !== qi &&
            o.mid === mid &&
            o.answer === undefined &&
            forms.has(f.id),
        )
      )
        schedule(f); // the open ones get their own messages
      else out.clear(f.session, mid);
      return;
    }
    const text = renderQ(f, qi, why);
    const reply_markup =
      q.answer !== undefined || why !== undefined
        ? undefined
        : markupQ(keyboard, f, qi);
    out.edit(f.session, mid, text, reply_markup);
  }

  function forget(f: Form) {
    clearTimeout(f.timer);
    f.timer = undefined;
    if (f.rem) void out.del(f.session, f.rem.mid);
    if (f.warn !== undefined) void clearKeyboard(ctx.groupChatId, f.warn);
    forms.delete(f.id);
    d.status?.release(f.session, `f:${f.id}`);
    if (other.get(f.session)?.form === f) other.delete(f.session);
    persist();
  }

  // The form is over without delivery: its unanswered questions (or `only`) show why and lose their buttons; a
  // message still in flight gets the text when it lands (`ended`).
  function end(f: Form, why: string, only?: number[]) {
    const qis = only ?? open_(f);
    forget(f);
    if (!f.late) d.asks?.closeFor(f); // a terminal answer does not stop the waiting hook by itself
    f.ended = why;
    for (const qi of f.qs.keys()) queued.drop(f, qi, why); // every question, also those the caller closes itself
    for (const qi of qis) refreshQ(f, qi, why);
  }

  const record = (f: Form, qi: number, delivered: string, shown: string) => {
    const q = f.qs[qi] as Q;
    q.answer = delivered;
    q.shown = shown;
    q.hint = undefined;
  };

  // After answers were recorded (`changed`): deliver when the form is complete; the answered messages are edited either way.
  function commit(f: Form, changed: number[]): boolean {
    if (!f.qs.every((x) => x.answer !== undefined)) {
      for (const qi of changed) refreshQ(f, qi);
      const last = lastOpen(f); // «Ritira tutto» moves to the new last open question
      if (changed.some((i) => i > last)) refreshQ(f, last);
      persist();
      return false;
    }
    // the answers stay shown and the form waits for question_end; the keys are pressed now
    for (const qi of changed) refreshQ(f, qi);
    persist();
    if (!f.unbound) void pressNative(f);
    return true;
  }

  function close(f: Form, tap: string) {
    done.set(f.id, tap);
    bound(done, MAX_DONE);
  }

  const mover = createMove({
    ctx,
    d,
    events,
    out,
    forms,
    now,
    stopped: () => stopped,
    persist,
    renderQ,
    markupQ: (f, qi) => markupQ(keyboard, f, qi),
    refreshQ,
    end,
    commit,
    record,
    lastOpen,
  });
  const { bump, schedule } = mover;
  const queued = createQueued(ctx, out, { forms, now, end, persist, schedule });
  const wd = createWithdraw({
    ctx,
    d,
    api,
    keyboard,
    clearKeyboard,
    now,
    other,
    waiting,
    record,
    end,
    close,
    typeReason,
  });
  const { setOther, finishWithdraw } = wd;
  const opener = createOpen({
    forms,
    d,
    events,
    bootId,
    bump,
    end,
    close,
    refreshQ,
  });
  const { openNative, closeNative } = opener;
  load();
  const sweeper = d.file ? setInterval(sweep, SWEEP_MS) : undefined;
  sweeper?.unref?.();

  async function onCallback(
    q: CallbackQuery,
    chat: number,
    mid: number,
    parts: string[],
  ) {
    if (applied.has(q.id)) return void (await answer(q.id));
    const f = forms.get(parts[1] ?? "");
    const whole = parts[2] === "c" || parts[2] === "w" || parts[2] === "s";
    const act = whole ? (parts[2] as string) : (parts[3] ?? "");
    if (act === "s" && parts[2] === "s") {
      const w = waiting.get(parts[1] ?? "");
      if (!w) {
        await answer(q.id, done.get(parts[1] ?? "") ?? INACTIVE);
        return void clearKeyboard(chat, mid);
      }
      if (!d.isLive(w.form.session))
        return void (await answer(q.id, "chat non connessa: riprova tra poco"));
      finishWithdraw(w.form);
      return void (await answer(q.id));
    }
    if (parts[2] === "r" || parts[2] === "m") {
      const nf = forms.get(parts[1] ?? "");
      if (!nf || nf.toolUseId === undefined) {
        await answer(q.id, done.get(parts[1] ?? "") ?? INACTIVE);
        return void clearKeyboard(chat, mid);
      }
      if (nf.unbound || !d.isLive(nf.session))
        return void (await answer(q.id, "riprova tra poco"));
      if (mid !== nf.warn) {
        await answer(q.id, INACTIVE); // a button of an older warning
        return void clearKeyboard(chat, mid);
      }
      markApplied(applied, q.id);
      if (nf.pressing) return void (await answer(q.id, BUSY));
      await answer(q.id);
      return parts[2] === "r" ? void pressNative(nf) : void repost(nf);
    }
    const qi = whole ? -1 : /^\d$/.test(parts[2] ?? "") ? Number(parts[2]) : -1;
    const fq = f?.qs[qi];
    // a message is the question's own: its current one, the copy of a move in flight, or the old one being deleted
    const owns = (x: Q | undefined) => ownsMid(x, mid);
    if (
      (f && fq && owns(fq) && fq.answer !== undefined) ||
      (!f && done.has(parts[1] ?? ""))
    )
      return void (await answer(
        q.id,
        done.get(parts[1] ?? "") ?? "già risposto",
      ));
    // a tap counts on the message of its own question (a v1 form: its one message, for every question)
    if (!f || !(whole ? f.qs.some(owns) : owns(fq))) {
      await answer(q.id, INACTIVE);
      return void clearKeyboard(chat, mid);
    }
    if (f.unbound && stale(f.since)) {
      log("router.forms_dropped", { n: 1 });
      end(f, "domande annullate");
      return void (await answer(q.id, INACTIVE));
    }
    // Briefly disconnected (the chat may reconnect): keep the buttons. A restored form takes letters and Conferma
    // before its chat is back; «Altro» and withdraws need the chat.
    if (
      f.unbound
        ? act === "x" || act === "w" || act === "d"
        : !d.isLive(f.session)
    )
      return void (await answer(q.id, "riprova tra poco"));
    if (act === "n") return void (await answer(q.id, "scegli una lettera"));
    // saved by the next persist(), in the same write as the change this tap makes
    markApplied(applied, q.id);
    if (act === "c") return confirm(q, f, mid, whole ? undefined : qi);
    if (act === "w" || act === "d") {
      // before any await: the first tap wins; the form is withdrawn whole (Escape cancels the whole dialog)
      if (f.pressing) return void (await answer(q.id, BUSY));
      void withdrawNative(f, mid, q.from);
      return void (await answer(q.id));
    }
    if (!fq) return;
    if (act === "x") {
      setOther(f.session, { form: f, q: qi, at: now() });
      persist();
      if (fq.hint) {
        fq.hint = undefined;
        refreshQ(f, qi);
      }
      await answer(q.id);
      const s = f.session;
      return void d
        .sendInTopic(s, (threadId) =>
          ctx.queue.push(() =>
            api.sendMessage(
              ctx.groupChatId,
              `scrivi la risposta alla domanda ${qi + 1}`,
              {
                message_thread_id: threadId,
                ...SILENT,
                reply_markup: { force_reply: true },
              },
            ),
          ),
        )
        .catch((e) =>
          log("router.form_error", { pid: s.claudePid, ...errorFields(e) }),
        );
    }
    const i = /^\d$/.test(act) ? Number(act) : -1;
    if (i < 0 || i >= fq.def.options.length) return void (await answer(q.id));
    if (!fq.def.multiSelect) {
      fq.chosen = new Set([i]);
      record(f, qi, letter(i), letter(i));
      return void (await reply(q, commit(f, [qi])));
    }
    if (!fq.chosen.delete(i)) fq.chosen.add(i);
    persist();
    await answer(q.id);
    refreshQ(f, qi);
  }

  const reply = (q: CallbackQuery, sentAll: boolean) =>
    answer(q.id, sentAll ? "inviato" : "registrato");

  // «Conferma»: `only` = that question (empty refuses); none = legacy whole-form button, every open multi-select question.
  async function confirm(
    q: CallbackQuery,
    f: Form,
    _mid: number,
    only?: number,
  ) {
    const multi =
      only === undefined
        ? open_(f).filter((i) => f.qs[i]?.def.multiSelect)
        : f.qs[only]?.def.multiSelect
          ? [only]
          : [];
    const empty = multi.find((i) => f.qs[i]?.chosen.size === 0);
    if (empty !== undefined)
      return void (await answer(
        q.id,
        only === undefined
          ? `scegli almeno un'opzione (domanda ${empty + 1})`
          : "scegli almeno un'opzione",
      ));
    if (multi.length === 0) return void (await answer(q.id));
    // First answer wins: record before any await.
    for (const i of multi) {
      const l = [...(f.qs[i] as Q).chosen].sort((a, b) => a - b).map(letter);
      record(f, i, l.join(""), l.join(", "));
    }
    await reply(q, commit(f, multi));
  }

  return {
    openNative,
    closeNative,
    /** The native dialog `toolUseId` of this chat is open (a question_end of a restored form needs no live session). */
    hasNative: (pid: number, toolUseId: string, late?: boolean) =>
      [...forms.values()].some(
        (x) =>
          x.session.claudePid === pid &&
          (x.toolUseId === toolUseId || (x.pane && !(late && d.asks?.of(x)))),
      ),
    domande,
    /** A PermissionRequest hook waits for this chat's dialog (question_wait): see ask-wait.ts. */
    waitAdd(conn: Conn, pid: number, qs: WireQuestions) {
      if (!d.asks) return conn.close();
      d.asks.add(conn, pid, qs);
    },
    waitTaken: (conn: Conn) => d.asks?.taken(conn),
    waitClosed: (conn: Conn) => d.asks?.closed(conn),
    /** A live chat with a waiting hook: a dialog no form knows is opened from the hook's questions. */
    openFromWaiter,
    /** Something was posted in this topic (not by a form, not an edit): the open form there moves to the bottom. */
    posted(threadId: number) {
      for (const f of forms.values())
        if (f.session.threadId === threadId && !f.unbound) {
          f.seq++;
          schedule(f);
        }
    },
    /** A chat said hello: its forms restored after a restart are its own again; a pending answer is delivered once. */
    rebind(s: Session) {
      let dropped = 0;
      let rebound = 0;
      // another conversation under the same pid (/clear or /resume while the router was down): not its answers
      const other = (sid: string | undefined) => sid !== s.sessionId;
      for (const f of [...forms.values()])
        if (f.unbound && f.session.claudePid === s.claudePid) {
          if (stale(f.since) || other(f.session.sessionId)) {
            dropped++;
            end(f, "domande annullate");
            continue;
          }
          f.session = s;
          f.unbound = false;
          rebound++;
          f.since = undefined;
          d.status?.hold(s, `f:${f.id}`);
          if (f.toolUseId !== undefined && open_(f).length === 0)
            void rebindPress(f); // answered on Telegram while unbound
          const o = open_(f).map((i) => f.qs[i]?.mid);
          // posted never or lost to a failed move, or still sharing one v1 message
          if (o.some((m) => m === undefined) || new Set(o).size < o.length)
            schedule(f);
        }
      if (dropped > 0)
        log("router.forms_dropped", { pid: s.claudePid, n: dropped });
      if (dropped + rebound > 0) persist();
    },
    /** Router shutdown: no more moves. */
    stop() {
      stopped = true;
      clearInterval(sweeper);
      for (const f of forms.values()) clearTimeout(f.timer);
      for (const w of waiting.values()) clearTimeout(w.timer);
    },
    onCallback,
    /** Per open form of the session: its first open question message and how many are open (R-101 digest links). */
    openMids(s: Session): { mid: number; n: number }[] {
      return [...forms.values()].flatMap((f) => {
        const open = open_(f).filter((i) => f.qs[i]?.mid !== undefined);
        const mid = f.qs[open[0] as number]?.mid;
        return f.session.claudePid === s.claudePid && mid !== undefined
          ? [{ mid, n: open.length }]
          : [];
      });
    },
    /** `/annulla`: the user withdraws the session's open form. False = none open. */
    withdrawOpen(
      s: Session,
      meta: { mid: number; from: CallbackQuery["from"] | undefined },
      reason?: string,
    ): boolean {
      const mine = [...forms.values()].filter((x) => x.session === s);
      const f = mine[0];
      if (!f) return false;
      void withdrawNative(f, meta.mid, meta.from, reason);
      return true;
    },
    /** The owner's next plain text in the topic, if it answers a pending «Altro». True = consumed. */
    captureText(
      s: Session,
      text: string,
      meta: { chat: number; mid: number; from: CallbackQuery["from"] },
    ): boolean {
      const p = other.get(s);
      if (!p) return false;
      other.delete(s);
      const fq = p.form.qs[p.q];
      if (now() - p.at > OTHER_TTL_MS) return false;
      const reason = p.q === -1;
      if (
        reason
          ? !waiting.has(p.form.id)
          : forms.get(p.form.id) !== p.form || !fq || fq.answer !== undefined
      )
        return false;
      const one = text.replace(/\s+/g, " ").trim();
      if (!one) return false;
      if (reason) {
        finishWithdraw(p.form, one, meta);
        return true;
      }
      if (!fq) return false;
      if (p.form.toolUseId !== undefined && !dialogTextOk(one)) {
        // the terminal's free-text row refuses it: ask again instead of failing at the press
        other.set(s, { ...p, at: now() });
        d.sendInTopic(s, (threadId) =>
          ctx.queue.push(() =>
            api.sendMessage(
              ctx.groupChatId,
              notice(
                ICON.warn,
                "risposta non valida",
                `una riga, niente caratteri speciali, max ${MAX_CHARS} caratteri: riscrivila`,
              ),
              { ...HTML, message_thread_id: threadId, ...SILENT },
            ),
          ),
        ).catch((e) =>
          log("router.form_error", { pid: s.claudePid, ...errorFields(e) }),
        );
        return true;
      }
      record(p.form, p.q, `: ${one}`, `✏️ ${one}`);
      commit(p.form, [p.q]);
      return true;
    },
    /** The user answered in the terminal: the open questions of this session are moot. */
    supersede(s: Session) {
      for (const f of [...forms.values()])
        if (f.session === s) end(f, "annullata nel terminale");
    },
    drop(s: Session) {
      for (const f of [...forms.values()])
        if (f.session === s) end(f, "domande annullate");
      for (const [id, w] of waiting)
        if (w.form.session === s) {
          clearTimeout(w.timer);
          waiting.delete(id);
        }
      other.delete(s);
    },
  };
}
