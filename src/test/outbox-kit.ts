// A real outbox for module tests: started, journaling under a fresh temp dir. stopOutboxes() in afterEach closes them.
import { join } from "node:path";
import { type Api, GrammyError } from "grammy";
import { createOutbox, type Outbox } from "../router/outbox.ts";
import type { PacedQueue } from "../router/queue.ts";
import { tmpDir } from "./setup.ts";

const open: Outbox[] = [];

export function testOutbox(
  api: unknown,
  o: {
    groupChatId?: number; // default 1
    queue?: Pick<PacedQueue, "push">; // default: runs each call at once
    onGone?: (pid: number, thread: number) => Promise<number | null>; // default: the topic's items drop
    dir?: string; // <state>/outbox: doc paths are vetted against its parent
    backoff?: (attempt: number) => number;
    limits?: { bytes?: number };
  } = {},
): Outbox {
  const ob = createOutbox({
    dir: o.dir ?? join(tmpDir("ob-"), "outbox"),
    api: api as Api,
    queue: (o.queue ?? {
      push: (f: () => Promise<unknown>) => f(),
    }) as PacedQueue,
    groupChatId: o.groupChatId ?? 1,
    onGone: o.onGone ?? (async () => null),
    ...(o.backoff ? { backoff: o.backoff } : {}),
    ...(o.limits ? { limits: o.limits } : {}),
  });
  ob.start();
  open.push(ob);
  return ob;
}

export async function stopOutboxes(): Promise<void> {
  for (const ob of open.splice(0)) await ob.stop();
}

/** A Bot API 400 the outbox does not retry: the call fails once and its `done` resolves not ok. */
export const tgReject = (description = "Bad Request: boom") =>
  new GrammyError(
    "call failed",
    { ok: false, error_code: 400, description } as never,
    "x",
    {},
  );
