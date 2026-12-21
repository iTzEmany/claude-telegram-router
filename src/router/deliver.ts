import { errorFields, log } from "./log.ts";
import type { Session } from "./registry.ts";

export type TopicChains = {
  /**
   * Per-topic chain for everything that reaches a chat (messages, option taps, later typing): order within
   * a topic is kept and a slow step delays only its own topic. Errors are logged, never break the chain.
   */
  enqueue(thread: number, fn: () => Promise<void> | void): void;
  idle(): boolean;
};

/** One per router: no module state, so routers in one process never share chains. */
export function createTopicChains(): TopicChains {
  const chains = new Map<number, Promise<void>>();
  return {
    enqueue(thread, fn) {
      const next: Promise<void> = (chains.get(thread) ?? Promise.resolve())
        .then(fn)
        .catch((e) => log("inbound.deliver_error", errorFields(e)))
        .finally(() => {
          if (chains.get(thread) === next) chains.delete(thread);
        });
      chains.set(thread, next);
    },
    idle: () => chains.size === 0,
  };
}

/**
 * The one entry point of text into a chat. Today it forwards `inbound` to the plugin;
 * Phase 3 classification (typed input) and the K-07 wait plug in here.
 * Returns whether it was sent; `touch` runs only then.
 */
export function deliverText(
  s: Session,
  content: string,
  meta: Record<string, string>,
  touch: (s: Session) => void,
): boolean {
  if (!s.conn) return false;
  s.conn.send({ type: "inbound", content, meta });
  touch(s);
  return true;
}
