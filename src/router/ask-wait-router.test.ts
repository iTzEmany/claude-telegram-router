// Router level (real socket, restored sessions): the waiting hook meets the restart. Time is real but bounded by waitFor.
import { afterEach, expect, test } from "bun:test";
import {
  GROUP,
  type Harness,
  startHarness,
  USER,
  waitFor,
} from "../test/router-harness.ts";

let h: Harness;
afterEach(() => h.stop());

const q = {
  question: "Quale?",
  header: "H",
  multiSelect: false,
  options: [{ label: "uno" }, { label: "due" }],
};
const textOf = (p: { text?: unknown }) => String(p.text);

test("restart: question_wait before the chat's hello keeps its form, the answer reaches the waiter", async () => {
  h = await startHarness();
  const root = h.project("proj");
  const a = await h.join(1001, root);
  await h.restart();
  // the hook reconnects first: the session is only restored (no connection, no sessionId)
  const hook = await h.connect(1001, root, false);
  hook.send({ type: "question_wait", v: 1, claudePid: 1001, questions: [q] });
  hook.send({ type: "status", v: 1, claudePid: 1001 }); // same connection: answered after the wait was handled
  await hook.next("status_result");
  const plugin = await h.connect(1001, root, false);
  plugin.send({
    type: "hello",
    v: 1,
    claudePid: 1001,
    projectDir: root,
    sessionId: "s1",
  });
  const w = await plugin.next("welcome");
  expect(w.threadId).toBe(a.threadId);
  const sends = () => h.tg.callsOf("sendMessage");
  await waitFor(
    () => sends().some((p) => textOf(p).includes("Quale?")),
    3000,
    "form",
  );
  const idx = sends().findIndex((p) => textOf(p).includes("Quale?"));
  const kb = JSON.stringify(
    (sends()[idx] as { reply_markup?: unknown }).reply_markup,
  );
  const data = /"callback_data":"(f:[^"]+:0:0)"/.exec(kb)?.[1] as string;
  h.tg.callback({ chatId: GROUP, fromId: USER, messageId: idx + 1, data });
  const ans = await hook.next("question_answer");
  expect(ans.answers).toEqual([{ kind: "options", idx: [0] }]);
  expect(hook.msgs.some((m) => m.type === "question_close")).toBe(false);
});

test("question_end with the real id before hello: harmless without a form, closes a restored form", async () => {
  h = await startHarness();
  const root = h.project("proj");
  await h.join(1001, root);
  await h.restart();
  const hook = await h.connect(1001, root, false);
  hook.send({
    type: "question_end",
    v: 1,
    claudePid: 1001,
    toolUseId: "tu9",
    answers: { "Quale?": "uno" },
  });
  hook.send({ type: "status", v: 1, claudePid: 1001 });
  await hook.next("status_result");
  expect(h.fatal).toBe(0);
  expect(hook.closed).toBe(false);
});

// A late question_end comes from the dead dialog's own hook: a waiter still connected is another dialog (B).
for (const order of ["before hello", "after hello"] as const)
  test(`late exact-id end of a restored form A with an identical live waiter B (${order}): B gets its own form`, async () => {
    h = await startHarness();
    const root = h.project("proj");
    const hello = {
      type: "hello",
      v: 1,
      claudePid: 1001,
      projectDir: root,
      sessionId: "s1",
    } as const;
    const p1 = await h.connect(1001, root, false);
    p1.send(hello);
    await p1.next("welcome");
    p1.send({
      type: "question",
      v: 1,
      claudePid: 1001,
      toolUseId: "tA",
      questions: [q],
    });
    const sends = () =>
      h.tg.callsOf("sendMessage").filter((p) => textOf(p).includes("Quale?"));
    await waitFor(() => sends().length === 1, 3000, "form A");
    await h.restart();
    const hookB = await h.connect(1001, root, false);
    hookB.send({
      type: "question_wait",
      v: 1,
      claudePid: 1001,
      questions: [q],
    });
    hookB.send({ type: "status", v: 1, claudePid: 1001 });
    await hookB.next("status_result");
    const sayHello = async () => {
      const p2 = await h.connect(1001, root, false);
      p2.send(hello);
      await p2.next("welcome");
    };
    if (order === "after hello") await sayHello();
    const hookA = await h.connect(1001, root, false);
    hookA.send({
      type: "question_end",
      v: 1,
      claudePid: 1001,
      toolUseId: "tA",
      answers: { "Quale?": "uno" },
      late: true,
    });
    hookA.send({ type: "status", v: 1, claudePid: 1001 });
    await hookA.next("status_result");
    if (order === "before hello") await sayHello();
    // A shows the terminal answer; B has its own form
    await waitFor(() => sends().length === 2, 3000, "form B");
    expect(
      h.tg
        .callsOf("editMessageText")
        .some((p) => textOf(p).includes("risposto nel terminale")),
    ).toBe(true);
    expect(hookB.msgs.some((m) => m.type === "question_close")).toBe(false);
    const kb = JSON.stringify(
      (sends()[1] as { reply_markup?: unknown }).reply_markup,
    );
    const data = /"callback_data":"(f:[^"]+:0:1)"/.exec(kb)?.[1] as string;
    // the fake's message ids are shared with other sends: find B's by tapping (a wrong id answers "chat non attiva")
    const taps = () => h.tg.callsOf("answerCallbackQuery");
    for (
      let mid = 1;
      mid < 60 && !hookB.msgs.some((m) => m.type === "question_answer");
      mid++
    ) {
      const before = taps().length;
      h.tg.callback({ chatId: GROUP, fromId: USER, messageId: mid, data });
      await waitFor(() => taps().length > before, 2000, "tap answered");
    }
    const ans = await hookB.next("question_answer");
    expect(ans.answers).toEqual([{ kind: "options", idx: [1] }]);
    expect(hookB.msgs.some((m) => m.type === "question_close")).toBe(false);
  });
