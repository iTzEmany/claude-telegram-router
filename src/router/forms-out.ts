import type { InlineKeyboardMarkup } from "grammy/types";
import type { RouterCtx } from "./context.ts";
import { errorFields, log } from "./log.ts";
import { plain } from "./look.ts";
import type { Op } from "./outbox.ts";
import type { Session } from "./registry.ts";

/** Every Telegram write of a question message goes through the outbox (kind `form`): ordered behind the topic's backlog. */
export function createOut(ctx: Pick<RouterCtx, "outbox">) {
  const put = (s: Session, op: Op, silent = true) => {
    if (s.threadId === null) throw new Error("this chat has no topic yet");
    return ctx.outbox.put({
      pid: s.claudePid,
      thread: s.threadId,
      kind: "form",
      op,
      silent,
    });
  };
  const quiet = (s: Session, op: Op) => {
    try {
      return put(s, op);
    } catch (e) {
      log("router.form_error", { pid: s.claudePid, ...errorFields(e) }); // no topic: nothing to edit
    }
  };
  return {
    /** A new message; `silent: false` rings. `done` resolves with its mid. */
    post: (
      s: Session,
      html: string,
      reply_markup?: InlineKeyboardMarkup,
      silent = true,
    ) =>
      put(
        s,
        {
          m: "send",
          text: plain(html),
          html,
          ...(reply_markup ? { extra: { reply_markup } } : {}),
        },
        silent,
      ),
    /** Edit text and keyboard (no `reply_markup` = the keyboard goes). */
    edit(
      s: Session,
      target: number | { ref: number },
      html: string,
      reply_markup?: InlineKeyboardMarkup,
    ) {
      quiet(s, {
        m: "edit",
        target: typeof target === "number" ? { mid: target } : target,
        text: plain(html),
        html,
        ...(reply_markup ? { extra: { reply_markup } } : {}),
      });
    },
    clear(s: Session, mid: number) {
      quiet(s, { m: "markup", target: { mid }, reply_markup: null });
    },
    /** True = deleted; already gone or undeletable is logged, not fatal. */
    async del(s: Session, mid: number): Promise<boolean> {
      const p = quiet(s, { m: "delete", target: { mid } });
      const r = await p?.done;
      if (r?.ok) return true;
      log("router.form_delete_failed", {
        why: r?.ok === false ? r.why : "none",
      });
      return false;
    },
  };
}
export type Out = ReturnType<typeof createOut>;
