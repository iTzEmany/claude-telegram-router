import { afterEach, expect, spyOn, test } from "bun:test";
import { eventsOf } from "../test/events-kit.ts";
import { openQuestion } from "../test/native-ask.ts";
import { stopOutboxes, testOutbox, tgReject } from "../test/outbox-kit.ts";
import {
  type Client,
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";
import { createDigest } from "./digest.ts";

afterEach(stopOutboxes);

let h: Harness;
let qn = 0;
const qid = () => `q${++qn}`; // each Telegram tap has its own callback query id
afterEach(() => h.stop());

const sent = () => h.tg.callsOf("sendMessage");
const edits = () => h.tg.callsOf("editMessageText");
const answers = () => h.tg.callsOf("answerCallbackQuery");
type Kb = { text: string; callback_data: string }[][];
const kb = (p: unknown): Kb =>
  (p as { reply_markup: { inline_keyboard: Kb } }).reply_markup.inline_keyboard;
// button `text` of question `qi` (0-based): its own message; a letter matches «a) uno» and «☑ a) uno» too
const ALIAS: Record<string, string> = { "✏️": "✏️ Altro", "✖": "✖ Ritira" };
const cb = (p: unknown, qi: number, text: string) =>
  kb((p as unknown[])[qi])
    .flat()
    .find((b) => {
      const t = ALIAS[text] ?? text;
      return (
        b.text === t ||
        b.text.startsWith(`${t}) `) ||
        b.text.startsWith(`☑ ${t}) `) ||
        b.text.startsWith(`☐ ${t}) `)
      );
    })?.callback_data as string;
const _conferma = (p: unknown, qi = 0) =>
  kb((p as unknown[])[qi])
    .flat()
    .find((b) => b.text === "✅ Conferma")?.callback_data as string;
const tap = (m: number, data: string, fromId = USER, chatId = GROUP) =>
  h.tg.callback({ chatId, fromId, messageId: m, data });
const inbounds = (c: Client) => c.msgs.filter((m) => m.type === "inbound");
const Q = (n: number, multi = false) => ({
  question: `Domanda ${n}`,
  header: "H",
  options: ["uno", "due", "tre"],
  multiSelect: multi,
});
const _n = 0;
// Fake message ids: one counter over sends and edits, in call order; the id of every sendMessage so far.
const sentIds = () => {
  let id = 0;
  const out: number[] = [];
  for (const x of h.tg.calls) {
    if (["sendMessage", "sendDocument", "editMessageText"].includes(x.method))
      id++;
    if (x.method === "sendMessage") out.push(id);
  }
  return out;
};
// One message per question: `p` their payloads, `m` their message ids (index = question).
async function ask(c: Client, questions: unknown[]) {
  const before = sent().length;
  openQuestion(c, questions as never);
  await waitFor(() => sent().length >= before + questions.length);
  return {
    r: { ok: true, text: "" },
    p: sent().slice(before, before + questions.length) as never,
    m: sentIds().slice(before, before + questions.length),
  };
}
const quiet = (ms = 80) => Bun.sleep(ms);
const txt = (p: unknown) => String((p as { text: string }).text);
const rowsOf = (p: unknown) => kb(p).map((r) => r.map((b) => b.text).join(" "));

test("option text goes inside the button when every option is at most 30 characters, letters otherwise", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const { p } = await ask(c, [
    { question: "t", options: ["a".repeat(30), "b"] },
    { question: "t", options: ["a".repeat(30), "b".repeat(31)] },
  ]);
  expect(rowsOf(p[0])[0]).toBe(`a) ${"a".repeat(30)}`);
  expect(txt(p[0])).not.toContain("a)");
  expect(rowsOf(p[1])).toEqual(["a b", "✏️ Altro ✖ Ritira", "✖ Ritira tutto"]);
  expect(txt(p[1])).toContain(`b) ${"b".repeat(31)}`);
});

test("a number-cell tap from an old message: «scegli una lettera», nothing else", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const { p, m } = await ask(c, [Q(1)]);
  tap(m[0] as number, cb(p, 0, "a").replace(/:0$/, ":n"));
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("scegli una lettera");
  await quiet();
  expect(edits()).toHaveLength(0);
  expect(inbounds(c)).toHaveLength(0);
});

test("a tap counts only on the message of its own question", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const { p, m } = await ask(c, [Q(1), Q(2)]);
  tap(m[1] as number, cb(p, 0, "a")); // question 1's button on question 2's message
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("chat non attiva");
  tap(m[0] as number, cb(p, 0, "a"));
  await waitFor(() => edits().length === 1);
  expect(edits()[0]).toMatchObject({ message_id: m[0] });
  expect(inbounds(c)).toHaveLength(0);
});

test("session ended: tap «chat non attiva», keyboard cleared", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const { p, m } = await ask(c, [Q(1)]);
  c.send({ type: "bye" });
  await quiet();
  tap(m[0] as number, cb(p, 0, "a"));
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("chat non attiva");
  await waitFor(() => h.tg.callsOf("editMessageReplyMarkup").length === 1);
});

test("stranger, other chat, wrong message id and a form id from another boot get nothing through", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const { p, m } = await ask(c, [Q(1)]);
  const a = cb(p, 0, "a");
  tap(m[0] as number, a, 999);
  tap(m[0] as number, a, USER, -5);
  await waitFor(() => answers().length === 2);
  expect(answers().every((x) => x.text === undefined)).toBe(true);
  tap((m[0] as number) + 50, a);
  tap(m[0] as number, a.replace(/^f:[^:]{4}/, "f:zzzz"));
  await waitFor(() => answers().length === 4);
  expect(
    answers()
      .slice(2)
      .map((x) => x.text),
  ).toEqual(["chat non attiva", "chat non attiva"]);
  expect(inbounds(c)).toHaveLength(0);
});

test("another chat's form cannot be answered through its own message", async () => {
  h = await startHarness();
  const a = await h.join(1, h.project("a"));
  const b = await h.join(2, h.project("b"));
  const fa = await ask(a.c, [Q(1)]);
  const fb = await ask(b.c, [Q(1)]);
  tap(fb.m[0] as number, cb(fa.p, 0, "a")); // a's button on b's message
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("chat non attiva");
  tap(fb.m[0] as number, `f:${cb(fa.p, 0, "a").split(":")[1]}:c`);
  await waitFor(() => answers().length === 2);
  expect(inbounds(a.c)).toHaveLength(0);
  expect(inbounds(b.c)).toHaveLength(0);
});

test("callback data stays within 64 bytes for 4 questions x 8 options; rows hold at most 8 buttons", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const q = (i: number) => ({
    question: `q${i}`,
    options: "abcdefgh".split(""),
    multiSelect: true,
  });
  const { p } = await ask(c, [q(1), q(2), q(3), q(4)]);
  for (const q of p as unknown[]) {
    for (const b of kb(q).flat())
      expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
    for (const r of kb(q)) expect(r.length).toBeLessThanOrEqual(8);
  }
});

const mirrorMsg = (pid: number, kind: "prompt" | "progress" | "final") => ({
  type: "mirror" as const,
  v: 1 as const,
  claudePid: pid,
  kind,
  text: "x",
  parts: kind === "prompt" ? [] : [{ html: "x", plain: "x" }],
});

test("forged option index equal to options.length is ignored", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const { p, m } = await ask(c, [Q(1)]);
  tap(m[0] as number, cb(p, 0, "a").replace(/:0$/, ":3"));
  await waitFor(() => answers().length === 1);
  await quiet();
  expect(inbounds(c)).toHaveLength(0);
  expect(edits()).toHaveLength(0);
});

test("Altro in topic A does not capture text from topic B", async () => {
  h = await startHarness();
  const a = await h.join(1, h.project("a"));
  const b = await h.join(2, h.project("b"));
  const { p, m } = await ask(a.c, [Q(1)]);
  tap(m[0] as number, cb(p, 0, "✏️"));
  await waitFor(() => sent().length === 2);
  h.tg.message({
    chatId: GROUP,
    fromId: USER,
    threadId: b.threadId,
    text: "per b",
  });
  await waitFor(() => inbounds(b.c).length === 1);
  expect(inbounds(a.c)).toHaveLength(0);
  expect(edits()).toHaveLength(0);
});

test("a typed command is not captured by Altro", async () => {
  h = await startHarness();
  const { c, threadId } = await h.join(1, h.project("a"));
  const { p, m } = await ask(c, [Q(1)]);
  tap(m[0] as number, cb(p, 0, "✏️"));
  await waitFor(() => sent().length === 2);
  h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "> ls" });
  await quiet(150);
  expect(edits()).toHaveLength(0);
});

test("a completed form is not edited again by a terminal prompt or a dropped session", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const { p, m } = await ask(c, [Q(1)]);
  tap(m[0] as number, cb(p, 0, "a"));
  await waitFor(() => edits().length === 1);
  const hook = await h.connect(9, "/x", false);
  hook.send(mirrorMsg(1, "prompt"));
  c.send({ type: "bye" });
  await quiet(150);
  expect(edits()).toHaveLength(1);
});

const _startFast = () =>
  startHarness({ router: { formBumpMs: 40, formMoveGapMs: 0 } });
test("two quick toggles: edits in push order, the last markup wins", async () => {
  h = await startHarness();
  const { c } = await h.join(1, h.project("a"));
  const { p, m } = await ask(c, [Q(1, true)]);
  tap(m[0] as number, cb(p, 0, "a"));
  tap(m[0] as number, cb(p, 0, "b"));
  await waitFor(() => edits().length === 2);
  expect(rowsOf(edits()[0]).slice(0, 2)).toEqual(["☑ a) uno", "☐ b) due"]);
  expect(rowsOf(edits()[1]).slice(0, 2)).toEqual(["☑ a) uno", "☑ b) due"]);
});

// Unit level: fake pieces to control sends, clock and liveness.
type Sess = import("./registry.ts").Session;
function unit(failAt = -1) {
  const calls: { m: string; a: unknown[] }[] = [];
  let sends = 0;
  const delivered: { content: string; meta: unknown }[] = [];
  const s = {
    claudePid: 1,
    threadId: 5,
    conn: { send: (m: never) => delivered.push(m) },
  } as unknown as Sess;
  let live = true;
  let t = 0;
  const api = {
    sendMessage: async (...a: unknown[]) => {
      calls.push({ m: "send", a });
      if (sends++ === failAt) throw tgReject();
      return { message_id: 100 + sends };
    },
    editMessageText: async (...a: unknown[]) =>
      void calls.push({ m: "edit", a }),
    editMessageReplyMarkup: async (...a: unknown[]) =>
      void calls.push({ m: "clear", a }),
    answerCallbackQuery: async (...a: unknown[]) =>
      void calls.push({ m: "answer", a }),
  };
  const { createForms } = require("./forms.ts") as typeof import("./forms.ts");
  const f = createForms(
    {
      api: api as never,
      queue: {
        push: (fn: () => unknown) => Promise.resolve().then(fn),
      } as never,
      groupChatId: GROUP,
      outbox: testOutbox(api as never, { groupChatId: GROUP }),
      ownership: { addMessage() {} } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      events: eventsOf(createDigest({ groupChatId: 1 })),
      isLive: () => live,
      touch() {},
      sendInTopic: (_s, send) => send(5),
      now: () => t,
    },
  );
  return {
    f,
    s,
    calls,
    delivered,
    setLive(v: boolean) {
      live = v;
    },
    advance(ms: number) {
      t += ms;
    },
  };
}
const _formId = (u: ReturnType<typeof unit>) => {
  const o = (u.calls[0] as { a: unknown[] }).a[2] as {
    reply_markup: { inline_keyboard: { callback_data: string }[][] };
  };
  return (o.reply_markup.inline_keyboard[0]?.[0]?.callback_data ?? "").split(
    ":",
  )[1] as string;
};
const _flush = () => Bun.sleep(20);
const _edited = (u: ReturnType<typeof unit>) =>
  u.calls.filter((c) => c.m === "edit").map((c) => c.a[2] as string);
const _qs2 = [
  { question: "a", options: ["x", "y"] },
  { question: "b", options: ["x", "y"] },
];

// the whole-form withdraw callback `f:id:w` («✖ Ritira tutto», or a v1 message)
const _ritira = (p: unknown) => `f:${cb(p, 0, "a").split(":")[1]}:w`;
const _say = (threadId: number, text: string) =>
  h.tg.message({ chatId: GROUP, fromId: USER, threadId, text });

// --- withdraw: unit level (fake clock, captured timers) ---
const _tapU = (
  u: ReturnType<typeof unit>,
  id: string,
  parts: string[],
  mid = 101,
  uid = 1,
) =>
  u.f.onCallback({ id: qid(), from: { id: uid } } as never, GROUP, mid, [
    "f",
    id,
    ...parts,
  ]);
const _answersU = (u: ReturnType<typeof unit>) =>
  u.calls
    .filter((c) => c.m === "answer")
    .map((c) => (c.a[1] as { text?: string } | undefined)?.text);
const _sendsU = (u: ReturnType<typeof unit>) =>
  u.calls.filter((c) => c.m === "send");
function _timers() {
  const list: { fn: () => void; ms: number }[] = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    list.push({ fn, ms: ms ?? 0 });
    return { unref() {} };
  }) as never);
  return { list, restore: () => spy.mockRestore() };
}
const _metaU = (mid: number, uid: number) => ({
  chat: GROUP,
  mid,
  from: { id: uid } as never,
});
