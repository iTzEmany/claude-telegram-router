// /terminale (R-68-R-70): the visible part of a chat's pane as a <pre> message with «🔄 aggiorna»; over the
// message limit the tail that fits plus the full capture as a .txt. Captures are never logged.

import { InputFile } from "grammy";
import type { CallbackQuery } from "grammy/types";
import { escapeHtml, visibleLength } from "../shared/text.ts";
import { buttonKit, INACTIVE } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import { SILENT } from "./events.ts";
import { errorFields, log } from "./log.ts";
import { clock, head, ICON, notice } from "./look.ts";
import type { Registry, Session } from "./registry.ts";
import { captureScreen, type TerminalDeps } from "./terminal.ts";

const LIMIT = 4096;
export const NO_CHATS = notice(ICON.info, "Terminale", "nessuna chat attiva"); // HTML
const WHICH_CHAT = head(ICON.screen, "Terminale", "quale chat?");
const UNREADABLE = "non riesco a leggere il terminale di questa chat";

/** Pure: trailing blank lines trimmed; `text` fits one message, `full` set when the capture was cut to its tail. */
export function render(
  capture: string,
  reserve = 0, // visible characters the caller adds around the capture (a header)
): { html: string; full?: string } {
  const limit = LIMIT - reserve;
  const plain = capture.replace(/\s+$/, "") || "(schermo vuoto)";
  if (plain.length <= limit) return { html: `<pre>${escapeHtml(plain)}</pre>` };
  let tail = plain.slice(-limit);
  if (/^[\udc00-\udfff]/.test(tail)) tail = tail.slice(1); // a cut surrogate pair
  // start at a line boundary when there is one
  const nl = tail.indexOf("\n");
  const body = nl >= 0 && nl < tail.length - 1 ? tail.slice(nl + 1) : tail;
  return { html: `<pre>${escapeHtml(body)}</pre>`, full: plain };
}

export function createScreen(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId">,
  d: {
    registry: Pick<Registry, "byThread" | "all" | "isLive">;
    terminal: TerminalDeps;
    stop?: (s: Session, from: CallbackQuery["from"]) => void; // `t:s`: the /stop path
    now?: () => number;
  },
) {
  const { keyboard, edit, answer } = buttonKit(ctx);
  const live = (s: Session | undefined): s is Session =>
    !!s && !!s.conn && d.registry.isLive(s);
  // F-34: `🖼 Terminale · chat · 10:42` above the <pre>
  const title = (s: Session) =>
    head(
      ICON.screen,
      "Terminale",
      `${s.topicName ?? "chat"} · ${clock((d.now ?? Date.now)())}`,
    );
  /** The title and the capture as one HTML message; `full` set when the capture was cut. */
  const view = (s: Session, capture: string) => {
    const t = title(s);
    const v = render(capture, visibleLength(t) + 1);
    return { html: `${t}\n${v.html}`, full: v.full };
  };
  const buttons = (s: Session) =>
    keyboard([[["🔄 aggiorna", `t:r:${s.threadId}:${s.claudePid}`]]]);
  const silent = (thread: number | undefined) => ({
    ...SILENT,
    ...(thread !== undefined ? { message_thread_id: thread } : {}),
  });
  const sendDoc = (full: string, thread: number | undefined) =>
    ctx.queue
      .push(() =>
        ctx.api.sendDocument(
          ctx.groupChatId,
          new InputFile(Buffer.from(full), "terminale.txt"),
          silent(thread),
        ),
      )
      .catch((e) => log("screen_error", errorFields(e)));

  /** Capture `s` and post it in `thread` (undefined: General). False when the pane could not be read. */
  async function post(s: Session, thread: number | undefined): Promise<void> {
    const r = await captureScreen(s, d.terminal);
    if (!r.ok) {
      log("screen.refused", { reason: r.reason });
      await ctx.queue
        .push(() =>
          ctx.api.sendMessage(
            ctx.groupChatId,
            notice(ICON.warn, "Terminale", UNREADABLE),
            { ...silent(thread), parse_mode: "HTML" },
          ),
        )
        .catch((e) => log("screen_error", errorFields(e)));
      return;
    }
    const v = view(s, r.text);
    try {
      await ctx.queue.push(() =>
        ctx.api.sendMessage(ctx.groupChatId, v.html, {
          ...silent(thread),
          parse_mode: "HTML",
          reply_markup: buttons(s),
        }),
      );
    } catch (e) {
      return void log("screen_error", errorFields(e));
    }
    if (v.full) await sendDoc(v.full, thread);
    log("screen.posted", { long: !!v.full });
  }

  async function picker(): Promise<void> {
    const chats = d.registry
      .all()
      .filter((s) => s.threadId !== null && live(s));
    try {
      await ctx.queue.push(() =>
        ctx.api.sendMessage(
          ctx.groupChatId,
          chats.length ? WHICH_CHAT : NO_CHATS,
          {
            ...silent(undefined),
            parse_mode: "HTML",
            ...(chats.length
              ? {
                  reply_markup: keyboard(
                    chats.map((s) => [
                      [s.topicName, `t:p:${s.threadId}`] as [string, string],
                    ]),
                  ),
                }
              : {}),
          },
        ),
      );
    } catch (e) {
      log("screen_error", errorFields(e));
    }
  }

  // `t:r:<thread>` (edit the tapped message) and `t:p:<thread>` (post in General); the session is the
  // registry's for that thread, never anything the message carries. The caller already passed the owner+group gate.
  async function onCallback(
    q: CallbackQuery,
    chat: number,
    parts: string[],
  ): Promise<void> {
    const mid = q.message?.message_id;
    const thread = Number(parts[2]);
    const s = /^\d{1,9}$/.test(parts[2] ?? "")
      ? d.registry.byThread(thread)
      : undefined;
    if (!["r", "p", "n", "s"].includes(parts[1] ?? "") || mid === undefined)
      return void (await answer(q.id));
    // r/s/n carry the pid: a button of an earlier chat on a reused topic must not act on the new one
    const stale = parts[1] !== "p" && parts[3] !== String(s?.claudePid);
    if (!live(s) || chat !== ctx.groupChatId || stale)
      return void (await answer(q.id, INACTIVE));
    if (parts[1] === "s") {
      await answer(q.id);
      return d.stop?.(s, q.from);
    }
    if (parts[1] === "r") {
      // one tmux capture (no queue) so a refusal can be the tap's toast; the edit and the send are not awaited
      const r = await captureScreen(s, d.terminal);
      if (!r.ok) {
        log("screen.refused", { reason: r.reason });
        return void (await answer(q.id, UNREADABLE));
      }
      await answer(q.id);
      return void refresh(
        s,
        chat,
        mid,
        q.message?.message_thread_id,
        r.text,
      ).catch((e) => log("screen_error", errorFields(e)));
    }
    await answer(q.id);
    // Not awaited: a slow capture or a backed-up queue must not hold the next update (standard: blocking an update handler).
    const work =
      parts[1] === "n" ? post(s, s.threadId as number) : post(s, undefined);
    void work.catch((e) => log("screen_error", errorFields(e)));
  }

  async function refresh(
    s: Session,
    chat: number,
    mid: number,
    thread: number | undefined,
    text: string,
  ): Promise<void> {
    const v = view(s, text);
    await edit(() =>
      ctx.api.editMessageText(chat, mid, v.html, {
        parse_mode: "HTML",
        reply_markup: buttons(s),
      }),
    );
    if (v.full) await sendDoc(v.full, thread);
  }

  return { post, picker, onCallback };
}
