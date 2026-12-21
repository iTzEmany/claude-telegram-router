import type { CallbackQuery } from "grammy/types";
import { cut } from "../shared/text.ts";
import type { buttonKit } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import { SILENT } from "./events.ts";
import type { Form, Q } from "./forms-native.ts";
import { open_ } from "./forms-render.ts";
import { errorFields, log } from "./log.ts";
import type { Session } from "./registry.ts";
import type { SendInTopic } from "./topic-send.ts";

export const OTHER_TTL_MS = 10 * 60_000;
const RETRY_MS = 5_000; // a withdraw whose chat is disconnected retries this often
const RETRY_MAX = OTHER_TTL_MS / RETRY_MS; // ...for at most as long as the reason TTL

export type Other = { form: Form; q: number; at: number };
// A withdrawn form waiting for the optional reason; ends on the reason, «salta» or the «Altro» TTL.
export type Waiting = {
  form: Form;
  mid: number;
  from: CallbackQuery["from"] | undefined;
  pmid?: number; // the «motivo?» prompt
  timer: ReturnType<typeof setTimeout>;
  retries?: number; // disconnected-chat retries so far
};

/** The withdraw of a whole form and its optional reason; `other` and `waiting` are forms.ts's maps. */
export function createWithdraw(h: {
  ctx: Pick<RouterCtx, "queue" | "groupChatId">;
  d: { isLive: (s: Session) => boolean; sendInTopic: SendInTopic };
  api: RouterCtx["api"];
  keyboard: ReturnType<typeof buttonKit>["keyboard"];
  clearKeyboard: (chat: number, mid: number) => Promise<unknown>;
  now: () => number;
  other: Map<Session, Other>;
  waiting: Map<string, Waiting>;
  record: (f: Form, qi: number, delivered: string, shown: string) => void;
  end: (f: Form, why: string, only?: number[]) => void;
  close: (f: Form, tap: string) => void;
  typeReason: (s: Session, text: string) => Promise<unknown>;
}) {
  const { ctx, d, api, keyboard, clearKeyboard, now, other, waiting } = h;
  const { record, end, close, typeReason } = h;

  // Whole-form withdraw by the user: the buttons die now, the form shows struck, then the reason is asked
  // (optional; «salta», the next text or the «Altro» TTL) and only then Claude is told.
  function startWithdraw(
    f: Form,
    mid: number,
    from: CallbackQuery["from"] | undefined,
    reason?: string, // `/annulla <text>`: no prompt
  ) {
    const left = open_(f);
    for (const i of left) {
      (f.qs[i] as Q).gone = true; // rendered «✖ Domanda n/N · ritirata»
      record(f, i, ": ritirata", "✖ ritirata");
    }
    end(f, "ritirato", left);
    close(f, "modulo chiuso");
    const s = f.session;
    const timer = setTimeout(() => finishWithdraw(f), OTHER_TTL_MS);
    timer.unref?.();
    const w: Waiting = { form: f, mid, from, timer };
    waiting.set(f.id, w);
    if (reason !== undefined) return finishWithdraw(f, reason);
    setOther(s, { form: f, q: -1, at: now() });
    d.sendInTopic(s, (threadId) =>
      ctx.queue.push(() =>
        api.sendMessage(ctx.groupChatId, "motivo? (facoltativo)", {
          message_thread_id: threadId,
          ...SILENT,
          reply_markup: keyboard([[["salta", `f:${f.id}:s`]]]),
        }),
      ),
    ).then(
      (sent) => {
        w.pmid = sent.message_id;
        if (!waiting.has(f.id))
          void clearKeyboard(ctx.groupChatId, sent.message_id);
      },
      (e) => log("router.form_error", { pid: s.claudePid, ...errorFields(e) }),
    );
  }

  // One pending text per topic: a form still waiting for its reason ends (without one) when it is replaced.
  function setOther(s: Session, p: { form: Form; q: number; at: number }) {
    const prev = other.get(s);
    other.set(s, p);
    if (prev && prev.q === -1 && prev.form !== p.form)
      finishWithdraw(prev.form);
  }

  function finishWithdraw(
    f: Form,
    reason?: string,
    at?: { mid: number; from: CallbackQuery["from"] | undefined },
  ) {
    const w = waiting.get(f.id);
    if (!w) return;
    clearTimeout(w.timer);
    if (!d.isLive(f.session)) {
      // briefly disconnected: keep it pending and retry; drop()/stop() end it for good, RETRY_MAX caps it
      w.retries = (w.retries ?? 0) + 1;
      if (w.retries > RETRY_MAX) {
        log("router.form_withdraw_expired", { pid: f.session.claudePid });
        waiting.delete(f.id);
        if (other.get(f.session)?.form === f) other.delete(f.session);
        if (w.pmid !== undefined) void clearKeyboard(ctx.groupChatId, w.pmid);
        return;
      }
      w.timer = setTimeout(() => finishWithdraw(f, reason, at), RETRY_MS);
      w.timer.unref?.();
      return;
    }
    waiting.delete(f.id);
    if (other.get(f.session)?.form === f) other.delete(f.session);
    if (w.pmid !== undefined) void clearKeyboard(ctx.groupChatId, w.pmid);
    f.ended = reason ? `ritirato: ${cut(reason, 60, "…")}` : "ritirato";
    // the dialog was escaped before the withdraw started: the reason is the next prompt
    if (reason) void typeReason(f.session, reason);
  }

  return { startWithdraw, setOther, finishWithdraw };
}
