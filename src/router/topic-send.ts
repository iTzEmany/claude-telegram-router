import type { Api } from "grammy";
import type { Conn } from "./conn.ts";
import { errorFields, log } from "./log.ts";
import type { Session } from "./registry.ts";
import { isGone } from "./tg-errors.ts";
import type { Topics } from "./topics.ts";

export const POSTING_METHODS = new Set([
  "sendMessage",
  "sendDocument",
  "sendPhoto",
]);

// Every message the router posts in a topic (any caller) tells `onPosted`, so an open form stays last. Edits are not posts.
export function postingApi<A extends Api>(
  raw: A,
  onPosted: (threadId: number) => void,
): A {
  return new Proxy(raw, {
    get(t, k) {
      const v = Reflect.get(t, k, t);
      if (
        typeof k !== "string" ||
        !POSTING_METHODS.has(k) ||
        typeof v !== "function"
      )
        return v;
      return async (...a: unknown[]) => {
        const res = await (v as (...x: unknown[]) => Promise<unknown>).apply(
          t,
          a,
        );
        const tid = (a[2] as { message_thread_id?: number } | undefined)
          ?.message_thread_id;
        if (tid !== undefined) onPosted(tid);
        return res;
      };
    },
  });
}

export type SendInTopic = <T>(
  s: Session,
  send: (threadId: number) => Promise<T>,
) => Promise<T>;

export function createTopicSend(d: {
  topics: Topics;
  setTopic: (pid: number, threadId: number, name: string) => void;
  groupChatId: number;
  isLive: (s: Session) => boolean;
}) {
  // The topic was deleted in Telegram while the chat is live: make a new one and tell the plugin.
  async function recreate(s: Session, stale: number): Promise<boolean> {
    try {
      if (s.threadId !== stale) return true; // someone else already recreated it
      const t = await d.topics.recreate(s.claudePid, stale);
      if (s.threadId !== stale) return true; // a concurrent caller finished first: it told the plugin
      d.setTopic(s.claudePid, t.threadId, t.name);
      welcome(s.conn, s);
      return true;
    } catch (e) {
      log("router.recreate_failed", { pid: s.claudePid, ...errorFields(e) });
      return false;
    }
  }
  const welcome = (conn: Conn | null, s: Session) =>
    conn?.send({
      type: "welcome",
      topicName: s.topicName as string,
      threadId: s.threadId as number,
      chatId: String(d.groupChatId),
    });

  // Runs `send` in the session's current topic; if the topic is gone, recreates it and retries once.
  const sendInTopic: SendInTopic = async (s, send) => {
    const stale = s.threadId;
    if (stale === null) throw new Error("this chat has no topic yet");
    try {
      return await send(stale);
    } catch (e) {
      if (!isGone(e) || !(await recreate(s, stale))) throw e;
      if (!d.isLive(s)) {
        log("router.retry_skipped", { pid: s.claudePid });
        throw e;
      }
      return send(s.threadId as number);
    }
  };
  return { recreate, welcome, sendInTopic };
}
