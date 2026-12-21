import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GrammyError } from "grammy";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import {
  type Client,
  type Harness,
  startHarness,
  waitFor,
} from "../test/router-harness.ts";
import { createDigest } from "./digest.ts";
import * as logMod from "./log.ts";
import type { Session } from "./registry.ts";
import { emptyState } from "./state.ts";
import { createStats, renderStats } from "./stats.ts";

let h: Harness;
afterEach(async () => {
  await h?.stop();
  await stopOutboxes();
});

const start = () => startHarness({ router: { statsEditMs: 80 } });
const sent = () => h.tg.callsOf("sendMessage");
const edits = () => h.tg.callsOf("editMessageText");
const pins = () => h.tg.callsOf("pinChatMessage");
const stats = (hook: Client, pid: number, o: Record<string, unknown> = {}) =>
  hook.send({
    type: "stats",
    v: 1,
    claudePid: pid,
    costUsd: 2.15,
    tokens: 4_100_000,
    contextPct: 37,
    windowSize: 1_000_000,
    ...o,
  } as never);
const body = (c: unknown) => (c as { text: string }).text;
const stored = () =>
  JSON.parse(readFileSync(join(h.stateDir, "state.json"), "utf8")).topics as {
    threadId: number;
    statsMessageId?: number;
  }[];

test("first stats: silent post in the topic, pinned silently, id persisted", async () => {
  h = await start();
  const { threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  stats(hook, 1);
  await waitFor(() => pins().length === 1);
  expect(sent()).toHaveLength(1);
  const p = sent()[0] as Record<string, unknown>;
  expect(p.text).toBe("📊 <b>Sessione</b> · $2.15 · 4.1M token · 37% contesto");
  expect(p.parse_mode).toBe("HTML");
  expect(p.message_thread_id).toBe(threadId);
  expect(p.disable_notification).toBe(true);
  expect(pins()[0]).toMatchObject({
    message_id: 1,
    disable_notification: true,
  });
  expect(stored().find((t) => t.threadId === threadId)?.statsMessageId).toBe(1);
});

test("null context renders a dash", async () => {
  h = await start();
  await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  stats(hook, 1, { contextPct: null, costUsd: 0, tokens: 950 });
  await waitFor(() => sent().length === 1);
  expect(body(sent()[0] as never)).toBe(
    "📊 <b>Sessione</b> · $0.00 · 950 token · — contesto",
  );
});

test("edits only when the text changed, at most one per window, with the latest values", async () => {
  h = await start();
  await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  stats(hook, 1);
  await waitFor(() => pins().length === 1);
  stats(hook, 1); // same text: nothing
  await Bun.sleep(150);
  expect(edits()).toHaveLength(0);
  stats(hook, 1, { costUsd: 3 });
  stats(hook, 1, { costUsd: 4 });
  stats(hook, 1, { costUsd: 5 });
  await waitFor(() => edits().length === 1);
  await Bun.sleep(30);
  expect(edits()).toHaveLength(1);
  expect(body(edits()[0] as never)).toContain("$5.00");
  expect(edits()[0]).toMatchObject({ message_id: 1 });
  expect(sent()).toHaveLength(1);
  expect(pins()).toHaveLength(1);
});

test("a router restart edits the persisted message instead of posting", async () => {
  h = await start();
  await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  stats(hook, 1);
  await waitFor(() => pins().length === 1);
  await h.restart({ statsEditMs: 80 });
  const hook2 = await h.connect(1, "/x", false);
  stats(hook2, 1, { costUsd: 9 });
  await waitFor(() => edits().length === 1);
  expect(edits()[0]).toMatchObject({ message_id: 1 });
  expect(sent()).toHaveLength(1);
  expect(pins()).toHaveLength(1);
});

test("a vanished message: new post, new pin, new id persisted", async () => {
  h = await start();
  const { threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  stats(hook, 1);
  await waitFor(() => pins().length === 1);
  h.tg.failNext("editMessageText", {
    error_code: 400,
    description: "Bad Request: message to edit not found",
  });
  stats(hook, 1, { costUsd: 7 });
  await waitFor(() => pins().length === 2);
  expect(sent()).toHaveLength(2);
  const id = (pins()[1] as { message_id: number }).message_id;
  expect(id).not.toBe(1);
  expect(stored().find((t) => t.threadId === threadId)?.statsMessageId).toBe(
    id,
  );
});

test("'not modified' is ignored", async () => {
  h = await start();
  await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  stats(hook, 1);
  await waitFor(() => pins().length === 1);
  h.tg.failNext("editMessageText", {
    error_code: 400,
    description: "Bad Request: message is not modified",
  });
  stats(hook, 1, { costUsd: 8 });
  await waitFor(() => edits().length === 1);
  await Bun.sleep(30);
  expect(sent()).toHaveLength(1);
});

test("pin failure keeps the unpinned message and logs once without text", async () => {
  h = await start();
  const spy = spyOn(logMod, "log");
  await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  h.tg.failNext(
    "pinChatMessage",
    {
      error_code: 400,
      description: "Bad Request: not enough rights to pin a message",
    },
    5,
  );
  stats(hook, 1);
  await waitFor(() => pins().length === 1);
  stats(hook, 1, { costUsd: 5 });
  await waitFor(() => edits().length === 1);
  const logged = spy.mock.calls.filter(
    (c) => c[0] === "router.stats_pin_failed",
  );
  expect(logged).toHaveLength(1);
  expect(JSON.stringify(logged)).not.toContain("costo");
  expect(sent()).toHaveLength(1);
  spy.mockRestore();
});

test("80 % rings once per session; a new session rings again", async () => {
  h = await start();
  await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  const warns = () => sent().filter((c) => body(c as never).startsWith("⚠️"));
  stats(hook, 1, { contextPct: 79 });
  await waitFor(() => pins().length === 1);
  expect(warns()).toHaveLength(0);
  stats(hook, 1, { contextPct: 80 });
  await waitFor(() => warns().length === 1);
  expect(warns()[0]).not.toHaveProperty("disable_notification", true);
  stats(hook, 1, { contextPct: 95 });
  await Bun.sleep(150);
  expect(warns()).toHaveLength(1);
  hook.send({ type: "bye" });
  const c2 = await h.join(2, h.project("b"));
  const hook2 = await h.connect(2, "/x", false);
  stats(hook2, 2, { contextPct: 90 });
  await waitFor(() => warns().length === 2);
  expect(c2.threadId).toBeGreaterThan(0);
});

test("an unknown pid is dropped", async () => {
  h = await start();
  await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  stats(hook, 9);
  await Bun.sleep(80);
  expect(sent()).toHaveLength(0);
  expect(pins()).toHaveLength(0);
});

test("two sessions: each message is posted, pinned and edited only in its own topic", async () => {
  h = await start();
  const a = await h.join(1, h.project("a"));
  const b = await h.join(2, h.project("b"));
  const hook = await h.connect(9, "/x", false);
  stats(hook, 1, { costUsd: 1 });
  stats(hook, 2, { costUsd: 2 });
  await waitFor(() => pins().length === 2);
  const post = (t: number) =>
    sent().find(
      (c) => (c as { message_thread_id: number }).message_thread_id === t,
    );
  expect(body(post(a.threadId) as never)).toContain("$1.00");
  expect(body(post(b.threadId) as never)).toContain("$2.00");
  const rec = stored();
  const idA = rec.find((t) => t.threadId === a.threadId)?.statsMessageId;
  const idB = rec.find((t) => t.threadId === b.threadId)?.statsMessageId;
  expect(idA).toBeDefined();
  expect(idB).toBeDefined();
  expect(idA).not.toBe(idB);
  expect(
    pins()
      .map((c) => (c as { message_id: number }).message_id)
      .sort(),
  ).toEqual([idA, idB].sort() as number[]);
  stats(hook, 2, { costUsd: 3 });
  await waitFor(() => edits().length === 1);
  expect(edits()[0]).toMatchObject({ message_id: idB });
  expect(sent()).toHaveLength(2);
});

test("topic recreated: the old id is forgotten, post + pin in the new topic", async () => {
  h = await start();
  const { threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(1, "/x", false);
  stats(hook, 1);
  await waitFor(() => pins().length === 1);
  h.tg.topics.delete(threadId); // Telegram deletes the topic's messages too
  h.tg.failNext("editMessageText", {
    error_code: 400,
    description: "Bad Request: message to edit not found",
  });
  stats(hook, 1, { costUsd: 6 });
  await waitFor(() => pins().length === 2);
  expect(edits()).toHaveLength(1); // only the refused one
  const last = sent().at(-1) as { message_thread_id: number };
  expect(last.message_thread_id).not.toBe(threadId);
  const rec = stored();
  expect(rec.some((t) => t.threadId === threadId)).toBe(false);
  expect(
    rec.find((t) => t.threadId === last.message_thread_id)?.statsMessageId,
  ).toBe((pins()[1] as { message_id: number }).message_id);
});

test("formatting: half-up percent, k/M thresholds, half-up cost", () => {
  const f = (o: Record<string, unknown>) =>
    renderStats({
      type: "stats",
      v: 1,
      claudePid: 1,
      costUsd: 1,
      tokens: 0,
      contextPct: 0,
      windowSize: null,
      ...o,
    } as never);
  const pct = (x: number) =>
    f({ contextPct: x }).match(/ · (\S+) contesto$/)?.[1];
  const tok = (t: number) =>
    f({ tokens: t }).match(/\$1\.00 · (\S+) token/)?.[1];
  expect(pct(38.5)).toBe("39%");
  expect(pct(36.5)).toBe("37%");
  expect(pct(0)).toBe("0%");
  expect(tok(0)).toBe("0");
  expect(tok(999)).toBe("999");
  expect(tok(1000)).toBe("1.0k");
  expect(tok(999_949)).toBe("999.9k");
  expect(tok(999_950)).toBe("1.0M");
  expect(tok(4_100_000)).toBe("4.1M");
  expect(f({ costUsd: 0.005 })).toContain("$0.01");
  expect(f({ costUsd: 2.149 })).toContain("$2.15");
});

// Unit level: fake api and no clock tricks, a window of 120 ms.
const WIN = 120;
function unit(
  over: {
    editError?: () => unknown;
    records?: boolean;
    maxDeferMs?: number;
  } = {},
) {
  const q = { busy: false };
  const calls: { m: string; a: unknown[] }[] = [];
  let next = 10;
  const api = {
    sendMessage: async (...a: unknown[]) => {
      calls.push({ m: "send", a });
      return { message_id: next++ };
    },
    editMessageText: async (...a: unknown[]) => {
      calls.push({ m: "edit", a });
      const e = over.editError?.();
      if (e) throw e;
      return true;
    },
    pinChatMessage: async (...a: unknown[]) => {
      calls.push({ m: "pin", a });
      return true;
    },
  };
  const state = emptyState();
  if (over.records !== false)
    state.topics.push({
      root: "/p",
      base: "p",
      n: 1,
      name: "p",
      threadId: 7,
      open: true,
      claudePid: 1,
    });
  const s = { claudePid: 1, threadId: 7 } as Session;
  const st = createStats(
    {
      api: api as never,
      queue: {
        push: (f: () => unknown) => f(),
        get size() {
          return q.busy ? 1 : 0;
        },
      } as never,
      groupChatId: -1,
      outbox: testOutbox(api, { groupChatId: -1 }),
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      state,
      save: () => {},
      sendInTopic: (x, f) => f(x.threadId as number),
      editMs: WIN,
      maxDeferMs: over.maxDeferMs,
    },
  );
  const msg = (costUsd: number, contextPct: number | null = 10) =>
    ({
      type: "stats",
      v: 1,
      claudePid: 1,
      costUsd,
      tokens: 1,
      contextPct,
      windowSize: null,
    }) as never;
  const n = (m: string) => calls.filter((c) => c.m === m).length;
  return { st, s, msg, calls, n, q };
}

test("edits carry parse_mode HTML and the message id", async () => {
  const u = unit();
  u.st.handle(u.s, u.msg(1));
  await Bun.sleep(10);
  u.st.handle(u.s, u.msg(2));
  await Bun.sleep(WIN + 60);
  const edit = u.calls.find((c) => c.m === "edit");
  expect(edit?.a[1]).toBe(10);
  expect(edit?.a[3]).toMatchObject({ parse_mode: "HTML" });
  u.st.stop();
});

test("throttle: first update at once, a burst gives one trailing edit with the latest values, none before the window", async () => {
  const u = unit();
  u.st.handle(u.s, u.msg(1));
  await Bun.sleep(10);
  expect(u.n("send")).toBe(1); // not throttled
  for (const c of [2, 3, 4]) u.st.handle(u.s, u.msg(c));
  await Bun.sleep(WIN / 2);
  expect(u.n("edit")).toBe(0);
  await Bun.sleep(WIN);
  expect(u.n("edit")).toBe(1);
  expect(String(u.calls.find((c) => c.m === "edit")?.a[2])).toContain("$4.00");
  await Bun.sleep(WIN * 2);
  expect(u.n("edit")).toBe(1);
  u.st.stop();
});

test("a busy queue defers the edit (latest values win) until it drains", async () => {
  const u = unit();
  u.st.handle(u.s, u.msg(1));
  await Bun.sleep(10);
  u.q.busy = true;
  u.st.handle(u.s, u.msg(2));
  u.st.handle(u.s, u.msg(3));
  await Bun.sleep(WIN * 3);
  expect(u.n("edit")).toBe(0);
  u.q.busy = false;
  await waitFor(() => u.n("edit") === 1);
  expect(String(u.calls.find((c) => c.m === "edit")?.a[2])).toContain("$3.00");
  u.st.stop();
});

test("the deferral is bounded: a queue that never drains still gets the edit", async () => {
  const u = unit({ maxDeferMs: WIN * 2 });
  u.st.handle(u.s, u.msg(1));
  await Bun.sleep(10);
  u.q.busy = true;
  u.st.handle(u.s, u.msg(2));
  await Bun.sleep(WIN / 2);
  expect(u.n("edit")).toBe(0);
  await waitFor(() => u.n("edit") === 1);
  u.st.stop();
});

test("drop flushes the pending last update at once and leaves no timer", async () => {
  const u = unit();
  u.st.handle(u.s, u.msg(1));
  await Bun.sleep(10);
  u.st.handle(u.s, u.msg(5));
  expect(u.n("edit")).toBe(0);
  u.st.drop(u.s);
  await Bun.sleep(10);
  expect(u.n("edit")).toBe(1);
  expect(String(u.calls.find((c) => c.m === "edit")?.a[2])).toContain("$5.00");
  await Bun.sleep(WIN + 40);
  expect(u.n("edit")).toBe(1);
  // stop() (router shutdown) discards instead
  u.st.handle(u.s, u.msg(6)); // a new entry: first update, written at once
  await Bun.sleep(10);
  expect(u.n("edit")).toBe(2);
  u.st.handle(u.s, u.msg(7));
  u.st.stop();
  await Bun.sleep(WIN + 40);
  expect(u.n("edit")).toBe(2);
});

test("an edit error that is not 'gone' does not repost and is logged; 'not modified' is not an error", async () => {
  let err: unknown;
  const u = unit({ editError: () => err });
  const spy = spyOn(logMod, "log");
  const tg = (code: number, d: string) =>
    new GrammyError(
      "x",
      { ok: false, error_code: code, description: d },
      "editMessageText",
      {},
    );
  u.st.handle(u.s, u.msg(1));
  await Bun.sleep(10);
  for (const e of [
    tg(429, "Too Many Requests"),
    tg(500, "Internal"),
    new Error("network"),
  ]) {
    err = e;
    u.st.handle(u.s, u.msg(Math.random() + 2));
    await Bun.sleep(WIN + 40);
  }
  expect(u.n("send")).toBe(1);
  expect(u.n("pin")).toBe(1);
  expect(
    spy.mock.calls.filter((c) => c[0] === "router.stats_error"),
  ).toHaveLength(3);
  spy.mockClear();
  err = tg(400, "Bad Request: message is not modified");
  u.st.handle(u.s, u.msg(9));
  await Bun.sleep(WIN + 40);
  expect(u.n("send")).toBe(1);
  expect(
    spy.mock.calls.filter((c) => c[0] === "router.stats_error"),
  ).toHaveLength(0);
  spy.mockRestore();
  u.st.stop();
});

test("a thread without a topic record keeps the id in memory: later changes edit, never repost", async () => {
  const u = unit({ records: false });
  u.st.handle(u.s, u.msg(1));
  await Bun.sleep(10);
  u.st.handle(u.s, u.msg(2));
  await Bun.sleep(WIN + 40);
  u.st.handle(u.s, u.msg(3));
  await Bun.sleep(WIN + 40);
  expect([u.n("send"), u.n("pin"), u.n("edit")]).toEqual([1, 1, 2]);
  u.st.stop();
});

test("the warning uses the rounded percent: 79.6 warns, 79.4 does not", async () => {
  const u = unit();
  u.st.handle(u.s, u.msg(1, 79.4));
  await Bun.sleep(10);
  expect(u.n("send")).toBe(1);
  u.st.handle(u.s, u.msg(1, 79.6));
  await Bun.sleep(10);
  expect(u.n("send")).toBe(2);
  u.st.stop();
});

test("stats for a session without a topic are dropped", async () => {
  h = await start();
  const spy = spyOn(logMod, "log");
  h.tg.failNext("createForumTopic", {
    error_code: 400,
    description: "Bad Request: nope",
  });
  const c = await h.connect(1, h.project("a"));
  void c;
  await Bun.sleep(50);
  stats(await h.connect(9, "/x", false), 1);
  await Bun.sleep(80);
  expect(sent()).toHaveLength(0);
  expect(spy.mock.calls.some((c) => c[0] === "router.stats_drop")).toBe(true);
  spy.mockRestore();
});

test("model is optional: old stats load, a new one is kept and dropped with the session", () => {
  const u = unit();
  u.st.handle(u.s, u.msg(1));
  expect(u.st.model(u.s)).toBeUndefined();
  u.st.handle(u.s, {
    ...(u.msg(2) as object),
    model: "claude-sonnet-4-5",
  } as never);
  u.st.handle(u.s, u.msg(3)); // an old hook's line keeps the last known model
  expect(u.st.model(u.s)).toBe("claude-sonnet-4-5");
  u.st.drop(u.s);
  expect(u.st.model(u.s)).toBeUndefined();
  u.st.stop();
});

test("a strict-UUID session id from the status line is kept on the session; anything else is ignored", () => {
  const u = unit();
  const sid = "0b1e5c2a-1234-4abc-8def-0123456789ab";
  u.st.handle(u.s, { ...(u.msg(1) as object), sessionId: sid } as never);
  expect(u.s.statusSessionId).toBe(sid);
  u.st.handle(u.s, { ...(u.msg(1) as object), sessionId: "../x" } as never);
  u.st.handle(u.s, u.msg(1));
  expect(u.s.statusSessionId).toBe(sid);
  u.st.stop();
});
