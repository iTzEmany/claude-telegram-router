import { afterEach, expect, test } from "bun:test";
import { GrammyError } from "grammy";
import { createFakeTelegram } from "../test/fake-telegram.ts";
import {
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";
import { createBot } from "./bot.ts";
import { createPresence } from "./presence.ts";
import { createPacedQueue } from "./queue.ts";
import type { Session } from "./registry.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});

const fakeApi = (calls: unknown[], fail?: () => unknown) => ({
  sendChatAction: async (_c: number, a: string, o: unknown) => {
    calls.push([a, o]);
    const e = fail?.();
    if (e) throw e;
    return true;
  },
});

const sess = (pid: number, threadId: number | null = pid) =>
  ({ claudePid: pid, threadId }) as Session;

test("typing: direct sends (never the queue), every tick, stops at stop and at the cap; none without a topic", async () => {
  const calls: unknown[] = [];
  const q = createPacedQueue({ perMinute: 1000 });
  const pushed: number[] = [];
  const spy = {
    ...q,
    push: ((fn: () => Promise<unknown>, o?: { priority?: boolean }) => {
      pushed.push(1);
      return q.push(fn, o);
    }) as never,
  };
  const p = createPresence(
    { api: fakeApi(calls) as never, queue: spy, groupChatId: -1 },
    { everyMs: 20, maxMs: 150 },
  );
  const s = sess(1, 7);
  p.start(sess(2, null));
  p.start(s);
  p.start(s); // idempotent
  await waitFor(() => calls.length >= 3);
  expect(calls[0]).toEqual(["typing", { message_thread_id: 7 }]);
  expect(pushed).toHaveLength(0);
  p.stop(s);
  const n = calls.length;
  await Bun.sleep(80);
  expect(calls.length).toBe(n);
  p.start(s);
  await Bun.sleep(300); // cap at 150 ms
  const m = calls.length;
  await Bun.sleep(80);
  expect(calls.length).toBe(m);
  q.stop();
});

test("typing: at most 5 topics; an error stops that topic; a 429 silences all for retry_after", async () => {
  const calls: unknown[] = [];
  let t = 0;
  let fail: unknown;
  const p = createPresence(
    {
      api: fakeApi(calls, () => fail) as never,
      queue: createPacedQueue(),
      groupChatId: -1,
    },
    { everyMs: 20, now: () => t },
  );
  for (let i = 1; i <= 7; i++) p.start(sess(i));
  expect(calls).toHaveLength(5);
  fail = new Error("boom");
  await Bun.sleep(40); // every loop fails once and ends
  const n = calls.length;
  await Bun.sleep(60);
  expect(calls.length).toBe(n);
  fail = new GrammyError(
    "x",
    {
      ok: false,
      error_code: 429,
      description: "Too Many",
      parameters: { retry_after: 3 },
    } as never,
    "sendChatAction",
    {},
  );
  p.start(sess(1)); // fails with 429
  await Bun.sleep(10);
  fail = undefined;
  const m = calls.length;
  p.start(sess(2)); // paused
  expect(calls.length).toBe(m);
  t = 4000;
  p.start(sess(2));
  expect(calls.length).toBe(m + 1);
  p.stopAll();
});

test("typing: a late final right after a start does not stop it; a later final does; drop and /stop stop it", () => {
  const calls: unknown[] = [];
  let t = 0;
  const p = createPresence(
    {
      api: fakeApi(calls) as never,
      queue: createPacedQueue(),
      groupChatId: -1,
    },
    { everyMs: 10_000, now: () => t },
  );
  const s = sess(1);
  p.start(s);
  t = 500;
  p.stop(s, true); // late final of the previous turn
  t = 600;
  p.start(s); // still running: idempotent
  expect(calls).toHaveLength(1);
  t = 5000;
  p.stop(s, true);
  p.start(s);
  expect(calls).toHaveLength(2); // had stopped, so this started anew
  p.stop(s); // /stop or session end: unconditional
  t = 5100;
  p.start(s);
  expect(calls).toHaveLength(3);
  p.stopAll();
});

test("👀 goes through the priority lane", async () => {
  const opts: unknown[] = [];
  const queue = {
    push: (fn: () => Promise<unknown>, o?: unknown) => {
      opts.push(o);
      return fn();
    },
  };
  const api = {
    setMessageReaction: async () => true,
    sendChatAction: async () => true,
  };
  createPresence(
    { api: api as never, queue: queue as never, groupChatId: -1 },
    {},
  ).received(5, sess(1));
  expect(opts).toEqual([{ priority: true }]);
});

test("end to end: 👀 and typing after delivery, typing stops at the final", async () => {
  h = await startHarness({});
  const { c, threadId } = await h.join(1, h.project("a"));
  h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "hello" });
  await c.next("inbound");
  await waitFor(() => h?.tg.callsOf("setMessageReaction").length === 1);
  expect(h.tg.callsOf("setMessageReaction")[0]).toMatchObject({
    chat_id: GROUP,
    reaction: [{ type: "emoji", emoji: "👀" }],
  });
  await waitFor(() => (h?.tg.callsOf("sendChatAction").length ?? 0) >= 1);
  expect(h.tg.callsOf("sendChatAction")[0]).toMatchObject({
    action: "typing",
    message_thread_id: threadId,
  });
  const hook = await h.connect(1, "/x", false);
  hook.send({
    type: "mirror",
    v: 1,
    claudePid: 1,
    kind: "final",
    text: "done",
    parts: [{ html: "done", plain: "done" }],
  } as never);
  await waitFor(() => h?.tg.callsOf("sendMessage").length === 1);
  await Bun.sleep(30);
  const n = h.tg.callsOf("sendChatAction").length;
  await Bun.sleep(100);
  expect(h.tg.callsOf("sendChatAction").length).toBe(n);
});

test("no 👀 and no typing for a message nobody received", async () => {
  h = await startHarness();
  await h.join(1, h.project("a"));
  h.tg.message({ chatId: GROUP, fromId: USER, threadId: 9999, text: "hello" });
  await Bun.sleep(150);
  expect(h.tg.callsOf("setMessageReaction")).toHaveLength(0);
  expect(h.tg.callsOf("sendChatAction")).toHaveLength(0);
});

test("a terminal prompt starts typing; a final and session end stop it", async () => {
  h = await startHarness({
    router: { presence: { everyMs: 20, graceMs: 0 } },
  });
  const { c } = await h.join(1, h.project("a"));
  await h.join(2, h.project("b"));
  const hook = await h.connect(1, "/x", false);
  const hook2 = await h.connect(2, "/x", false);
  const actions = () => h?.tg.callsOf("sendChatAction").length ?? 0;
  const stable = async () => {
    await Bun.sleep(60);
    const n = actions();
    await Bun.sleep(100);
    return actions() === n;
  };
  const m = (pid: number, kind: string) =>
    ({
      type: "mirror",
      v: 1,
      claudePid: pid,
      kind,
      text: kind === "prompt" ? "hi" : "",
      parts: [],
    }) as never;
  expect(actions()).toBe(0);
  hook.send(m(1, "prompt"));
  await waitFor(() => actions() >= 3);
  hook.send(m(1, "final"));
  expect(await stable()).toBe(true);
  hook.send(m(1, "prompt"));
  hook2.send(m(2, "prompt"));
  await waitFor(() => actions() >= 6);
  c.send({ type: "bye" });
  hook2.send(m(2, "final"));
  expect(await stable()).toBe(true);
});

test("a 429 on typing goes through the real bot stack unretried (presence pauses)", async () => {
  const tg = createFakeTelegram();
  const bot = createBot(tg.token, {
    client: tg.clientOptions,
    botInfo: tg.botInfo,
  });
  tg.failNext("sendChatAction", {
    error_code: 429,
    description: "Too Many Requests",
    parameters: { retry_after: 30 },
  });
  const p = createPresence(
    { api: bot.api, queue: createPacedQueue(), groupChatId: -1 },
    { everyMs: 20 },
  );
  p.start(sess(1));
  await Bun.sleep(100);
  expect(tg.callsOf("sendChatAction")).toHaveLength(1); // not retried, loop ended, paused
  p.stopAll();
  tg.stop();
});

test("isActive: true from start to stop, per chat", () => {
  const p = createPresence(
    {
      api: fakeApi([]) as never,
      queue: createPacedQueue(),
      groupChatId: GROUP,
    },
    { everyMs: 10_000 },
  );
  const a = sess(1);
  expect(p.isActive(a)).toBe(false);
  p.start(a);
  expect(p.isActive(a)).toBe(true);
  expect(p.isActive(sess(2))).toBe(false);
  p.stop(a);
  expect(p.isActive(a)).toBe(false);
  p.stopAll();
});
