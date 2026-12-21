// /inbox (R-114, R-115, K-40): size line + «🗑 svuota» -> confirmation -> emptyInbox. Only «✅ svuota» deletes; no reaction or key does.
import { randomBytes } from "node:crypto";
import type { CallbackQuery } from "grammy/types";
import { bound, buttonKit } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import { SILENT } from "./events.ts";
import { isOwnerInGroup } from "./gate.ts";
import { DEFAULT_INBOX_MAX_MB, emptyInbox, inboxStats } from "./inbox.ts";
import { codeFields, log } from "./log.ts";
import { card, ICON, notice } from "./look.ts";

export const INBOX_TOPIC_TEXT = notice(
  ICON.info,
  "/inbox",
  "usalo nel General",
); // HTML (F-24)
const HTML = { parse_mode: "HTML" } as const;
const EXPIRY_MS = 60_000;
const MAX_PENDING = 8;
const p2 = (n: number) => String(n).padStart(2, "0");
const oldest = (ms?: number) => {
  if (ms === undefined) return "";
  const t = new Date(ms);
  return `, il più vecchio ${p2(t.getDate())}/${p2(t.getMonth() + 1)} ${p2(t.getHours())}:${p2(t.getMinutes())}`;
};
const mb = (b: number) => (b / (1024 * 1024)).toFixed(1);

export function createInboxCmd(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId">,
  d: {
    allowFrom: Set<string>;
    dir: string;
    maxMB?: number;
    mono?: () => number; // monotonic: the 60 s expiry
    nonce?: () => string;
  },
) {
  const maxMB = d.maxMB ?? DEFAULT_INBOX_MAX_MB;
  const mono = d.mono ?? (() => performance.now());
  const { keyboard, edit, answer, clearKeyboard } = buttonKit(ctx);
  const pending = new Map<string, number>(); // nonce -> expiry

  const send = async (
    text: string,
    rows: [string, string, ("danger" | "success")?][][],
  ) => {
    try {
      await ctx.queue.push(
        () =>
          ctx.api.sendMessage(ctx.groupChatId, text, {
            ...SILENT,
            ...HTML,
            reply_markup: keyboard(rows),
          }),
        { priority: true },
      );
    } catch (e) {
      log("inbox.send_error", codeFields(e));
    }
  };

  return {
    /** General: size line with the «svuota» button. */
    async ask(): Promise<void> {
      const s = inboxStats(d.dir);
      await send(
        card(
          ICON.inbox,
          "Inbox",
          `▸ ${s.files} file, ${mb(s.bytes)} MB (limite ${maxMB} MB)${oldest(s.oldestMs)}`,
        ),
        [[["🗑 Svuota", "ix:e"]]],
      );
    },

    async onCallback(q: CallbackQuery): Promise<void> {
      const chat = q.message?.chat.id;
      const mid = q.message?.message_id;
      if (!isOwnerInGroup(chat, q.from.id, { ...d, ...ctx }))
        return void (await answer(q.id));
      if (q.data === "ix:e") {
        await answer(q.id);
        const nonce = (d.nonce ?? (() => randomBytes(6).toString("hex")))();
        const s = inboxStats(d.dir);
        pending.set(nonce, mono() + EXPIRY_MS);
        bound(pending, MAX_PENDING);
        return void (await send(
          card(
            ICON.warn,
            "Svuotare l'inbox?",
            `▸ ${s.files} file, ${mb(s.bytes)} MB\n▸ i file eliminati non si recuperano`,
          ),
          [[["🗑 Svuota", `ix:y:${nonce}`, "danger"]]],
        ));
      }
      const nonce = q.data?.startsWith("ix:y:") ? q.data.slice(5) : "";
      const exp = pending.get(nonce);
      pending.delete(nonce); // single use: a second tap finds nothing
      if (exp === undefined || mono() > exp) {
        await answer(q.id, "scaduto");
        if (mid !== undefined) void clearKeyboard(ctx.groupChatId, mid);
        return;
      }
      await answer(q.id);
      const r = emptyInbox(d.dir);
      if (mid !== undefined)
        void edit(() =>
          ctx.api.editMessageText(
            ctx.groupChatId,
            mid,
            card(
              ICON.ok,
              "Inbox svuotata",
              `▸ ${r.files} file, ${mb(r.bytes)} MB liberati`,
            ),
            HTML,
          ),
        );
    },
  };
}
