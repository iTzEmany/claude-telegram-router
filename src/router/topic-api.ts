import { GrammyError } from "grammy";
import type { RouterCtx } from "./context.ts";
import { GONE_PATTERNS, TOPIC_NOT_MODIFIED } from "./tg-errors.ts";
import { type TopicApi, TopicGoneError } from "./topics.ts";

// Close/reopen on a topic already in that state is success; a vanished topic becomes TopicGoneError.
async function mapErrors<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof GrammyError && e.error_code === 400) {
      if (TOPIC_NOT_MODIFIED.test(e.description)) return undefined;
      if (GONE_PATTERNS.some((p) => p.test(e.description)))
        throw new TopicGoneError(e.description);
    }
    throw e;
  }
}

export function createTopicApi(
  ctx: Pick<RouterCtx, "api" | "queue" | "groupChatId" | "outbox">,
): TopicApi {
  const { api, queue, groupChatId, outbox } = ctx;
  return {
    async create(name) {
      const t = await queue.push(() => api.createForumTopic(groupChatId, name));
      return t.message_thread_id;
    },
    // Behind the topic's backlog in the outbox, not awaited: topics.serial must not wait on an outage.
    // pid 0: a close never retargets (the outbox treats a gone topic as already closed).
    async close(threadId) {
      void outbox.put({
        pid: 0,
        thread: threadId,
        kind: "notice",
        op: { m: "close" },
      });
    },
    async reopen(threadId) {
      // A close in flight cannot be called back: cancelClose waits for that one attempt (topics.serial waits with it,
      // bounded by one API call), so the reopen below is sent after it and the topic ends open.
      if (await outbox.cancelClose(threadId)) return; // the close never reached Telegram: still open
      await mapErrors(() =>
        queue.push(() => api.reopenForumTopic(groupChatId, threadId)),
      );
    },
    async rename(threadId, name) {
      await mapErrors(() =>
        queue.push(() => api.editForumTopic(groupChatId, threadId, { name })),
      );
    },
  };
}
