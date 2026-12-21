// Waiting PermissionRequest hooks (D-334): answers and withdraws go through the hook's connection, keys are the
// fallback. Fake time only: the injected `sleep` is released by hand.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import net from "node:net";
import { join } from "node:path";
import type { PluginMessage, RouterMessage } from "../shared/protocol.ts";
import { eventsOf } from "../test/events-kit.ts";
import { stopOutboxes, testOutbox } from "../test/outbox-kit.ts";
import { GROUP, USER } from "../test/router-harness.ts";
import { tmpDir } from "../test/setup.ts";
import { createAskWait } from "./ask-wait.ts";
import type { Conn } from "./conn.ts";
import { createForms } from "./forms.ts";
import type { PressResult } from "./press.ts";
import type { Session } from "./registry.ts";
import { startSocketServer } from "./socket.ts";
import { openSocket } from "./wire-socket.ts";

const SECRET = "segretoattesa";
const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};
let logs: string[];
beforeEach(() => {
  logs = [];
  spyOn(process.stderr, "write").mockImplementation(((c: string) => {
    logs.push(String(c));
    return true;
  }) as never);
});
afterEach(() => {
  stopOutboxes();
  expect(logs.join("")).not.toContain(SECRET);
});

const Q = (text: string, multi = false) => ({
  question: text,
  header: "H",
  multiSelect: multi,
  options: [{ label: "uno" }, { label: "due" }],
});
const single = Q("Quale?");
let qn = 0;

function fakeConn(id: number) {
  const got: RouterMessage[] = [];
  let closed = false;
  const conn: Conn = {
    id,
    send: (m) => void got.push(m),
    close: () => {
      closed = true;
    },
  };
  return { conn, got, isClosed: () => closed };
}

function boot(file?: string, pressResult: PressResult = { ok: true }) {
  let mid = 100;
  const sent: { text: string; kb: unknown }[] = [];
  const edits: string[] = [];
  const api = {
    sendMessage: async (_c: number, text: string, o: never) => {
      sent.push({ text, kb: (o as { reply_markup?: unknown }).reply_markup });
      return { message_id: ++mid };
    },
    editMessageText: async (_c: number, _m: number, text: string) => {
      edits.push(text);
      return true;
    },
    editMessageReplyMarkup: async () => true,
    deleteMessage: async () => true,
    answerCallbackQuery: async () => true,
  };
  const asks = createAskWait();
  const presses: string[] = [];
  const pressOut = { r: pressResult };
  const naps: { ms: number; ok: () => void }[] = [];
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
      ownership: { addMessage() {} } as never,
      chains: { enqueue: (_: number, fn: () => void) => void fn() } as never,
    },
    {
      events: eventsOf({ count() {} } as never),
      isLive: (s) => live.has(s),
      touch() {},
      sendInTopic: (_s, send) => send(5),
      file,
      isAlive: () => true,
      asks,
      press: {
        answer: async () => {
          presses.push("answer");
          return pressOut.r;
        },
        withdraw: async () => {
          presses.push("withdraw");
          return { ok: true as const };
        },
      },
      type: async () => ({ ok: true }),
      sleep: (ms) => new Promise<void>((ok) => naps.push({ ms, ok })),
    },
  );
  const fire = async (ms: number) => {
    for (const n of naps.filter((x) => x.ms === ms)) n.ok();
    await flush();
  };
  const hello = (pid = 7) => {
    const s = {
      claudePid: pid,
      sessionId: "sid",
      threadId: 5,
      conn: { send() {} },
    } as unknown as Session;
    live.add(s);
    f.rebind(s);
    return s;
  };
  const idOf = (i = 0) =>
    (
      (
        (sent[i] as { kb: unknown }).kb as {
          inline_keyboard: { callback_data: string }[][];
        }
      ).inline_keyboard[0]?.[0]?.callback_data ?? ""
    ).split(":")[1] as string;
  const tap = (id: string, m: number, ...rest: string[]) =>
    f.onCallback({ id: `q${++qn}`, from: { id: USER } } as never, GROUP, m, [
      "f",
      id,
      ...rest,
    ]);
  const wait = (pid = 7, qs: ReturnType<typeof Q>[] = [single], cid = ++qn) => {
    const c = fakeConn(cid);
    f.waitAdd(c.conn, pid, qs);
    return c;
  };
  return {
    f,
    sent,
    edits,
    presses,
    pressOut,
    fire,
    hello,
    idOf,
    tap,
    wait,
    asks,
  };
}
// a form with the one question answered "uno": the answer goes out at once
async function answered(b: ReturnType<typeof boot>, s: Session) {
  b.f.openNative(s, "t1", [single]);
  await flush();
  await b.tap(b.idOf(), 101, "0", "0");
  await flush();
}
const ANSWER = {
  type: "question_answer",
  answers: [{ kind: "options", idx: [0] }],
};

test("the answer goes through the waiter: no key is sent, question_end ends it", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait();
  await answered(b, s);
  expect(w.got).toEqual([ANSWER as never]);
  b.f.waitTaken(w.conn);
  await flush();
  expect(b.presses).toEqual([]);
  await b.fire(8000); // question_end did not come: the dialog is checked, the presser says no_dialog = delivered
  b.pressOut.r = { ok: false, reason: "no_dialog" };
  b.f.closeNative("t1", { answers: { [single.question]: "uno" } });
  await flush();
  expect(w.got).toHaveLength(1); // the spent waiter is not closed again
  b.f.stop();
});

test("no ack within 3 s: the waiter is closed first, then the keys", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait();
  await answered(b, s);
  expect(b.presses).toEqual([]);
  await b.fire(3000);
  expect(w.got.map((m) => m.type)).toEqual([
    "question_answer",
    "question_close",
  ]);
  expect(b.presses).toEqual(["answer"]);
  b.f.stop();
});

test("taken but the dialog is still open after 8 s: the keys deliver; no_dialog stays quiet", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait();
  await answered(b, s);
  b.f.waitTaken(w.conn);
  await flush();
  const before = b.sent.length;
  await b.fire(8000);
  expect(b.presses).toEqual(["answer"]);
  expect(b.sent).toHaveLength(before);
  // taken and no_dialog: no warning
  const c = boot("", { ok: false, reason: "no_dialog" });
  const s2 = c.hello();
  const w2 = c.wait();
  await answered(c, s2);
  c.f.waitTaken(w2.conn);
  await flush();
  const n = c.sent.length;
  await c.fire(8000);
  expect(c.presses).toEqual(["answer"]);
  expect(c.sent).toHaveLength(n);
  b.f.stop();
  c.f.stop();
});

test("a terminal answer, a typed prompt and the end of the chat close the waiter", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.f.closeNative("t1", { answers: { [single.question]: "due" } });
  expect(w.got).toEqual([{ type: "question_close" }]);
  const w2 = b.wait();
  b.f.openNative(s, "t2", [single]);
  await flush();
  b.f.supersede(s);
  expect(w2.got).toEqual([{ type: "question_close" }]);
  const w3 = b.wait();
  b.f.openNative(s, "t3", [single]);
  await flush();
  b.f.drop(s);
  expect(w3.got).toEqual([{ type: "question_close" }]);
  b.f.stop();
});

test("withdraw: question_deny, taken, no Escape", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.f.withdrawOpen(s, { mid: 101, from: undefined }, "no");
  await flush();
  expect(w.got).toEqual([{ type: "question_deny" }]);
  b.f.waitTaken(w.conn);
  await flush();
  expect(b.presses).toEqual([]);
  b.f.stop();
});

test("withdraw without ack: waiter closed, then Escape", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.f.withdrawOpen(s, { mid: 101, from: undefined });
  await b.fire(3000);
  expect(w.got.map((m) => m.type)).toEqual(["question_deny", "question_close"]);
  expect(b.presses).toEqual(["withdraw"]);
  b.f.stop();
});

test("a newer waiter of the same pid replaces the older; a closed connection removes it", async () => {
  const b = boot();
  b.hello();
  const a = b.wait();
  const c = b.wait();
  expect(a.got).toEqual([{ type: "question_close" }]);
  expect(b.asks.forPid(7)?.conn).toBe(c.conn);
  b.f.waitClosed(c.conn);
  expect(b.asks.forPid(7)).toBeUndefined();
  b.f.stop();
});

test("at most 16 waiters: one more is refused", () => {
  const b = boot();
  for (let pid = 1; pid <= 16; pid++) b.wait(pid);
  const extra = b.wait(99);
  expect(extra.isClosed()).toBe(true);
  b.f.stop();
});

test("a waiter with other questions is never matched: the keys answer", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait(7, [Q("Altra?")]);
  await answered(b, s);
  expect(w.got).toEqual([]);
  expect(b.presses).toEqual(["answer"]);
  b.f.stop();
});

test("restart: the hook reconnects before hello", async () => {
  const file = join(tmpDir("aw-"), "forms.json");
  const a = boot(file, { ok: false, reason: "tmux" });
  const s = a.hello();
  await answered(a, s);
  a.f.stop();
  const b = boot(file);
  const w = b.wait(); // before the chat says hello
  b.hello();
  await flush();
  expect(w.got).toEqual([ANSWER as never]);
  expect(b.presses).toEqual([]);
  b.f.stop();
});

test("restart: the hook reconnects after hello (grace), else the pane path runs", async () => {
  const file = join(tmpDir("aw-"), "forms.json");
  const a = boot(file, { ok: false, reason: "tmux" });
  await answered(a, a.hello());
  a.f.stop();
  const b = boot(file);
  b.hello();
  await flush();
  expect(b.presses).toEqual([]); // waiting for the hook, form not ended
  const w = b.wait();
  await flush();
  expect(w.got).toEqual([ANSWER as never]);
  expect(b.presses).toEqual([]);
  b.f.stop();
  // no hook comes: after the grace the presser runs as before
  const c = boot(file);
  c.hello();
  await c.fire(20000);
  expect(c.presses).toEqual(["answer"]);
  c.f.stop();
});

test("a dialog opened while the router was down: one form from the waiter, several questions, once", async () => {
  const b = boot();
  const c = b.wait(7, [Q("Prima?"), Q("Seconda?", true)]); // no session yet
  expect(b.sent).toHaveLength(0);
  const s = b.hello();
  b.f.openFromWaiter(s); // hello does this; again must not open a second form
  await flush();
  expect(b.sent).toHaveLength(2);
  // the real `question` of the same dialog arrives late: no third message
  b.f.openNative(s, "t9", [Q("Prima?"), Q("Seconda?", true)]);
  await flush();
  expect(b.sent).toHaveLength(2);
  // any question_end of the chat closes it and stops the hook
  b.f.closeNative("zz", { rejected: true }, 7);
  expect(c.got).toEqual([{ type: "question_close" }]);
  b.f.stop();
});

test("an existing form is not opened again by its waiter", async () => {
  const b = boot();
  const s = b.hello();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.wait();
  b.f.openFromWaiter(s);
  await flush();
  expect(b.sent).toHaveLength(1);
  b.f.stop();
});

test("Riprova and Rimanda answer through the waiter", async () => {
  const b = boot(undefined, { ok: false, reason: "tmux" });
  const s = b.hello();
  await answered(b, s); // no waiter yet: keys fail, warning with buttons
  expect(b.presses).toEqual(["answer"]);
  const warn = b.sent.at(-1) as {
    kb: { inline_keyboard: { callback_data: string }[][] };
  };
  const retry = warn.kb.inline_keyboard[0]?.[0]?.callback_data.split(":") ?? [];
  const w = b.wait();
  await b.tap(retry[1] as string, 102, "r");
  await flush();
  expect(w.got).toEqual([ANSWER as never]);
  expect(b.presses).toEqual(["answer"]);
  b.f.waitTaken(w.conn);
  await flush();
  // Rimanda: reopened, answered again, the new waiter takes it
  b.f.stop();
  const c = boot(undefined, { ok: false, reason: "tmux" });
  const s2 = c.hello();
  await answered(c, s2);
  const cw = (c.sent.at(-1) as typeof warn).kb.inline_keyboard
    .flat()
    .find((x) => x.callback_data.endsWith(":m"));
  await c.tap(cw?.callback_data.split(":")[1] as string, 102, "m");
  await flush();
  const w2 = c.wait();
  const reopened = c.sent.length - 1;
  await c.tap(c.idOf(reopened), 103, "0", "1");
  await flush();
  expect(w2.got).toEqual([
    {
      type: "question_answer",
      answers: [{ kind: "options", idx: [1] }],
    } as never,
  ]);
  c.f.stop();
});

test("socket level: question_wait over the real socket, answer and taken", async () => {
  const dir = tmpDir("aw-sock-");
  const b = boot();
  const s = b.hello();
  const server = await startSocketServer(join(dir, "r.sock"), {
    onMessage(conn, msg: PluginMessage) {
      if (msg.type === "question_wait")
        b.f.waitAdd(conn, msg.claudePid, msg.questions);
      else if (msg.type === "question_taken") b.f.waitTaken(conn);
    },
    onClose: (conn) => b.f.waitClosed(conn),
  });
  const lines: string[] = [];
  const c = net.connect(join(dir, "r.sock"));
  c.on("data", (d) => lines.push(...String(d).split("\n").filter(Boolean)));
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 400 && !cond(); i++) await Bun.sleep(5);
    expect(cond()).toBe(true);
  };
  c.write(
    `${JSON.stringify({ type: "question_wait", v: 1, claudePid: 7, questions: [single] })}\n`,
  );
  await until(() => b.asks.forPid(7) !== undefined);
  await answered(b, s);
  await until(() => lines.length === 1);
  expect(JSON.parse(lines[0] as string)).toEqual(ANSWER);
  c.write(`${JSON.stringify({ type: "question_taken", v: 1 })}\n`);
  await until(() => b.asks.forPid(7) === undefined);
  expect(b.presses).toEqual([]);
  c.destroy();
  await server.stop();
  b.f.stop();
});

test("socket before the router is ready: question_wait is closed", async () => {
  const dir = tmpDir("aw-sock-");
  const o = await openSocket({
    socketPath: join(dir, "r.sock"),
    configured: true,
  });
  const c = net.connect(join(dir, "r.sock"));
  let ended = false;
  c.on("close", () => {
    ended = true;
  });
  c.write(
    `${JSON.stringify({ type: "question_wait", v: 1, claudePid: 7, questions: [single] })}\n`,
  );
  for (let i = 0; i < 400 && !ended; i++) await Bun.sleep(5);
  expect(ended).toBe(true);
  await o.socket.stop();
});

test("stop(): no key after the 3 s, 8 s or 20 s waits", async () => {
  const b = boot();
  const w = b.wait();
  await answered(b, b.hello());
  b.f.stop();
  await b.fire(3000);
  expect(w.got.map((m) => m.type)).toEqual([
    "question_answer",
    "question_close",
  ]);
  expect(b.presses).toEqual([]);
  const c = boot();
  const cw = c.wait();
  await answered(c, c.hello());
  c.f.waitTaken(cw.conn);
  await flush();
  c.f.stop();
  await c.fire(8000);
  expect(c.presses).toEqual([]);
  const file = join(tmpDir("aw-"), "forms.json");
  const a = boot(file, { ok: false, reason: "tmux" });
  await answered(a, a.hello());
  a.f.stop();
  const d = boot(file);
  d.hello();
  await flush();
  d.f.stop();
  await d.fire(20000);
  expect(d.presses).toEqual([]);
});

test("question_end with the real id before hello closes a restored answered form with the terminal answer", async () => {
  const file = join(tmpDir("aw-"), "forms.json");
  const a = boot(file, { ok: false, reason: "tmux" });
  await answered(a, a.hello());
  a.f.stop();
  const b = boot(file);
  expect(b.f.hasNative(7, "t1")).toBe(true);
  b.f.closeNative("t1", { answers: { [single.question]: "due" } }, 7);
  await flush();
  expect(b.edits.some((t) => t.includes("risposto nel terminale"))).toBe(true);
  expect(b.f.hasNative(7, "t1")).toBe(false);
  b.hello(); // nothing left to rebind or press
  await flush();
  expect(b.presses).toEqual([]);
  b.f.closeNative("zz", { rejected: true }, 7); // no form: harmless
  b.f.stop();
});

test("question_end during the 20 s grace of rebindPress ends the form: no key afterwards", async () => {
  const file = join(tmpDir("aw-"), "forms.json");
  const a = boot(file, { ok: false, reason: "tmux" });
  await answered(a, a.hello());
  a.f.stop();
  const b = boot(file);
  b.hello(); // grace running: the hook has not reconnected
  await flush();
  b.f.closeNative("t1", { answers: { [single.question]: "due" } }, 7);
  await flush();
  expect(b.edits.some((t) => t.includes("risposto nel terminale"))).toBe(true);
  await b.fire(20000);
  expect(b.presses).toEqual([]);
  b.f.stop();
});

// A late question_end (the hook found the terminal answer while the router was down) may belong to an older dialog.
test("late question_end: a pane form with a live waiter is another, still open dialog", async () => {
  for (const waiterQs of [[single], [Q("Altra?")]]) {
    const b = boot();
    const s = b.hello();
    const w = b.wait(7, waiterQs);
    b.f.openFromWaiter(s);
    await flush();
    expect(b.f.hasNative(7, "tA", true)).toBe(false);
    b.f.closeNative("tA", { answers: { [single.question]: "uno" } }, 7, true);
    await flush();
    expect(w.got).toEqual([]); // B stays open, its waiter alive
    await b.tap(b.idOf(), 101, "0", "1");
    await flush();
    expect(w.got).toEqual([
      {
        type: "question_answer",
        answers: [{ kind: "options", idx: [1] }],
      } as never,
    ]);
    b.f.stop();
  }
});

test("a normal question_end closes a pane form although its waiter is connected", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait();
  b.f.openFromWaiter(s);
  await flush();
  expect(b.f.hasNative(7, "tA")).toBe(true);
  b.f.closeNative("tA", { answers: { [single.question]: "uno" } }, 7);
  expect(w.got).toEqual([{ type: "question_close" }]);
  b.f.stop();
});

test("late question_end: exact id and a pane form without waiter still close", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.f.closeNative("t1", { answers: { [single.question]: "uno" } }, 7, true);
  expect(w.got).toEqual([]); // a late end never closes a waiter
  const c = boot();
  const s2 = c.hello();
  const w2 = c.wait();
  c.f.openFromWaiter(s2);
  await flush();
  c.f.waitClosed(w2.conn); // the hook is gone
  expect(c.f.hasNative(7, "tA", true)).toBe(true);
  c.f.stop();
  b.f.stop();
});

test("question_end schema accepts late:true only", async () => {
  const { parsePluginMessage } = await import("../shared/protocol.ts");
  const m = {
    type: "question_end",
    v: 1,
    claudePid: 7,
    toolUseId: "t",
    rejected: true,
  };
  expect(parsePluginMessage({ ...m, late: true })).toMatchObject({
    late: true,
  });
  expect(parsePluginMessage({ ...m, late: false })).toBeNull();
});

// A restored and fully answered form A in the grace, an identical dialog B whose hook is waiting: a late end of A.
test("late end of A inside the grace: nothing is sent to B's waiter, nothing pressed, B gets its own form", async () => {
  const file = join(tmpDir("aw-"), "forms.json");
  const a = boot(file, { ok: false, reason: "tmux" });
  await answered(a, a.hello());
  a.f.stop();
  const b = boot(file);
  const s = b.hello(); // rebindPress waits for a waiter
  await flush();
  b.f.closeNative("t1", { answers: { [single.question]: "due" } }, 7, true);
  await flush();
  const w = b.wait(); // B's hook connects afterwards
  b.f.openFromWaiter(s); // sessions.ts does this after a late end and for a new waiter
  await flush();
  await b.fire(20000);
  expect(w.got).toEqual([]);
  expect(b.presses).toEqual([]);
  expect(b.sent).toHaveLength(1); // B's own form (A's was posted by the first router)
  b.f.stop();
});

test("late end of A after B's waiter already took A's Telegram answers: A closes, no second send, no key", async () => {
  const file = join(tmpDir("aw-"), "forms.json");
  const a = boot(file, { ok: false, reason: "tmux" });
  await answered(a, a.hello());
  a.f.stop();
  const b = boot(file);
  const w = b.wait(); // B's waiter is there before the chat's hello and matches A
  b.hello(); // A's answers go to it (same questions): known limit, B is answered with them
  await flush();
  expect(w.got).toEqual([ANSWER as never]);
  b.f.waitTaken(w.conn);
  b.f.closeNative("t1", { answers: { [single.question]: "uno" } }, 7, true);
  await flush();
  await b.fire(8000);
  expect(w.got).toHaveLength(1);
  expect(b.presses).toEqual([]);
  b.f.stop();
});

test("late end with an exact id closes the form but never its waiter", async () => {
  const b = boot();
  const s = b.hello();
  const w = b.wait();
  b.f.openNative(s, "t1", [single]);
  await flush();
  b.f.closeNative("t1", { answers: { [single.question]: "uno" } }, 7, true);
  expect(w.got).toEqual([]);
  b.f.openFromWaiter(s);
  await flush();
  expect(b.sent).toHaveLength(2); // B's form
  b.f.stop();
});
