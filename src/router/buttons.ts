import type { InlineKeyboardMarkup } from "grammy/types";
import type { RouterCtx } from "./context.ts";
import { errorFields, log } from "./log.ts";

export const INACTIVE = "chat non attiva";

export const data = (s: string): string => {
  if (Buffer.byteLength(s) > 64) throw new Error("callback data over 64 bytes");
  return s;
};
export const bound = <K, V>(
  m: Map<K, V>,
  max: number,
  onEvict?: (k: K, v: V) => void,
) => {
  while (m.size > max) {
    const k = m.keys().next().value as K;
    const v = m.get(k) as V;
    m.delete(k);
    onEvict?.(k, v);
  }
};
/** Keyboard, edit, answer and clear helpers shared by every button flow. */
export function buttonKit(ctx: Pick<RouterCtx, "api" | "queue">) {
  const keyboard = (
    rows: [string, string, ("danger" | "success")?][][],
  ): InlineKeyboardMarkup => ({
    inline_keyboard: rows.map((r) =>
      r.map(([text, cb, style]) => ({
        text,
        callback_data: data(cb),
        ...(style ? { style } : {}),
      })),
    ),
  });
  // Edits go through the paced queue; a failure (message gone, not modified) is logged without content.
  const edit = (fn: () => Promise<unknown>) =>
    ctx.queue
      .push(fn)
      .catch((e) => log("router.callback_edit_error", errorFields(e)));
  const answer = (id: string, text?: string) =>
    ctx.api
      .answerCallbackQuery(id, text ? { text } : undefined)
      .catch((e) => log("router.callback_answer_error", errorFields(e)));
  const clearKeyboard = (chat: number, mid: number) =>
    edit(() => ctx.api.editMessageReplyMarkup(chat, mid));
  return { keyboard, edit, answer, clearKeyboard };
}
