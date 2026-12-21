// /riavvia (R-111, K-39): a confirmation button, then `systemctl --user restart --no-block`. The spawn is injected:
// tests never run the real systemctl. Only «🔄 Riavvia» acts; no reaction or key ever does.
import { randomBytes } from "node:crypto";
import type { CallbackQuery } from "grammy/types";
import { runCapture } from "../shared/proc.ts";
import { buttonKit } from "./buttons.ts";
import type { RouterCtx } from "./context.ts";
import { SILENT } from "./events.ts";
import { isOwnerInGroup } from "./gate.ts";
import { codeFields, log } from "./log.ts";
import { card, head, ICON, notice } from "./look.ts";
import type { RouterState } from "./state.ts";

export const RESTART_ARGV = [
  "systemctl",
  "--user",
  "restart",
  "--no-block",
  "telegram-router",
];
// HTML (F-24, F-31)
export const RESTART_TOPIC_TEXT = notice(
  ICON.info,
  "/riavvia",
  "usalo nel General",
);
const HTML = { parse_mode: "HTML" } as const;
export const RESTART_ASK_TITLE = "Riavviare il router?";
const EXPIRY_MS = 60_000;
export const MARKER_MAX_AGE_MS = 120_000;

/** Runs argv without a shell; resolves with the exit code, rejects when it cannot start. */
export type Runner = (argv: string[]) => Promise<number>;
export const defaultRunner: Runner = async (argv) =>
  (await runCapture(argv, 10_000, "ignore")).code; // --no-block: returns at once; -1 = the 10 s deadline

export function createRestart(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId">,
  d: {
    allowFrom: Set<string>;
    state: Pick<RouterState, "restartAsked">;
    save: () => void;
    pendingCount: () => number; // permission requests waiting now
    run?: Runner;
    now?: () => number; // wall clock: the marker
    mono?: () => number; // monotonic: the 60 s expiry (a wall-clock jump cannot extend it)
    nonce?: () => string;
  },
) {
  const now = d.now ?? Date.now;
  const mono = d.mono ?? (() => performance.now());
  const run = d.run ?? defaultRunner;
  const { keyboard, edit, answer } = buttonKit(ctx);
  let pending: { nonce: string; expires: number } | undefined; // a new /riavvia replaces it

  return {
    /** General: post the confirmation. */
    async ask(): Promise<void> {
      const nonce = (d.nonce ?? (() => randomBytes(6).toString("hex")))();
      const n = d.pendingCount();
      try {
        await ctx.queue.push(
          () =>
            ctx.api.sendMessage(
              ctx.groupChatId,
              card(
                ICON.warn,
                RESTART_ASK_TITLE,
                `▸ ${n} richieste di permesso in attesa\n▸ il router si ferma per qualche secondo`,
              ),
              {
                ...SILENT,
                ...HTML,
                reply_markup: keyboard([
                  [["🔄 Riavvia", `rs:${nonce}`, "danger"]],
                ]),
              },
            ),
          { priority: true },
        );
        pending = { nonce, expires: mono() + EXPIRY_MS };
      } catch (e) {
        log("restart.ask_error", codeFields(e));
      }
    },

    async onCallback(q: CallbackQuery): Promise<void> {
      const chat = q.message?.chat.id;
      const mid = q.message?.message_id;
      if (!isOwnerInGroup(chat, q.from.id, { ...d, ...ctx }))
        return void (await answer(q.id));
      const p = pending;
      // consumed before anything else: a second tap finds nothing and cannot spawn twice
      if (!p || q.data !== `rs:${p.nonce}` || mono() > p.expires)
        return void (await answer(q.id, "scaduto"));
      pending = undefined;
      await answer(q.id, "riavvio…");
      d.state.restartAsked = { at: now() };
      try {
        d.save();
      } catch (e) {
        log("restart.save_error", codeFields(e));
      }
      // the edit goes after the spawn: a stalled paced queue must not delay the restart
      if (mid !== undefined)
        void edit(() =>
          ctx.api.editMessageText(
            ctx.groupChatId,
            mid,
            head(ICON.restart, "Riavvio", "in corso"),
            HTML,
          ),
        );
      let ok = false;
      try {
        ok = (await run(RESTART_ARGV)) === 0;
      } catch (e) {
        log("restart.spawn_error", codeFields(e));
      }
      if (!ok) {
        d.state.restartAsked = undefined; // nothing restarts: no «di nuovo attivo» later
        try {
          d.save();
        } catch (e) {
          log("restart.save_error", codeFields(e));
        }
        if (mid !== undefined)
          void edit(() =>
            ctx.api.editMessageText(
              ctx.groupChatId,
              mid,
              notice(ICON.error, "Riavvio", "non riuscito"),
              HTML,
            ),
          );
      }
    },
  };
}

/** At startup: a marker under 2 min old -> silent «di nuovo attivo» in General; always cleared (a future one too). */
export function announceRestart(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId">,
  state: Pick<RouterState, "restartAsked">,
  save: () => void,
  now = Date.now(),
): void {
  const m = state.restartAsked;
  if (!m) return;
  state.restartAsked = undefined;
  try {
    save();
  } catch (e) {
    log("restart.save_error", codeFields(e));
  }
  const age = now - m.at;
  // boundary: exactly 0 ms old is fresh, exactly 120 000 ms is already old
  if (!Number.isFinite(m.at) || age < 0 || age >= MARKER_MAX_AGE_MS) return;
  try {
    void ctx.queue
      .push(() =>
        ctx.api.sendMessage(
          ctx.groupChatId,
          head(ICON.ok, "Router", "di nuovo attivo"),
          { ...SILENT, ...HTML },
        ),
      )
      .catch((e) => log("restart.announce_error", codeFields(e)));
  } catch (e) {
    log("restart.announce_error", codeFields(e));
  }
}
