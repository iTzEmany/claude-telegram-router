import type { CallbackQuery } from "grammy/types";
import { buttonKit } from "./buttons.ts";
import { createPermRelay, type PermDeps } from "./callbacks-perm.ts";
import type { RouterCtx } from "./context.ts";
import type { createForms } from "./forms.ts";
import { isOwnerInGroup } from "./gate.ts";
import { codeFields, log } from "./log.ts";
import { pcKeyboard } from "./pc.ts";
import { QUIET_ENDED_TEXT } from "./quiet.ts";
import type { Session } from "./registry.ts";

// Inline buttons: the dispatch of every callback. The permission relay (`p:<a|d|m|A|D>:<seq>`) is `callbacks-perm.ts`.

export function createCallbacks(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId" | "outbox"> & {
    stateDir?: string; // holds the list of open permission messages a restart expires; none = memory only
  },
  d: PermDeps & {
    allowFrom: Set<string>;
    forms?: Pick<ReturnType<typeof createForms>, "onCallback">;
    // R-61: the session whose latest final carries the buttons on message `mid`, and the inbound path a typed text takes
    quick?: {
      act(s: Session, action: "c" | "s", from: CallbackQuery["from"]): void;
      capStop?(nonce: string): Session | undefined; // `cs:<nonce>`: the session a spending-cap notice was about
      peek(mid: number): Session | undefined; // the session of an edited final's «📄 diff»
      diff(t: { session: Session }): Promise<void>; // /diff
    };
    screen?: {
      onCallback(
        q: CallbackQuery,
        chat: number,
        parts: string[],
      ): Promise<void>;
    }; // /terminale: `t:r:<thread>` refresh, `t:p:<thread>` picker
    pc?: { render(): Promise<{ html: string }> }; // `pc:r`: refresh the /pc message in place
    quiet?: { apply(arg: string): Promise<string | undefined> }; // `q:<30m|1h|8h|off>`: like the typed /silenzio, edits the message
  },
) {
  const kit = buttonKit(ctx);
  const { keyboard, edit, answer } = kit;
  const { onPermission, ...relay } = createPermRelay(ctx, d, kit);

  // «📄 diff» under a final; old «continua» / «⏹ stop» buttons (k:c / k:s) are only answered «non più attivo».
  async function onQuick(
    q: CallbackQuery,
    chat: number,
    mid: number,
    action: string | undefined,
  ) {
    if (action === "d") {
      // «📄 diff» keeps the row; the session comes from the router's record of the message
      const s = d.quick?.peek(mid);
      if (!s || s.threadId === null || !d.isLive(s) || chat !== ctx.groupChatId)
        return void (await answer(q.id, "chat chiusa"));
      await answer(q.id);
      return void d.quick
        ?.diff({ session: s })
        .catch((e) => log("callbacks.diff_error", codeFields(e)));
    }
    if (action !== "c" && action !== "s") return void (await answer(q.id));
    // D-286: no message carries k:c / k:s any more, so a tap is always on an old message: never type, never stop
    await answer(q.id, "non più attivo");
    void edit(() => ctx.api.editMessageReplyMarkup(chat, mid));
  }

  // «⏹ stop» of a spending-cap notice: the same stop as `k:s`, for the exact session of the notice while it is live.
  async function onCapStop(
    q: CallbackQuery,
    chat: number | undefined,
    nonce: string,
  ) {
    const s = d.quick?.capStop?.(nonce);
    if (!s || s.threadId === null || !d.isLive(s) || chat !== ctx.groupChatId)
      return void (await answer(q.id, "chat chiusa"));
    await answer(q.id);
    d.quick?.act(s, "s", q.from);
  }

  async function onCallback(q: CallbackQuery) {
    const chat = q.message?.chat.id;
    const mid = q.message?.message_id;
    if (
      !isOwnerInGroup(chat, q.from.id, {
        allowFrom: d.allowFrom,
        groupChatId: ctx.groupChatId,
      })
    ) {
      log("callback.dropped", { chat });
      return void (await answer(q.id));
    }
    const parts = (q.data ?? "").split(":");
    if (parts[0] === "f" && chat !== undefined && mid !== undefined && d.forms)
      return d.forms.onCallback(q, chat, mid, parts);
    if (parts[0] === "t" && chat !== undefined && d.screen)
      return d.screen.onCallback(q, chat, parts);
    if (
      parts[0] === "pc" &&
      parts[1] === "r" &&
      chat !== undefined &&
      mid !== undefined &&
      d.pc
    ) {
      const pc = d.pc;
      await answer(q.id);
      // not awaited: reading /proc and the disks must not hold the next update
      void pc
        .render()
        .then((v) =>
          edit(() =>
            ctx.api.editMessageText(chat, mid, v.html, {
              parse_mode: "HTML",
              reply_markup: pcKeyboard(keyboard),
            }),
          ),
        )
        .catch((e) => log("callback.pc_error", codeFields(e)));
      return;
    }
    if (
      parts[0] === "q" &&
      parts.length === 2 &&
      mid !== undefined &&
      d.quiet
    ) {
      const quiet = d.quiet;
      await answer(q.id);
      const text = await quiet.apply(parts[1] as string);
      void edit(() =>
        ctx.api.editMessageText(
          ctx.groupChatId,
          mid,
          text ?? QUIET_ENDED_TEXT,
          { parse_mode: "HTML" },
        ),
      );

      return;
    }
    if (parts[0] === "k" && chat !== undefined && mid !== undefined && d.quick)
      return onQuick(q, chat, mid, parts.length === 2 ? parts[1] : undefined);
    if (parts[0] === "cs" && parts.length === 2 && d.quick)
      return onCapStop(q, chat, parts[1] ?? "");
    const seqStr = parts[0] === "p" ? parts[2] : parts[1];
    const n = Number(seqStr);
    if (
      chat === undefined ||
      mid === undefined ||
      !/^\d{1,9}$/.test(seqStr ?? "")
    )
      return void (await answer(q.id));
    if (parts[0] === "p" && ["a", "d", "m", "A", "D"].includes(parts[1] ?? ""))
      return onPermission(q, chat, mid, parts[1] as string, n);
    await answer(q.id);
  }

  return { ...relay, onCallback };
}
