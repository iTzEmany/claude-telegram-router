// Phase 30 safety net (the move-cost rows below were rewritten to the Phase 31 contract): forms.json format v1 (fixtures/forms-v1.json, produced by today's persist) and the
// Telegram cost of a form move, characterized on today's code. Baselines asserted below (quoted in the PR):
//   calls per move (bump = 1 sendMessage + 1 deleteMessage, no edit): 2 open questions = 2, 6 = 2, 10 = 2
//   rings per post: the first post of a form rings once; a move rings 0 (silent) unless questions were merged in
//   «Altro» (pending free-text answer) is memory-only: not in forms.json; covered in memory below.
import { afterEach, expect, jest, test } from "bun:test";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox, tgReject } from "../test/outbox-kit.ts";
import { GROUP, USER } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { createDigest } from "./digest.ts";
import { createForms } from "./forms.ts";
import type { Session } from "./registry.ts";

afterEach(stopOutboxes);

const FIXTURE = join(import.meta.dir, "fixtures", "forms-v1.json");
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

let qn = 0;
function boot(
  file: string,
  t = { now: 1_000 },
  o: {
    moveGapMs?: number;
    failSend?: (n: number) => boolean;
    gateSend?: (n: number) => Promise<void> | undefined; // holds the n-th send until it settles
    gateDelete?: () => Promise<void> | undefined;
    failDelete?: boolean;
    queueSize?: () => number;
    bumpMs?: number;
    defaultGap?: boolean; // keep the form's own 20 s gap
    base?: number;
  } = {},
) {
  let mid = o.base ?? 100;
  let sends = 0;
  const calls: {
    method: string;
    opts?: Record<string, unknown>;
    mid?: number;
    args: unknown[];
  }[] = [];
  const rec =
    (method: string, ret: unknown = {}) =>
    async (...a: unknown[]) => {
      calls.push({ method, opts: a[2] as never, mid: a[1] as number, args: a });
      if (method === "deleteMessage") {
        await o.gateDelete?.();
        if (o.failDelete) throw tgReject();
      }
      return typeof ret === "function" ? ret() : ret;
    };
  const api = {
    sendMessage: async (...a: unknown[]) => {
      calls.push({ method: "sendMessage", opts: a[2] as never, args: a });
      const n = sends++;
      await o.gateSend?.(n);
      if (o.failSend?.(n)) throw tgReject();
      return { message_id: ++mid };
    },
    editMessageText: rec("editMessageText"),
    editMessageReplyMarkup: rec("editMessageReplyMarkup"),
    deleteMessage: rec("deleteMessage", true),
    answerCallbackQuery: rec("answerCallbackQuery"),
  };
  const live = new Set<Session>();
  const f = createForms(
    {
      api: api as never,
      queue: {
        push: (fn: () => unknown) => Promise.resolve().then(fn),
        get size() {
          return o.queueSize?.() ?? 0;
        },
      } as never,
      groupChatId: GROUP,
      outbox: testOutbox(api as never, { groupChatId: GROUP }),
      ownership: { addMessage() {} } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      isLive: (s) => live.has(s),
      touch() {},
      sendInTopic: (_s, send) => send(5),
      now: () => t.now,
      file,
      isAlive: () => true,
      bumpMs: o.bumpMs ?? 0,
      moveGapMs: o.defaultGap ? undefined : (o.moveGapMs ?? 0),
    },
  );
  const hello = (pid = 7) => {
    const delivered: string[] = [];
    const s = {
      claudePid: pid,
      threadId: 5,
      conn: { send: (m: { content: string }) => delivered.push(m.content) },
    } as unknown as Session;
    live.add(s);
    f.rebind(s);
    return { s, delivered };
  };
  const tap = (id: string, m: number, ...rest: string[]) =>
    f.onCallback(
      { id: `t${++qn}`, from: { id: USER, username: "u" } } as never,
      GROUP,
      m,
      ["f", id, ...rest],
    );
  return { f, calls, hello, tap, t };
}

const _fixtureCopy = () => {
  const file = join(tmpDir("tgf1-"), "forms.json");
  copyFileSync(FIXTURE, file);
  return file;
};
const saved = JSON.parse(readFileSync(FIXTURE, "utf8"));
const _id: string = saved.forms[0].id;
const _mid: number = saved.forms[0].mid;

test("fixture: v1 file with a single, a multi with ticks, an answered and a free-text question", () => {
  expect(saved.v).toBe(1);
  expect(saved.forms).toHaveLength(1);
  const qs = saved.forms[0].qs;
  expect(qs[0]).toMatchObject({ chosen: [] }); // single-select, open
  expect(qs[1].def.multiSelect).toBe(true);
  expect(qs[1].chosen).toEqual([0, 2]); // ticks
  expect(qs[2].answer).toBe("b"); // already answered
  expect(qs[3].answer).toMatch(/^: /); // free text
});

// Cost of a form move (Phase 31, D-283): one message per question, a move = 1 send + 1 delete per open question
// (sends first), and of the messages of one post only the last may ring. Fake clock and timers.
for (const n of [2, 6, 10]) {
  test(`one move of a form with ${n} open questions = 2 x ${n} Telegram calls, sends before deletes, one ring per post`, async () => {
    jest.useFakeTimers();
    try {
      const b = boot(join(tmpDir("tgf1-"), "forms.json"));
      const { s } = b.hello();
      b.f.openNative(
        s,
        "tu1",
        Array.from({ length: n }, (_, i) => ({
          question: `q${i}`,
          header: "",
          multiSelect: false,
          options: [{ label: "x" }, { label: "y" }],
        })),
      );
      await flush();
      expect(b.calls.map((c) => c.method)).toEqual(
        Array(n).fill("sendMessage"),
      );
      expect(b.calls.map((c) => c.opts?.disable_notification)).toEqual([
        ...Array(n - 1).fill(true),
        false,
      ]); // 1 ring for the post: the last
      b.calls.length = 0;
      b.t.now += 60_000;
      b.f.posted(5);
      jest.advanceTimersByTime(10);
      await flush();
      expect(b.calls.map((c) => c.method)).toEqual([
        ...Array(n).fill("sendMessage"),
        ...Array(n).fill("deleteMessage"),
      ]);
      expect(
        b.calls
          .filter((c) => c.method === "sendMessage")
          .every((c) => c.opts?.disable_notification === true),
      ).toBe(true); // 0 rings for the move
    } finally {
      jest.useRealTimers();
    }
  });
}
