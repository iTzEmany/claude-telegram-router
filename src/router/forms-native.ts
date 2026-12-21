import type { CallbackQuery } from "grammy/types";
import { cut } from "../shared/text.ts";
import type { AskWait } from "./ask-wait.ts";
import type { buttonKit } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import { type Events, notify, SILENT } from "./events.ts";
import type { Out } from "./forms-out.ts";
import { codeFields, errorFields, log } from "./log.ts";
import { ICON, notice } from "./look.ts";
import { formFromPane, type PressResult, shows, type Want } from "./press.ts";
import type { Session } from "./registry.ts";
import type { SendInTopic } from "./topic-send.ts";

// Native AskUserQuestion forms, press and recovery side: pressing the answers into the dialog, the warning with its
// retry buttons, the withdraw, the reason typed afterwards, `/domande`. The message/tap layer stays in forms.ts.

// `descriptions` (native dialogs): one per option, "" for none
export type Question = {
  question: string;
  header?: string;
  options: string[];
  multiSelect?: boolean;
  descriptions?: string[];
};
export type Q = {
  def: Question;
  chosen: Set<number>;
  gone?: boolean; // withdrawn (by the user or by Claude): delivered as `: ritirata`
  answer?: string; // delivered form: `b`, `ac` or `: free text`
  shown?: string; // what the message shows once answered: `b, c` or `✏️ text`
  mid?: number; // its own message
  seq?: number; // outbox seq of its first post while that is still queued (no mid yet); survives a restart
  copy?: number; // a landed copy of a move whose switch has not happened: a restart adopts it and deletes `mid`
  mids?: Set<number>; // other messages whose taps count: the copy of a move in flight, the old one being deleted
  at?: number; // post time of `mid` (ms): deleteMessage only works within 48 h
  hint?: boolean; // restored with a pending «Altro» that was dropped: the message says to tap ✏️ again
};
export type Form = {
  id: string;
  session: Session;
  qs: Q[];
  rem?: { mid: number; at: number }; // «N domande aperte ↑» line, once the form itself is too old to move
  timer?: ReturnType<typeof setTimeout>; // pending debounced bump
  moving?: boolean;
  fails?: number; // consecutive moves that failed with a question still unposted
  seq: number; // posts seen in the topic
  last: number; // time (now()) the last move started
  deferFrom?: number; // when the move first waited for a busy queue
  ended?: string;
  toolUseId?: string; // native AskUserQuestion dialog: no channel delivery, closed by the hook's question_end
  notify?: boolean; // freshly opened: the next post pings the user
  unbound?: boolean; // restored after a restart, its chat has not said hello yet
  since?: number; // unbound since (ms): dropped when not rebound within REBIND_MS
  pressing?: boolean; // native: keys are being pressed in the terminal
  warn?: number; // native: the message of the last «non riesco a rispondere» (its buttons die with the next one)
  sent?: boolean; // native: the keys went in, the form waits for question_end
  warning?: boolean; // native: a warning is being posted
  late?: boolean; // closed by a late question_end: any waiter still connected is another dialog's
  pane?: boolean; // native: built from the terminal's dialog (router was down), toolUseId unknown
};

const REASON_TRIES = 10; // a withdrawn native form's reason waits this long (x REASON_MS) for the input box
const REASON_MS = 500;
const REASON_MAX = 600; // characters of a withdraw reason typed into the terminal
const PRESS_FAILED = notice(
  ICON.warn,
  "non riesco a rispondere",
  "rispondi nel terminale",
);
const REASON_FAILED = notice(
  ICON.warn,
  "motivo non inviato",
  "scrivilo nel terminale",
);
const HTML = { parse_mode: "HTML" } as const;
const ACK_MS = 3_000; // the waiting hook has this long to say question_taken
const FALLBACK_MS = 8_000; // taken, but question_end has not closed the form: look at the dialog
const GRACE_MS = 20_000; // after a restart: the hook's reconnect backoff is up to 15 s

export type NativeDeps = {
  sendInTopic: SendInTopic;
  status?: {
    hold(s: Session, key: string): void;
    release(s: Session, key: string): void;
  };
  press?: {
    answer(s: Session, w: Want): Promise<PressResult>;
    withdraw(s: Session, w: Want): Promise<PressResult>;
  };
  type?: (
    s: Session,
    text: string,
  ) => Promise<
    { ok: true } | { ok: false; reason: string; leftInInput?: true }
  >;
  pane?: (s: Session) => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  phoneTyping?: (s: Session, on: boolean) => void;
  asks?: AskWait; // waiting PermissionRequest hooks: answers go through them before any key
};

/** What forms.ts hands over: its state and the few of its internals the native block calls back. */
export function createNative(h: {
  ctx: Pick<RouterCtx, "queue" | "groupChatId">;
  d: NativeDeps;
  events: Events;
  api: RouterCtx["api"];
  out: Out;
  forms: Map<string, Form>;
  keyboard: ReturnType<typeof buttonKit>["keyboard"];
  clearKeyboard: (chat: number, mid: number) => Promise<unknown>;
  newId: () => string;
  open_: (f: Form) => number[];
  renderQ: (f: Form, qi: number) => string;
  refreshQ: (f: Form, qi: number, why?: string) => void;
  end: (f: Form, why: string, only?: number[]) => void;
  startWithdraw: (
    f: Form,
    mid: number,
    from: CallbackQuery["from"] | undefined,
    reason?: string,
  ) => void;
  bump: (f: Form, direct?: boolean) => unknown;
  persist: () => boolean;
  stopped: () => boolean; // forms.stop() ran: no more keys
}) {
  const { ctx, d, events, api, out, forms, keyboard, clearKeyboard } = h;
  const { newId, open_, renderQ, refreshQ, end, startWithdraw, bump } = h;
  const { persist } = h;

  function wantOf(f: Form): Want {
    return {
      questions: f.qs.map((q) => ({
        question: q.def.question,
        header: q.def.header ?? "",
        multiSelect: q.def.multiSelect ?? false,
        options: q.def.options,
      })),
      answers: f.qs.map((q) =>
        q.answer?.startsWith(": ")
          ? { kind: "other" as const, text: q.answer.slice(2) }
          : {
              kind: "options" as const,
              idx: [...q.chosen].sort((a, b) => a - b),
            },
      ),
    };
  }

  // R-135: the keys did not go (or the dialog did not match): nothing was sent blindly, the user answers in the terminal.
  function warnNative(f: Form, retryButton: boolean) {
    if (f.warning) return; // one warning at a time: its buttons are the live ones
    f.warning = true;
    const s = f.session;
    const old = f.warn;
    const rows: [string, string][][] = [
      ...(retryButton
        ? [[["🔄 Riprova", `f:${f.id}:r`] as [string, string]]]
        : []),
      [["🔄 Rimanda domande", `f:${f.id}:m`]],
    ];
    d.sendInTopic(s, (threadId) =>
      ctx.queue.push(() =>
        api.sendMessage(ctx.groupChatId, PRESS_FAILED, {
          ...HTML,
          message_thread_id: threadId,
          ...notify(events.rings("form", s)),
          reply_markup: keyboard(rows),
        }),
      ),
    ).then(
      (sent) => {
        f.warning = false;
        // reopened meanwhile: this warning's «Riprova» would press nothing (a failed withdraw keeps its button)
        if (retryButton && open_(f).length > 0)
          return void clearKeyboard(ctx.groupChatId, sent.message_id);
        if (old !== undefined) void clearKeyboard(ctx.groupChatId, old);
        f.warn = sent.message_id;
        if (!forms.has(f.id))
          void clearKeyboard(ctx.groupChatId, sent.message_id);
      },
      (e) => {
        f.warning = false;
        log("router.form_error", { pid: s.claudePid, ...errorFields(e) });
      },
    );
  }

  const nap = (ms: number) =>
    (d.sleep ?? ((n) => new Promise<void>((ok) => setTimeout(ok, n))))(ms);

  // The waiting hook writes the decision itself. True = it did (question_taken). Otherwise its waiter is closed
  // here, before any key can be sent (never both at once).
  async function viaWaiter(
    f: Form,
    msg: Parameters<AskWait["send"]>[1],
  ): Promise<boolean> {
    const w = d.asks?.of(f);
    if (!d.asks || !w) return false;
    const ok = await Promise.race([
      d.asks.send(w, msg),
      nap(ACK_MS).then(() => false),
    ]);
    if (!ok) d.asks.close(w);
    return ok;
  }

  // Taken but the dialog is still there after FALLBACK_MS: the keys deliver it; no_dialog = it was delivered.
  async function fallbackPress(f: Form) {
    await nap(FALLBACK_MS);
    if (h.stopped() || !forms.has(f.id) || f.pressing || !d.press) return;
    f.pressing = true;
    let r: PressResult = { ok: false, reason: "tmux" };
    try {
      r = await d.press.answer(f.session, wantOf(f));
    } catch (e) {
      log("router.form_press_error", {
        pid: f.session.claudePid,
        ...codeFields(e),
      });
    } finally {
      f.pressing = false;
    }
    if (!forms.has(f.id) || r.ok || r.reason === "no_dialog") return;
    f.sent = false;
    log("router.form_press_failed", {
      pid: f.session.claudePid,
      reason: r.reason,
    });
    warnNative(f, true);
  }

  // All questions answered on Telegram: press them into the dialog. «Riprova» presses again with the same answers.
  // `quiet` (after a rebind): a dialog that is gone ends the form without a warning.
  async function pressNative(f: Form, quiet = false) {
    if (f.pressing || f.unbound || open_(f).length > 0) return; // open: a late warning's «Riprova» after a reopen
    f.pressing = true;
    f.sent = false;
    let r: PressResult = { ok: false, reason: "tmux" };
    let taken = false;
    try {
      taken =
        !!d.asks?.of(f) && // no waiter: no extra await before the presser
        (await viaWaiter(f, {
          type: "question_answer",
          answers: wantOf(f).answers,
        }));
      if (taken) r = { ok: true };
      else if (d.press && !h.stopped())
        r = await d.press.answer(f.session, wantOf(f));
    } catch (e) {
      log("router.form_press_error", {
        pid: f.session.claudePid,
        ...codeFields(e),
      });
    } finally {
      f.pressing = false;
    }
    // question_end closed the form meanwhile (the dialog is gone): delivered, no warning
    if (!forms.has(f.id)) return;
    if (r.ok) {
      f.sent = true; // the answered messages show «inviato al terminale» until question_end
      if (f.warn !== undefined) void clearKeyboard(ctx.groupChatId, f.warn);
      f.warn = undefined;
      for (const qi of f.qs.keys()) refreshQ(f, qi);
      if (taken) void fallbackPress(f);
      return;
    }
    if (quiet && r.reason === "no_dialog")
      return end(
        f,
        "domande annullate",
        f.qs.map((_, i) => i),
      );
    log("router.form_press_failed", {
      pid: f.session.claudePid,
      reason: r.reason,
    });
    warnNative(f, true);
  }

  // A restored, fully answered form presses only if the pane still shows its dialog.
  async function rebindPress(f: Form) {
    if (d.asks && !d.asks.of(f)) {
      // the hook of a restart reconnects with backoff: give it a bounded moment before the pane decides
      f.pressing = true;
      try {
        await d.asks.appears(f, nap(GRACE_MS));
      } finally {
        f.pressing = false;
      }
      if (h.stopped() || !forms.has(f.id)) return;
    }
    if (d.asks?.of(f)) return pressNative(f, true); // a live waiter means the dialog is open
    const text = await d.pane?.(f.session);
    if (d.pane && !(text && shows(text, wantOf(f)))) {
      if (forms.has(f.id))
        end(
          f,
          "domande annullate",
          f.qs.map((_, i) => i),
        );
      return;
    }
    return pressNative(f, true);
  }

  // ✖ Ritira on a native form: Escape on the dialog first; only then the R-49 reason flow.
  async function withdrawNative(
    f: Form,
    mid: number,
    from: CallbackQuery["from"] | undefined,
    reason?: string,
  ) {
    if (f.pressing) return;
    f.pressing = true;
    let r: PressResult = { ok: false, reason: "tmux" };
    try {
      if (d.asks?.of(f) && (await viaWaiter(f, { type: "question_deny" })))
        r = { ok: true };
      else if (d.press && !h.stopped())
        r = await d.press.withdraw(f.session, wantOf(f));
    } catch (e) {
      log("router.form_press_error", {
        pid: f.session.claudePid,
        ...codeFields(e),
      });
    } finally {
      f.pressing = false;
    }
    if (!forms.has(f.id)) {
      // the dialog ended on its own (question_end after our Escape): the reason is still the next prompt
      if (r.ok && reason) void typeReason(f.session, reason);
      return;
    }
    if (r.ok) return startWithdraw(f, mid, from, reason);
    log("router.form_press_failed", {
      pid: f.session.claudePid,
      reason: r.reason,
    });
    warnNative(f, false);
  }

  // The reason never reached the input box: a notice in the topic (no text in logs).
  function reasonLost(s: Session, why: string) {
    log("router.form_reason_failed", { pid: s.claudePid, reason: why });
    d.sendInTopic(s, (threadId) =>
      ctx.queue.push(() =>
        api.sendMessage(ctx.groupChatId, REASON_FAILED, {
          ...HTML,
          message_thread_id: threadId,
          ...SILENT,
        }),
      ),
    ).catch((e) =>
      log("router.form_error", { pid: s.claudePid, ...errorFields(e) }),
    );
  }

  async function typeReason(s: Session, reason: string) {
    const text = `ritirato: ${cut(reason, REASON_MAX)}`;
    for (let i = 0; i < REASON_TRIES && d.type; i++) {
      d.phoneTyping?.(s, true); // R-91: the hook's prompt record is not the owner at the PC
      const r = await d.type(s, text);
      if (r.ok) return;
      d.phoneTyping?.(s, false);
      if (r.leftInInput || (r.reason !== "not_ready" && r.reason !== "dialog"))
        return reasonLost(s, r.reason);
      await (d.sleep ?? ((ms) => new Promise((ok) => setTimeout(ok, ms))))(
        REASON_MS,
      );
    }
    reasonLost(s, "timeout");
  }

  // The answered questions at the bottom again, after a successful press (the form waits for question_end).
  function postSent(f: Form) {
    for (const qi of f.qs.keys())
      try {
        out.post(f.session, renderQ(f, qi)); // silent; the outbox keeps them in order
      } catch (e) {
        return log("router.form_error", {
          pid: f.session.claudePid,
          ...errorFields(e),
        });
      }
  }

  // R-136: the open native form goes to the bottom again with the choices so far.
  function repost(f: Form): "busy" | "ok" {
    if (open_(f).length > 0) void bump(f, true);
    else if (f.pressing) return "busy";
    else if (f.sent) void postSent(f);
    else {
      // every question answered but the keys never went through: reopen it (the choices stay visible) so the
      // answers can be given again; no await between clearing and bump
      for (const q of f.qs) q.answer = q.shown = undefined;
      if (f.warn !== undefined) void clearKeyboard(ctx.groupChatId, f.warn);
      f.warn = undefined;
      persist();
      // the old messages become answerable in place: a move already running, or a re-post that fails, leaves them
      for (const qi of f.qs.keys()) refreshQ(f, qi);
      void bump(f, true);
    }
    return "ok";
  }

  // A form for a dialog that opened while the router was down (`pane:` id: any question_end of the chat closes it).
  function openPaneForm(s: Session, defs: Question[]) {
    const nf: Form = {
      id: newId(),
      session: s,
      seq: 0,
      last: 0,
      pane: true,
      toolUseId: `pane:${s.claudePid}`,
      qs: defs.map((def) => ({ chosen: new Set<number>(), def })),
    };
    forms.set(nf.id, nf);
    d.status?.hold(s, `f:${nf.id}`);
    nf.notify = true;
    void bump(nf, true);
  }

  // The waiting hook of a dialog no form knows (opened while the router was down): its questions open the form.
  function openFromWaiter(s: Session) {
    const w = d.asks?.forPid(s.claudePid);
    if (!w || [...forms.values()].some((x) => d.asks?.of(x) === w)) return;
    openPaneForm(
      s,
      w.questions.map((q) => ({
        question: q.question,
        header: q.header,
        multiSelect: q.multiSelect,
        options: q.options.map((o) => o.label),
        descriptions: q.options.map((o) => o.description ?? ""),
      })),
    );
  }

  // `/domande`: true = a native form is open (or was rebuilt from the pane), false = none; "multi" = the pane shows a
  // several-question dialog, which cannot be rebuilt (the other questions' text is not on the screen);
  // "busy" = the keys are being pressed.
  async function domande(s: Session): Promise<boolean | "multi" | "busy"> {
    const known = () =>
      [...forms.values()].find(
        (x) => x.session === s && x.toolUseId !== undefined,
      );
    const f = known();
    if (f) return repost(f) === "busy" ? "busy" : true;
    const text = await d.pane?.(s);
    const again = known(); // a form opened (hook or another /domande) while the pane was read
    if (again) return repost(again) === "busy" ? "busy" : true;
    const dlg = text ? formFromPane(text) : null;
    if (!dlg) return false;
    if (dlg === "multi") return "multi";
    openPaneForm(s, [
      {
        question: dlg.question,
        header: dlg.header,
        multiSelect: dlg.multiSelect,
        options: dlg.options.map((o) => o.label),
        descriptions: dlg.options.map((o) => o.description ?? ""),
      },
    ]);
    return true;
  }

  return {
    pressNative,
    warnNative,
    rebindPress,
    withdrawNative,
    typeReason,
    domande,
    repost,
    openFromWaiter,
  };
}
