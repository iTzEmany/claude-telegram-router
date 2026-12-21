// Open native forms survive a router restart (outbox spec 7): forms.json, rebind on hello, never two deliveries.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { GROUP, type Harness, USER } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { createDigest } from "./digest.ts";
import { createForms } from "./forms.ts";
import type { Session } from "./registry.ts";

afterEach(stopOutboxes);

const SECRET_Q = "segretodomanda";
const SECRET_O = "segretoopzione";
const DAY = 24 * 3_600_000;
let logs: string[];
beforeEach(() => {
  logs = [];
  spyOn(process.stderr, "write").mockImplementation(((c: string) => {
    logs.push(String(c));
    return true;
  }) as never);
});
afterEach(() => {
  expect(logs.join("")).not.toContain(SECRET_Q);
  expect(logs.join("")).not.toContain(SECRET_O);
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

let qn = 0; // callback query ids are unique across boots, as Telegram's are
// One router "boot": a createForms on `file` with fake api, clock and liveness; `stop()` ends it.
function boot(
  file: string,
  o: { t?: { now: number }; alive?: (pid: number) => boolean } = {},
) {
  const t = o.t ?? { now: 1_000 };
  let mid = 100;
  const sends: unknown[][] = [];
  const answers: (string | undefined)[] = [];
  const owned: number[] = []; // message ids handed to a chat (an answer's delivery records its message first)
  const api = {
    sendMessage: async (...a: unknown[]) => {
      sends.push(a);
      return { message_id: ++mid };
    },
    editMessageText: async () => {},
    editMessageReplyMarkup: async () => {},
    deleteMessage: async () => true,
    answerCallbackQuery: async (_: string, o?: { text?: string }) =>
      void answers.push(o?.text),
  };
  const live = new Set<Session>();
  const f = createForms(
    {
      api: api as never,
      queue: {
        push: (fn: () => unknown) => Promise.resolve().then(fn),
        size: 0,
      } as never,
      groupChatId: GROUP,
      outbox: testOutbox(api as never, { groupChatId: GROUP }),
      ownership: {
        addMessage: (_s: unknown, m: number) => void owned.push(m),
      } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      isLive: (s) => live.has(s),
      touch() {},
      sendInTopic: (_s, send) => send(5),
      now: () => t.now,
      file,
      isAlive: o.alive ?? (() => true),
    },
  );
  // A chat says hello: a fresh session object, as the registry makes after a restart.
  const hello = (pid = 7, sessionId?: string) => {
    const delivered: { content: string; meta: Record<string, string> }[] = [];
    const s = {
      claudePid: pid,
      sessionId,
      threadId: 5,
      conn: { send: (m: never) => delivered.push(m) },
    } as unknown as Session;
    live.add(s);
    f.rebind(s);
    return { s, delivered };
  };
  // `qid`: the callback query id (each Telegram tap has its own; a re-delivered update repeats it)
  const tapAs = (qid: string, id: string, m: number, ...rest: string[]) =>
    f.onCallback(
      { id: qid, from: { id: USER, username: "u" } } as never,
      GROUP,
      m,
      ["f", id, ...rest],
    );
  const tap = (id: string, m: number, ...rest: string[]) =>
    tapAs(`q${++qn}`, id, m, ...rest);
  return {
    f,
    sends,
    answers,
    owned,
    hello,
    tap,
    tapAs,
    t,
    stop: () => f.stop(),
  };
}

const questions = [
  { question: SECRET_Q, options: [SECRET_O, "y"] },
  { question: "b", options: ["x", "y"], multiSelect: true },
];
// Boot 1: a chat opens a two-question form; returns its id and message id.
async function openForm(file: string, t = { now: 1_000 }, sid?: string) {
  const b = boot(file, { t });
  const { s, delivered } = b.hello(7, sid);
  b.f.openNative(
    s,
    "tu1",
    questions.map((q) => ({
      question: q.question,
      header: "",
      multiSelect: q.multiSelect ?? false,
      options: q.options.map((label) => ({ label })),
    })),
  );
  await flush();
  const [, , opts] = b.sends[0] as [
    unknown,
    unknown,
    { reply_markup: { inline_keyboard: { callback_data: string }[][] } },
  ];
  const kb = opts.reply_markup.inline_keyboard;
  const id = (kb[0]?.[0]?.callback_data ?? "").split(":")[1] as string;
  return { b, id, mid: 101, mids: [101, 102], delivered };
}

test("forms.json is written 0600 and holds the open form", async () => {
  const file = join(tmpDir("tgf-"), "forms.json");
  const { b, id } = await openForm(file);
  b.stop();
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const data = JSON.parse(readFileSync(file, "utf8"));
  expect(data.pending).toEqual([]); // the pre-Phase-36 reader requires the key (rollback)
  expect(data.forms).toHaveLength(1);
  expect(data.forms[0]).toMatchObject({ id, pid: 7 });
  expect(data.forms[0].qs.map((q: { mid: number }) => q.mid)).toEqual([
    101, 102,
  ]); // one message per question
});

test("corrupt forms.json: start ok, one log event, a new form works", async () => {
  const file = join(tmpDir("tgf-"), "forms.json");
  writeFileSync(file, `{"v":1,"forms":[{"id":"${SECRET_Q}`);
  const { b } = await openForm(file);
  expect(logs.filter((l) => l.includes("forms_corrupt"))).toHaveLength(1);
  expect(JSON.parse(readFileSync(file, "utf8")).forms).toHaveLength(1);
  b.stop();
});

test("dead pid at load: dropped with one log event, its tap is inactive", async () => {
  const file = join(tmpDir("tgf-"), "forms.json");
  const { b, id, mids } = await openForm(file);
  b.stop();
  const b2 = boot(file, { alive: () => false });
  expect(logs.filter((l) => l.includes("forms_dropped"))).toHaveLength(1);
  const { delivered } = b2.hello();
  await b2.tap(id, mids[0] as number, "0", "0");
  await flush();
  expect(delivered).toHaveLength(0);
  expect(JSON.parse(readFileSync(file, "utf8")).forms).toHaveLength(0);
  b2.stop();
});

test("not rebound within 24 h: dropped", async () => {
  const file = join(tmpDir("tgf-"), "forms.json");
  const { b, id, mid, mids } = await openForm(file);
  b.stop();
  const t = { now: 1_000 };
  const b2 = boot(file, { t });
  await b2.tap(id, mids[0] as number, "0", "0");
  await b2.tap(id, mids[1] as number, "1", "0");
  await b2.tap(id, mid, "c");
  t.now += DAY + 1;
  const { delivered } = b2.hello();
  await flush();
  expect(delivered).toHaveLength(0);
  expect(logs.filter((l) => l.includes("forms_dropped"))).toHaveLength(1);
  b2.stop();
});

// The hook on the real hello path: router restart, the chat reconnects, the tap answers.
let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});
test("an unbound form is dropped by the periodic sweep after 24 h, without a hello or a tap", async () => {
  const file = join(tmpDir("tgf-"), "forms.json");
  const { b } = await openForm(file);
  b.stop();
  let sweep: (() => void) | undefined;
  const spy = spyOn(globalThis, "setInterval").mockImplementation(((
    fn: () => void,
  ) => {
    sweep = fn;
    return { unref() {} } as never;
  }) as never);
  const t = { now: 1_000 };
  const b2 = boot(file, { t });
  spy.mockRestore();
  t.now += DAY + 1;
  sweep?.();
  expect(logs.filter((l) => l.includes("forms_dropped"))).toHaveLength(1);
  expect(JSON.parse(readFileSync(file, "utf8")).forms).toHaveLength(0);
  b2.stop();
});
