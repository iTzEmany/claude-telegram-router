import { type Bot, GrammyError } from "grammy";
import { errorFields, log } from "./log.ts";

export const ALLOWED_UPDATES = [
  "message",
  "my_chat_member",
  "callback_query",
  "message_reaction",
] as const;

const MAX_409 = 8;
const MAX_GETME = 5;
const STABLE_MS = 30_000; // a polling run this long resets the failure count

type Wait = {
  backoff: (attempt: number) => number;
  sleep: (ms: number) => Promise<void>;
};

// bot.init() would retry forever and silently: bounded attempts, logged.
export async function loadBotInfo(bot: Bot, w: Wait): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      bot.botInfo = await bot.api.getMe();
      return;
    } catch (e) {
      if (
        attempt >= MAX_GETME ||
        (e instanceof GrammyError && e.error_code === 401)
      )
        throw e;
      log("router.getme_error", { attempt, ...errorFields(e) });
      await w.sleep(w.backoff(attempt));
    }
  }
}

// Mirrors the official plugin: retry polling with backoff; a persistent 409 means another poller holds the token.
export async function pollLoop(
  bot: Bot,
  w: Wait & { isStopping: () => boolean; onFatal?: () => void },
): Promise<void> {
  for (let attempt = 1; !w.isStopping(); attempt++) {
    let startedAt = 0;
    try {
      await bot.start({
        allowed_updates: [...ALLOWED_UPDATES],
        onStart: () => {
          startedAt = Date.now();
        },
      });
      return; // bot.stop() was called
    } catch (err) {
      if (
        w.isStopping() ||
        (err instanceof Error && err.message === "Aborted delay")
      )
        return;
      if (startedAt && Date.now() - startedAt >= STABLE_MS) attempt = 1;
      const code = err instanceof GrammyError ? err.error_code : 0;
      if (code === 401) {
        log("router.poll_unauthorized");
        w.onFatal?.();
        return;
      }
      if (code === 409 && attempt >= MAX_409) {
        log("router.poll_conflict", { attempts: attempt });
        w.onFatal?.();
        return;
      }
      const delay = w.backoff(attempt);
      log("router.poll_error", { attempt, delay, ...errorFields(err) });
      await w.sleep(delay);
    }
  }
}

// A sleep that `wake` cuts short (stop() aborts it so backoffs do not delay shutdown).
export const wakeableSleep =
  (wake: AbortSignal) =>
  (ms: number): Promise<void> =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      wake.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          r();
        },
        { once: true },
      );
    });
