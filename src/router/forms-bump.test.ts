// The open questions of an `ask` form stay the last messages of their topic (D-97, D-283): one message per question,
// only the open ones move (sends first, then deletes, in order 1..N), only the last message of a post rings, reminder past 48 h.
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openQuestion } from "../test/native-ask.ts";
import {
  type Client,
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";

let h: Harness;
afterEach(() => h.stop());
let clock = Date.now();
const start = (gap = 0) => {
  clock = Date.now();
  return startHarness({
    router: { formBumpMs: 40, formMoveGapMs: gap, formNow: () => clock },
  });
};
const slow = (ms: number) => h.tg.setDelay("sendMessage", ms);
const edits = () => h.tg.callsOf("editMessageText");
const sent = () => h.tg.callsOf("sendMessage");
const dels = () => h.tg.callsOf("deleteMessage");
const answers = () => h.tg.callsOf("answerCallbackQuery");
type Kb = { text: string; callback_data: string }[][];
const kb = (p: unknown) =>
  (p as { reply_markup: { inline_keyboard: Kb } }).reply_markup.inline_keyboard;
const btn = (p: unknown, text: string) =>
  kb(p)
    .flat()
    .find((b) => b.text === text)?.callback_data as string;
const tap = (m: number, data: string) =>
  h.tg.callback({ chatId: GROUP, fromId: USER, messageId: m, data });
const Q = (n: number) => ({
  question: `D${n}`,
  header: "H",
  options: ["uno", "due"],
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
// Asks and waits for one message per question: `ps` their payloads, `ms` their message ids.
async function ask(c: Client, questions: unknown[]) {
  const before = sent().length;
  openQuestion(c, questions as never);
  await waitFor(() => sent().length >= before + questions.length);
  return {
    ps: sent().slice(before, before + questions.length) as never[],
    ms: sentIds().slice(before, before + questions.length),
  };
}
const mirror = (hook: Client, pid: number, kind: "progress" | "final") =>
  hook.send({
    type: "mirror",
    v: 1,
    claudePid: pid,
    kind,
    text: "x",
    parts: [{ html: "x", plain: "x" }],
  } as never);
const lastId = () => sentIds().at(-1) as number;
const quiet = (ms = 200) => Bun.sleep(ms);
const A = "a) uno";
const B = "b) due";

test("a post below the form: only the open question moves, silent, old id refused", async () => {
  h = await start();
  const { c, threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  const f = await ask(c, [Q(1), Q(2)]);
  tap(f.ms[0] as number, btn(f.ps[0], A));
  await waitFor(() => h.tg.callsOf("editMessageText").length === 1);
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 4); // two questions, final, re-post of question 2 only
  expect(dels()).toHaveLength(1);
  expect(dels()[0]).toMatchObject({ message_id: f.ms[1] });
  const re = sent()[3] as { text: string };
  expect(re).toMatchObject({
    message_thread_id: threadId,
    disable_notification: true,
  });
  expect(re.text).toContain("Domanda 2/2");
  expect(re.text).toContain("D2");
  tap(f.ms[1] as number, btn(f.ps[1], A));
  await waitFor(() => answers().length === 2);
  expect(answers()[1]?.text).toContain("non attiva");
  tap(lastId(), btn(re, B)); // new message: the tap works
  await waitFor(() => answers().length === 3);
  expect(answers()[2]?.text).toBe("inviato");
});

test("a move sends the open questions in order, then deletes the old ones; only the last of a post rings", async () => {
  h = await start();
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  const f = await ask(c, [Q(1), Q(2), Q(3)]);
  expect(
    f.ps.map(
      (p) => (p as { disable_notification: boolean }).disable_notification,
    ),
  ).toEqual([true, true, false]);
  tap(f.ms[1] as number, btn(f.ps[1], A));
  await waitFor(() => answers().length === 1);
  mirror(hook, 1, "final");
  await waitFor(() => dels().length === 2);
  const after = h.tg.calls.slice(
    h.tg.calls.findIndex((x) => x.method === "answerCallbackQuery") + 1,
  );
  expect(
    after
      .map((x) => x.method)
      .filter((m) => ["sendMessage", "deleteMessage"].includes(m)),
  ).toEqual([
    "sendMessage", // the final
    "sendMessage",
    "sendMessage",
    "deleteMessage",
    "deleteMessage",
  ]);
  const moved = sent().slice(-2) as { text: string }[];
  expect(moved[0]?.text).toContain("Domanda 1/3");
  expect(moved[1]?.text).toContain("Domanda 3/3");
  expect(dels().map((x) => x.message_id)).toEqual([f.ms[0], f.ms[2]]);
});

test("a burst of three posts moves the form once", async () => {
  h = await start();
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  await ask(c, [Q(1)]);
  for (let i = 0; i < 3; i++) mirror(hook, 1, "final");
  await waitFor(() => dels().length === 1);
  await quiet(250);
  expect(dels()).toHaveLength(1);
  expect(sent()).toHaveLength(5); // form, 3 finals, one re-post
});

test("form older than 48 h: a silent reminder with the link, no delete; the reminder then moves", async () => {
  h = await start();
  const { c, threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  const f = await ask(c, [Q(1), Q(2)]);
  clock += 49 * 3_600_000;
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 4);
  expect(dels()).toHaveLength(0);
  const r1 = sent()[3] as { text: string; disable_notification: boolean };
  expect(r1.disable_notification).toBe(true);
  expect(r1.text).toBe(
    `<a href="https://t.me/c/1234/${threadId}/${f.ms[0]}">❓ 2 domande aperte ↑</a>`,
  );
  const remId = lastId();
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 6);
  expect(dels()).toHaveLength(1);
  expect(dels()[0]).toMatchObject({ message_id: remId });
  expect((sent()[5] as { text: string }).text).toBe(r1.text); // same link: the first open question
  tap(f.ms[0] as number, btn(f.ps[0], A)); // the old question message still works
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("registrato");
});

test("delete failure: the question is posted again anyway", async () => {
  h = await start();
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  await ask(c, [Q(1)]);
  h.tg.failNext("deleteMessage", {
    error_code: 400,
    description: "Bad Request: message can't be deleted",
  });
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 3);
  expect((sent()[2] as { text: string }).text).toContain("D1");
});

test("a post in A never moves B's form", async () => {
  h = await start();
  const a = await h.join(1, h.project("a"));
  const b = await h.join(2, h.project("b"));
  await ask(a.c, [Q(1)]);
  const fb = await ask(b.c, [Q(1)]);
  const hook = await h.connect(9, "/x", false);
  mirror(hook, 1, "final");
  await waitFor(() => dels().length === 1);
  await quiet(250);
  expect(dels()).toHaveLength(1);
  expect(dels()[0]?.message_id).not.toBe(fb.ms[0]);
  expect(sent().at(-1)).toMatchObject({ message_thread_id: a.threadId });
});

test("re-post failure keeps the old questions usable (nothing deleted); a later post retries the move", async () => {
  h = await start();
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  const f = await ask(c, [Q(1), Q(2)]);
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 3);
  h.tg.failNext("sendMessage", {
    error_code: 400,
    description: "Bad Request: wrong",
  });
  await waitFor(() => sent().length === 4);
  await quiet(100);
  expect(dels()).toHaveLength(0);
  tap(f.ms[0] as number, btn(f.ps[0], A)); // the old message still works
  await waitFor(() => answers().length === 1);
  expect(answers()[0]?.text).toBe("registrato");
  mirror(hook, 1, "final");
  await waitFor(() => dels().length === 1);
  expect(dels()[0]).toMatchObject({ message_id: f.ms[1] });
});

test("Altro text during a move shows on the new message", async () => {
  h = await start();
  const { c, threadId } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  const f = await ask(c, [Q(1), Q(2)]);
  tap(f.ms[0] as number, btn(f.ps[0], "✏️ Altro"));
  await waitFor(() => sent().length === 3); // the prompt: no move under it
  await quiet(120);
  expect(sent()).toHaveLength(3);
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 4);
  slow(300);
  await waitFor(() => sent().length === 5); // the first copy is on its way
  h.tg.pushUpdate(
    h.tg.message({ chatId: GROUP, fromId: USER, threadId, text: "libero" }),
  );
  await waitFor(() =>
    edits().some(
      (e) =>
        e.message_id !== f.ms[0] &&
        String((e as { text: string }).text).includes("✏️ libero"),
    ),
  );
  await waitFor(() => dels().some((d) => d.message_id === f.ms[0]));
});

test("supersede during a move leaves no dead message below the new form", async () => {
  h = await start();
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  const f = await ask(c, [Q(1)]);
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 2);
  slow(300);
  await waitFor(() => sent().length === 3);
  hook.send({
    type: "mirror",
    v: 1,
    claudePid: 1,
    kind: "prompt",
    text: "x",
    parts: [],
  } as never);
  await waitFor(() => dels().length === 1);
  expect(dels()[0]?.message_id).not.toBe(f.ms[0]);
  expect(edits().some((e) => e.message_id === f.ms[0])).toBe(true);
});

test("a post during a move: two moves in all, not three", async () => {
  h = await start();
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  await ask(c, [Q(1)]);
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 2);
  slow(150);
  await waitFor(() => sent().length === 3);
  mirror(hook, 1, "final");
  await quiet(900);
  expect(dels()).toHaveLength(2);
});

test("cooldown: a steady stream of posts moves the form at most once per gap", async () => {
  h = await start(300);
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  await ask(c, [Q(1)]);
  for (let i = 0; i < 20; i++) {
    mirror(hook, 1, "final");
    await Bun.sleep(60);
  }
  await quiet(700);
  expect(dels().length).toBeGreaterThanOrEqual(2);
  expect(dels().length).toBeLessThanOrEqual(5); // ~1200 ms of posts / 300 ms gap, plus the trailing move (20 without a gap)
});

test("a document and a photo move the form too", async () => {
  h = await start();
  const { c } = await h.join(1, h.project("a"));
  await ask(c, [Q(1)]);
  mkdirSync(join(h.stateDir, "inbox"), { recursive: true });
  const png = join(h.stateDir, "inbox", "a.png");
  const txt = join(h.stateDir, "inbox", "b.txt");
  writeFileSync(png, "x");
  writeFileSync(txt, "x");
  for (const [i, f] of [png, txt].entries()) {
    c.send({
      type: "tool",
      id: `f${i}`,
      name: "reply",
      args: { chat_id: String(GROUP), text: "ok", files: [f] },
    });
    await waitFor(() => dels().length === i + 1);
  }
});

test("the 48 h age restarts with the re-post; the reminder counts open questions with the plural", async () => {
  h = await start();
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  await ask(c, [Q(1), Q(2)]);
  clock += 40 * 3_600_000;
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 5); // two questions, final, both moved
  clock += 40 * 3_600_000; // 80 h after the first post, 40 h after the re-post
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 8);
  await waitFor(() => dels().length === 4);
  const re = sent().at(-2) as never; // question 1 on its latest message
  tap(sentIds().at(-2) as number, btn(re, A)); // Q1 answered, Q2 stays open
  await waitFor(() => answers().length === 1);
  clock += 49 * 3_600_000;
  mirror(hook, 1, "final");
  await waitFor(() => sent().length === 10); // final, reminder
  expect((sent().at(-1) as { text: string }).text).toContain(
    "1 domanda aperta ↑",
  );
  expect(dels()).toHaveLength(4);
});

test("router stop with a pending bump logs no form_bump_failed", async () => {
  h = await start();
  const { c } = await h.join(1, h.project("a"));
  const hook = await h.connect(9, "/x", false);
  await ask(c, [Q(1)]);
  const spy = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    mirror(hook, 1, "final");
    await waitFor(() => sent().length === 2);
    await h.router.stop();
    await quiet(150);
    expect(spy.mock.calls.some((x) => String(x[0]).includes("form_bump"))).toBe(
      false,
    );
    expect(dels()).toHaveLength(0);
  } finally {
    spy.mockRestore();
  }
});
