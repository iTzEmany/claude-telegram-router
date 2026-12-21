import { join } from "node:path";
import { createOutboxApi } from "./bot.ts";
import type { RouterOptions } from "./options.ts";
import { createOutbox, type Outbox } from "./outbox.ts";
import type { createPacedQueue } from "./queue.ts";
import type { Session } from "./registry.ts";
import { postingApi } from "./topic-send.ts";

// The durable chat-topic output: its Bot API client, the outbox, and the map of recreated topics its onGone reads.
export function wireOutbox(d: {
  token: string;
  groupChatId: number;
  queue: ReturnType<typeof createPacedQueue>;
  /** Late-bound (the registry exists after this runs). */
  registry: {
    byPid: (pid: number) => Session | undefined;
    isLive: (s: Session) => boolean;
  };
  /** Late-bound: topicSend is built from ctx, which holds this outbox. */
  recreate: (s: Session, thread: number) => Promise<unknown>;
  onPosted: (tid: number) => void;
  opts: Pick<RouterOptions, "stateDir" | "apiRoot" | "client">;
}) {
  // shortcut: grows by one entry per topic recreate (rare) and is never pruned; bound it if recreates become frequent.
  const recreated = new Map<number, number>(); // gone thread -> the thread recreate() made for it
  const outboxApi = createOutboxApi(d.token, {
    client: { apiRoot: d.opts.apiRoot, ...d.opts.client },
  });
  const outbox = createOutbox({
    dir: join(d.opts.stateDir, "outbox"),
    api: postingApi(outboxApi, d.onPosted),
    formApi: outboxApi,
    queue: d.queue,
    groupChatId: d.groupChatId,
    // Topic gone: the live chat that owns it gets a new one (or the one a concurrent recreate made), else its items drop.
    // A live session on another thread gets them only if that thread replaced this one (pid reuse: spec 5).
    onGone: async (pid, thread) => {
      const s = d.registry.byPid(pid);
      if (!s || !d.registry.isLive(s) || s.threadId === null) return null;
      if (s.threadId === thread) {
        if (!(await d.recreate(s, thread)))
          throw new Error("topic recreate failed"); // retried with back-off, never dropped
      } else {
        let t: number | undefined = thread;
        for (let i = 0; i < 100 && t !== undefined && t !== s.threadId; i++)
          t = recreated.get(t);
        if (t !== s.threadId) return null;
      }
      return s.threadId;
    },
  });
  return { outbox, recreated };
}

// Last step of stop(): let queued topic closes and the outbox backlog reach Telegram (bounded: the rest replays at the next start).
export async function drainOutbox(
  outbox: Outbox,
  topics: { idle: () => Promise<unknown> },
  queue: { stop: () => void } | undefined,
) {
  let draining = true;
  await Promise.race([
    (async () => {
      await topics.idle();
      while (draining && outbox.pending() > 0)
        await new Promise((r) => setTimeout(r, 20));
    })(),
    new Promise((r) => setTimeout(r, 5000).unref()),
  ]);
  draining = false;
  await outbox.stop();
  queue?.stop();
}
