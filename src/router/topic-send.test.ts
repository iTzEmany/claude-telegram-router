import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Session } from "./registry.ts";
import { createTopicSend, POSTING_METHODS, postingApi } from "./topic-send.ts";
import { TopicGoneError } from "./topics.ts";

function setup(opts: { live?: boolean; recreateFails?: boolean } = {}) {
  const welcomes: unknown[] = [];
  const s = {
    claudePid: 1,
    threadId: 7 as number | null,
    topicName: "n",
    conn: { send: (m: unknown) => welcomes.push(m) },
  } as unknown as Session;
  let created = 0;
  let chain: Promise<unknown> = Promise.resolve();
  const recreateArgs: number[] = [];
  const topics = {
    recreate: (_pid: number, stale: number) => {
      recreateArgs.push(stale);
      const run = chain.then(async () => {
        if (opts.recreateFails) throw new Error("boom");
        if (s.threadId === stale || created === 0) {
          await Promise.resolve();
          if (created === 0) created++;
        }
        return { threadId: 100 + created, name: "n" };
      });
      chain = run.catch(() => {});
      return run;
    },
  };
  const ts = createTopicSend({
    topics: topics as never,
    setTopic: (_p, t) => {
      s.threadId = t;
    },
    groupChatId: -1,
    isLive: () => opts.live ?? true,
  });
  return { s, ts, welcomes, recreateArgs, created: () => created };
}
const gone = () => new TopicGoneError("gone");

test("no topic yet throws without sending", async () => {
  const { s, ts } = setup();
  s.threadId = null;
  let calls = 0;
  await expect(ts.sendInTopic(s, async () => void calls++)).rejects.toThrow(
    "no topic",
  );
  expect(calls).toBe(0);
});

test("gone: recreates once, retries in the new thread, welcomes", async () => {
  const { s, ts, welcomes } = setup();
  const seen: number[] = [];
  await ts.sendInTopic(s, async (t) => {
    seen.push(t);
    if (seen.length === 1) throw gone();
  });
  expect(seen).toEqual([7, 101]);
  expect(welcomes).toHaveLength(1);
});

test("the stale thread is the one the send used, not the one read later", async () => {
  const { s, ts, recreateArgs } = setup();
  const seen: number[] = [];
  await ts.sendInTopic(s, async (t) => {
    seen.push(t);
    if (seen.length === 1) {
      s.threadId = 99; // a concurrent recreate finished meanwhile
      throw gone();
    }
  });
  expect(recreateArgs).toEqual([]);
  expect(seen).toEqual([7, 99]);
});

test("a failed recreate surfaces the original error, no retry", async () => {
  const { s, ts } = setup({ recreateFails: true });
  let calls = 0;
  await expect(
    ts.sendInTopic(s, async () => {
      calls++;
      throw gone();
    }),
  ).rejects.toBeInstanceOf(TopicGoneError);
  expect(calls).toBe(1);
});

test("a session that ended during the recreate is not retried", async () => {
  const { s, ts } = setup({ live: false });
  let calls = 0;
  await expect(
    ts.sendInTopic(s, async () => {
      calls++;
      throw gone();
    }),
  ).rejects.toBeInstanceOf(TopicGoneError);
  expect(calls).toBe(1);
});

test("concurrent gone errors: one welcome, both retries in the new thread", async () => {
  const { s, ts, welcomes, created } = setup();
  const seen: number[] = [];
  const send = async (t: number) => {
    seen.push(t);
    if (t === 7) throw gone();
  };
  await Promise.all([ts.sendInTopic(s, send), ts.sendInTopic(s, send)]);
  expect(created()).toBe(1);
  expect(welcomes).toHaveLength(1);
  expect(seen.filter((t) => t === 101)).toHaveLength(2);
});

test("every send* call on the bot api in src/router is intercepted by the posting proxy", () => {
  const dir = import.meta.dir;
  const found = new Set<string>();
  for (const f of readdirSync(dir, { recursive: true }) as string[])
    if (f.endsWith(".ts") && !f.endsWith(".test.ts"))
      for (const m of readFileSync(join(dir, f), "utf8").matchAll(
        /[aA]pi\.(send[A-Z]\w*)\(/g,
      ))
        found.add(m[1] as string);
  expect(found.size).toBeGreaterThan(0);
  for (const m of found) expect(POSTING_METHODS.has(m)).toBe(true);
});

test("postingApi reports the thread of posts only; edits and thread-less posts do not", async () => {
  const raw = {
    sendMessage: async (_c: number, _t: string, o?: object) => ({ o }),
    editMessageText: async (_c: number, _t: string, o?: object) => ({ o }),
    token: "x",
  };
  const posted: number[] = [];
  const api = postingApi(raw as never, (t) =>
    posted.push(t),
  ) as unknown as typeof raw;
  const res = await api.sendMessage(1, "hi", { message_thread_id: 7 });
  expect(res).toEqual({ o: { message_thread_id: 7 } });
  await api.sendMessage(1, "no thread");
  await api.editMessageText(1, "e", { message_thread_id: 8 });
  expect(api.token).toBe("x");
  expect(posted).toEqual([7]);
});
