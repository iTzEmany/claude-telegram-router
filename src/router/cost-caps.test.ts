import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { GrammyError } from "grammy";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { tmpDir } from "../test/setup.ts";
import { createCostCaps } from "./cost-caps.ts";
import { createCosts } from "./costs.ts";
import { createDigest } from "./digest.ts";
import type { Session } from "./registry.ts";

afterEach(stopOutboxes);

const s = (pid: number, threadId: number | null = pid + 100) =>
  ({ claudePid: pid, threadId }) as unknown as Session;
type Kb = { text: string; callback_data: string }[][];

function setup(
  caps: { chatUsd?: number; dayUsd?: number },
  working = [s(1)],
  o: { path?: string; names?: string[] } = {},
) {
  const sent: {
    thread?: number;
    text: string;
    silent: boolean;
    mode?: unknown;
    kb: string[];
  }[] = [];
  const state = { fail: false };
  const api = {
    sendMessage: async (
      _c: number,
      text: string,
      x: Record<string, unknown>,
    ) => {
      // a 400: dropped by the outbox (a network error would be retried there, not by the next delta)
      if (state.fail)
        throw new GrammyError(
          "call failed",
          { ok: false, error_code: 400, description: "Bad Request: boom" },
          "sendMessage",
          {},
        );
      sent.push({
        thread: x.message_thread_id as number | undefined,
        text,
        silent: x.disable_notification as boolean,
        mode: x.parse_mode,
        kb: (
          (x.reply_markup as { inline_keyboard?: Kb } | undefined)
            ?.inline_keyboard ?? []
        )
          .flat()
          .map((b) => `${b.text}|${b.callback_data}`),
      });
      return { message_id: 1 };
    },
  };
  const costs = createCosts({
    bootMs: 0,
    path: o.path ?? join(tmpDir("caps-"), "costs.json"),
  });
  const c = createCostCaps(
    {
      api: api as never,
      queue: { push: (f: () => Promise<unknown>) => f() } as never,
      groupChatId: -1,
      outbox: testOutbox(api, { groupChatId: -1 }),
    },
    {
      costs,
      caps,
      events: eventsOf(createDigest({ groupChatId: 1 })),
      working: () =>
        working.map((x, i) => ({
          s: x,
          name: o.names?.[i] ?? `chat${x.claudePid}`,
        })),
    },
  );
  const feed = (sess: Session, total: number, day = total, delta = 1) =>
    c.onDelta(sess, { chatTotal: total, dayTotal: day, delta });
  return { c, costs, sent, state, feed };
}
const tick = () => Bun.sleep(5);

test("chat cap: 80 % silent once, then 100 % rings once with a stop button; no repeat", async () => {
  const t = setup({ chatUsd: 10 });
  const a = s(1);
  for (const v of [5, 8, 9, 10, 12]) t.feed(a, v);
  await tick();
  expect(t.sent).toHaveLength(2);
  expect(t.sent[0]).toMatchObject({ thread: 101, silent: true, kb: [] });
  expect(t.sent[1]).toMatchObject({
    thread: 101,
    silent: false,
    kb: ["⏹ Ferma|cs:1"],
  });
  expect(t.sent[1]?.text).toStartWith("🛑 <b>Limite di spesa della chat</b>");
  expect(t.sent.map((x) => x.mode)).toEqual(["HTML", "HTML"]);
  expect(t.sent[1]?.text).toContain(
    "<code>$10.00</code> su <code>$10.00</code>",
  );
  expect(t.c.session("1")).toBe(a);
  expect(t.c.session("1")).toBeUndefined();
});

test("chat cap: a chat without a topic sends nothing; the 80 % crossed before its topic is announced once it has one", async () => {
  const t = setup({ chatUsd: 10 });
  const a = s(1, null);
  t.feed(a, 8);
  t.feed(a, 9);
  await tick();
  expect(t.sent).toHaveLength(0);
  const b = { ...a, threadId: 5 } as Session; // gets its topic
  t.feed(b, 9.5);
  await tick();
  expect(t.sent).toHaveLength(1); // the 80 % crossed without a topic, announced now
  t.feed(b, 10);
  await tick();
  expect(t.sent).toHaveLength(2);
});

test("a cs: nonce is single use: the tap deletes it", async () => {
  const t = setup({ chatUsd: 10 });
  const a = s(1);
  t.feed(a, 10);
  await tick();
  expect(t.c.session("1")).toBe(a);
  expect(t.c.session("1")).toBeUndefined();
});

test("chat cap: a jump past 100 % sends only the cap; drop frees the chat and its buttons", async () => {
  const t = setup({ chatUsd: 10 });
  const a = s(1);
  t.feed(a, 11, 11, 11);
  t.feed(a, 12);
  await tick();
  expect(t.sent).toHaveLength(1);
  t.c.drop(a);
  expect(t.c.session("1")).toBeUndefined();
  t.feed(a, 8, 8, 1); // after drop: a fresh chat, 7 -> 8 crosses 80 %
  await tick();
  expect(t.sent).toHaveLength(2);
});

test("chat cap: float noise at the threshold still counts (0.1+0.2 style sums)", async () => {
  const t = setup({ chatUsd: 0.3 });
  t.feed(s(1), 0.1 + 0.2, 0, 0.1);
  await tick();
  expect(t.sent).toHaveLength(1);
  expect(t.sent[0]?.silent).toBe(false);
});

test("chat cap: a chat already past the thresholds before this delta (router restart) is not announced", async () => {
  const t = setup({ chatUsd: 10 });
  t.feed(s(1), 9, 9, 0.5); // 8.5 before: past 80 %
  t.feed(s(2), 15, 15, 1); // 14 before: past 100 %
  await tick();
  expect(t.sent).toEqual([]);
});

test("chat cap: no topic -> nothing sent; once it has one, the crossing is announced once", async () => {
  const t = setup({ chatUsd: 10 });
  const a = s(1, null);
  t.feed(a, 10);
  await tick();
  expect(t.sent).toEqual([]);
  (a as { threadId: number | null }).threadId = 5;
  t.feed(a, 10.5, 10.5, 0.5);
  t.feed(a, 12, 12, 1.5);
  await tick();
  expect(t.sent.map((x) => x.thread)).toEqual([5]);
});

test("a failed send frees the flag: the next delta retries (chat and day)", async () => {
  const t = setup({ chatUsd: 10, dayUsd: 10 });
  t.state.fail = true;
  t.feed(s(1), 10);
  await tick();
  expect(t.sent).toEqual([]);
  t.state.fail = false;
  t.feed(s(1), 10.5, 10.5);
  await tick();
  expect(t.sent.map((x) => x.thread)).toEqual([101, undefined]);
});

test("day cap: General, 80 % silent, 100 % rings with one stop per working chat, once per day", async () => {
  const t = setup({ dayUsd: 20 }, [s(1), s(2)]);
  for (const [who, v] of [
    [1, 16],
    [1, 17],
    [1, 20],
    [2, 25],
  ] as const)
    t.feed(s(who), 1, v);
  await tick();
  expect(t.sent).toHaveLength(2);
  expect(t.sent[0]).toMatchObject({ thread: undefined, silent: true, kb: [] });
  expect(t.sent[1]).toMatchObject({
    thread: undefined,
    silent: false,
    kb: ["⏹ Ferma chat1|cs:1", "⏹ Ferma chat2|cs:2"],
  });
  expect(t.sent.map((x) => x.mode)).toEqual(["HTML", "HTML"]);
});

test("day cap: a jump from below 80 % past 100 % sends one alert and sets both flags", async () => {
  const t = setup({ dayUsd: 20 });
  t.feed(s(1), 1, 5);
  t.feed(s(1), 1, 30);
  t.feed(s(1), 1, 17); // out of order: below 100 but the 80 % flag is already set
  t.feed(s(1), 1, 31);
  await tick();
  expect(t.sent).toHaveLength(1);
  expect(t.sent[0]?.silent).toBe(false);
});

test("day cap: another configured cap is not flagged; the same cap after a restart is", async () => {
  const path = join(tmpDir("caps-"), "costs.json");
  const a = setup({ dayUsd: 20 }, [], { path });
  a.feed(s(1), 1, 25);
  await tick();
  a.costs.stop();
  const same = setup({ dayUsd: 20 }, [], { path });
  same.feed(s(1), 1, 26);
  const other = setup({ dayUsd: 30 }, [], { path });
  other.feed(s(1), 1, 31);
  await tick();
  expect(a.sent).toHaveLength(1);
  expect(same.sent).toEqual([]);
  expect(other.sent).toHaveLength(1);
});

test("day-cap stop labels cut by code points; nonces are bounded", async () => {
  const name = "👨‍👩‍👧".repeat(30);
  const t = setup({ dayUsd: 1 }, [s(1)], { names: [name] });
  t.feed(s(1), 1, 2);
  await tick();
  const label = t.sent[0]?.kb[0]?.split("|")[0] ?? "";
  expect([...label.replace("⏹ Ferma ", "")]).toHaveLength(24);
  expect(label).not.toContain("�");
  const b = setup({ chatUsd: 1 });
  for (let i = 1; i <= 250; i++) b.feed(s(i), 2, 2, 2);
  await tick();
  expect(b.c.session("1")).toBeUndefined();
  expect(b.c.session("250")).toBeDefined();
});

test("no caps set: nothing is sent", async () => {
  const t = setup({});
  t.feed(s(1), 1000);
  await tick();
  expect(t.sent).toEqual([]);
});
