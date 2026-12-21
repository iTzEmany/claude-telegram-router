import { GrammyError } from "grammy";
import type { RouterCtx } from "./context.ts";
import { log } from "./log.ts";
import type { Session } from "./registry.ts";

export type Presence = {
  /** The owner's message reached the chat: react 👀 and start the typing indicator in its topic. */
  received(msgId: number, s: Session): void;
  start(s: Session): void;
  /** `fromFinal`: a final just arrived; it is ignored when the typing started a moment ago (late final of the previous turn). */
  stop(s: Session, fromFinal?: boolean): void;
  stopAll(): void;
  /** A turn is running in this chat (typing indicator on: prompt or owner message seen, no final yet). */
  isActive(s: Session): boolean;
};

type Typing = {
  tick: ReturnType<typeof setInterval>;
  limit: ReturnType<typeof setTimeout>;
  since: number;
};

const MAX_TOPICS = 5;

export function createPresence(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId">,
  opts: {
    everyMs?: number;
    maxMs?: number;
    graceMs?: number;
    now?: () => number;
  },
): Presence {
  const everyMs = opts.everyMs ?? 4500;
  const maxMs = opts.maxMs ?? 10 * 60_000;
  const graceMs = opts.graceMs ?? 2000;
  const now = opts.now ?? Date.now;
  const typing = new Map<number, Typing>();
  let pausedUntil = 0; // a 429 silences typing everywhere

  function end(pid: number) {
    const t = typing.get(pid);
    if (!t) return;
    clearInterval(t.tick);
    clearTimeout(t.limit);
    typing.delete(pid);
  }

  // Typing is sent directly, never through the paced queue: it would eat the 20/min window the chat's
  // messages need. Cost is bounded instead: one action per topic per everyMs, at most MAX_TOPICS topics.
  function start(s: Session) {
    if (s.threadId === null || typing.has(s.claudePid)) return;
    if (typing.size >= MAX_TOPICS || now() < pausedUntil) return;
    let inFlight = false;
    const act = () => {
      const thread = s.threadId; // read at send time: the topic may have been recreated
      if (thread === null || inFlight) return;
      inFlight = true;
      ctx.api
        .sendChatAction(ctx.groupChatId, "typing", {
          message_thread_id: thread,
        })
        .catch((e) => {
          end(s.claudePid);
          const wait =
            e instanceof GrammyError && e.error_code === 429
              ? e.parameters.retry_after
              : undefined;
          if (wait !== undefined) {
            pausedUntil = now() + wait * 1000;
            for (const pid of [...typing.keys()]) end(pid);
          }
          log("router.presence_error", { what: "typing" });
        })
        .finally(() => {
          inFlight = false;
        });
    };
    const tick = setInterval(act, everyMs);
    const limit = setTimeout(() => end(s.claudePid), maxMs);
    tick.unref?.();
    limit.unref?.();
    typing.set(s.claudePid, { tick, limit, since: now() });
    act();
  }

  return {
    received(msgId, s) {
      ctx.queue
        .push(
          () =>
            ctx.api.setMessageReaction(ctx.groupChatId, msgId, [
              { type: "emoji", emoji: "👀" },
            ]),
          { priority: true },
        )
        .catch(() => log("router.presence_error", { what: "reaction" }));
      start(s);
    },
    start,
    stop(s, fromFinal = false) {
      const t = typing.get(s.claudePid);
      if (fromFinal && t && now() - t.since < graceMs) return;
      end(s.claudePid);
    },
    isActive: (s) => typing.has(s.claudePid),
    stopAll() {
      for (const pid of [...typing.keys()]) end(pid);
    },
  };
}
